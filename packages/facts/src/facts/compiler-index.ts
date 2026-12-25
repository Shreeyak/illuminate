// What the compiler (Swift's, or clang for C, C++ and Objective-C) knows about calls, in this repo's terms. A build leaves
// an index: every name in every file it compiled, with the declaration it stands for, the same for all these languages. The
// server builds and reads that index, only when the person asks (`compiler.ts` there); this turns it into links between
// symbols. Pure: the index comes in as text.
import type { FileFacts, SymbolFact } from '../contracts/facts';

/** What the compiler says about the calls in one file, and the source it said it about. */
export type CompiledFile = {
  /** Content hash of the source that was compiled (`FileFacts.hash`). It says nothing about any other version. */
  hash: string;
  calls: { from: string; to: string }[];
  /**
   * A call to a protocol's requirement, or to a method that is overridden: which of these runs is only known then. In
   * C, C++ and Objective-C also a function that is only handed over by name, and in a C++ template what a call reaches as
   * far as clang can say.
   */
  maybe: { from: string; to: string }[];
  /** Links the code alone suggested and the compiler says are wrong: `from` calls `goes` by that name, never `to`. */
  not: { from: string; to: string; goes: string[] }[];
  /**
   * From a build that failed. The compiler still indexes code it finds errors in, without the calls it couldn't work
   * out, so what it doesn't say here proves nothing: only the calls it shows count.
   */
  partial?: true;
};
export type CompiledCalls = Record<string, CompiledFile>;

type Name = { line: number; column: number; usr: string; name: string; kind: number; /** Named without being called: a function handed over. */ handed?: true; /** A call of a virtual C++ method, which can run one that overrides it. */ virtual?: true };
type IndexedFile = {
  path: string;
  /** When the compiler last wrote it (epoch ms). */
  builtAt: number;
  definitions: Name[];
  /** Declarations whose code is somewhere else: a function in a header, a protocol's method. */
  declarations: Name[];
  references: Name[];
};
export type CompilerIndex = { files: IndexedFile[]; /** A declaration, and what it overrides or implements. */ overrides: Map<string, Set<string>> };
const ROWS: Record<string, 'definitions' | 'declarations' | 'references'> = { D: 'definitions', C: 'declarations', R: 'references', G: 'references', U: 'references', V: 'references' };

/** Reads what the index reader prints (`compiler-index-reader.ts` in the server): one tab-separated line per fact. */
export function parseCompilerIndex(text: string, root: string): CompilerIndex {
  const files: IndexedFile[] = [];
  const overrides = new Map<string, Set<string>>();
  /** A header is compiled with each file that includes it; what comes out the same is printed once. */
  const records = new Map<string, IndexedFile>();
  for (const line of text.split('\n')) {
    const [what, ...f] = line.split('\t');
    if (what === 'F') {
      const key = `${f[1]}\t${f[2]}`;
      const seen = records.get(key);
      if (seen) { seen.builtAt = Math.max(seen.builtAt, Number(f[0])); continue; }
      const file: IndexedFile = { builtAt: Number(f[0]), path: f[2]!.slice(root.length + 1), definitions: [], declarations: [], references: [] };
      records.set(key, file);
      files.push(file);
    } else if (what === 'O') (overrides.get(f[0]!) ?? overrides.set(f[0]!, new Set()).get(f[0]!)!).add(f[1]!);
    else if (what && ROWS[what]) {
      const file = files.at(-1);
      const isSwift = file?.path.endsWith('.swift');
      // What clang only guessed is left out, as if it had said nothing there. Swift knows what it calls.
      if (what !== 'G' || isSwift) file?.[ROWS[what]!].push({ line: Number(f[0]), column: Number(f[1]), kind: Number(f[2]), usr: f[3]!, name: f[4]!.replace(/\(.*$/, ''), ...(what === 'U' && !isSwift && { handed: true as const }), ...(what === 'V' && { virtual: true as const }) });
    }
  }
  return { files, overrides };
}

/** The parts of a symbol's name, without what tells overloads apart: `a.cc#Oven.heat(char)` → `Oven`, `heat`. */
const pathOf = (symbol: string) => symbol.slice(symbol.indexOf('#') + 1).replace(/~\d+$/, '').replace(/\([^)]*\)$/, '').split('.');

/**
 * The words a call to a symbol can be written with: its name, for an initialiser its type's too, and for an Objective-C
 * method the first word of its selector (`ring:times:`), or, when it sets a property, that property.
 */
export function calledAs(symbol: string): string[] {
  const path = pathOf(symbol);
  const own = path.at(-1)!;
  const property = /^set(\p{Lu})([^:]*):$/u.exec(own);
  return [...(own === 'init' ? path.slice(-2) : [own.replace(/:.*$/, '')]), ...(property ? [property[1]!.toLowerCase() + property[2]!, property[1]! + property[2]!] : [])];
}

const FUNCTION = 12;
const CONSTRUCTOR = 22;
/** Enum, struct, class: what a reference beside a constructor's names. */
const TYPES = new Set([5, 6, 7]);
/** Functions and methods of every sort, constructors, destructors and conversions. */
const CALLABLE = new Set([FUNCTION, 16, 17, 18, CONSTRUCTOR, 23, 24]);
/** The last part of a symbol's name, without what tells overloads apart: `Oven.init(racks:)` → `init`. */
const baseOf = (s: SymbolFact) => {
  const own = s.name.replace(/~\d+$/, '').replace(/\([^)]*\)$/, '');
  const parent = s.parent?.slice(s.parent.indexOf('#') + 1).replace(/~\d+$/, '');
  return parent && own.startsWith(`${parent}.`) ? own.slice(parent.length + 1) : own.slice(own.search(/[^.]*\.*$/));
};
const hasCode = (s: SymbolFact) => s.kind === 'function' || s.kind === 'method';

/** The compiler counts columns in UTF-8 bytes; symbols are placed in UTF-16 units. */
function offsets(source: string): (line: number, column: number) => number {
  const starts = [0];
  for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  return (line, column) => {
    const start = starts[line - 1] ?? source.length;
    let bytes = column - 1;
    let i = start;
    while (bytes > 0 && i < source.length) {
      const c = source.codePointAt(i)!;
      bytes -= c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
      i += c < 0x10000 ? 1 : 2;
    }
    return i;
  };
}

/**
 * The calls in every indexed file, as links between the symbols of `facts` (from the same sources the compiler read:
 * the caller leaves out files that changed meanwhile). A name that reaches nothing in the repo links to nothing.
 */
export function compiledCalls(index: CompilerIndex, facts: Readonly<Record<string, FileFacts>>, read: (path: string) => string | null): CompiledCalls {
  const symbols = new Map(Object.values(facts).flatMap((f) => f.symbols.map((s) => [s.id, s] as const)));
  const placed = index.files.flatMap((f) => {
    const own = facts[f.path];
    const source = own ? read(f.path) : null;
    if (!own || source === null) return [];
    const at = offsets(source);
    const around = (offset: number) => own.symbols.reduce<SymbolFact | null>((best, s) => (s.span.start <= offset && offset < s.span.end && (!best || s.span.end - s.span.start <= best.span.end - best.span.start) ? s : best), null);
    return [{ ...f, own, source, at, around }];
  });

  const put = (map: Map<string, Set<string>>, key: string, value: string) => (map.get(key) ?? map.set(key, new Set()).get(key)!).add(value);
  // Where each declaration is: its code, or for one whose code wasn't compiled, where it is declared. One compiled in two
  // modules has a name in each, and is still one symbol here; two C programs can each have their own of the same name.
  const defined = new Map<string, Set<string>>();
  const stated = new Map<string, Set<string>>();
  /** Functions of this repo that the facts don't list. */
  const unlisted = new Set<string>();
  for (const f of placed) {
    for (const [names, map] of [[f.definitions, defined], [f.declarations, stated]] as const) {
      for (const d of names) {
        const s = f.around(f.at(d.line, d.column));
        // One the facts don't list (a local, a generated member) sits inside another symbol: the name tells them apart.
        if (s && (baseOf(s) === d.name || (TYPES.has(d.kind) && !hasCode(s) && baseOf(s).split('.').at(-1) === d.name))) put(map, d.usr, names === f.declarations ? s.body ?? s.id : s.id);
        else if (CALLABLE.has(d.kind)) unlisted.add(d.usr);
      }
    }
  }
  const declared = (usr: string) => [...(defined.get(usr) ?? stated.get(usr) ?? [])];
  /** The declarations a name used in `path` can stand for: that file's own, else all there are. */
  const reached = (usr: string, path: string) => {
    const all = declared(usr);
    const own = all.filter((id) => id.startsWith(`${path}#`));
    return own.length ? own : all;
  };
  const implementers = new Map<string, Set<string>>();
  const implemented = new Map<string, Set<string>>();
  for (const usr of index.overrides.keys()) {
    const own = declared(usr);
    const seen = new Set<string>();
    for (const queue = [usr]; queue.length; ) {
      for (const up of index.overrides.get(queue.pop()!) ?? []) {
        if (seen.has(up)) continue;
        seen.add(up);
        queue.push(up);
        for (const id of own) {
          put(implementers, up, id);
          put(implemented, id, up);
        }
      }
    }
  }

  /** What the compiler calls each symbol whose code it read. */
  const usrsOf = new Map<string, Set<string>>();
  for (const [usr, ids] of defined) for (const id of ids) put(usrsOf, id, usr);
  const out: CompiledCalls = {};
  for (const f of placed) {
    const calls = new Map<string, { from: string; to: string }>();
    const maybe = new Map<string, { from: string; to: string }>();
    /** Per caller and name: what the compiler says that name is there. */
    const named = new Map<string, { usrs: Set<string>; to: Set<string>; virtual?: true }>();
    const typesAt = new Map(f.references.filter((r) => TYPES.has(r.kind)).map((r) => [`${r.line}:${r.column}`, r.usr]));
    // In a C++ template, a call whose overload depends on what it is made for: clang names every one it could be.
    const overloads = new Map<string, Set<string>>();
    const placeOf = (r: Name) => `${r.line}:${r.column}:${r.name}`;
    if (!f.path.endsWith('.swift')) for (const r of f.references) if (r.kind !== CONSTRUCTOR && CALLABLE.has(r.kind)) put(overloads, placeOf(r), r.usr);
    /** What is written as a template: a function or class by its id, and a function that makes a `[](auto x) {…}`. */
    const templates = [
      ...new Set(f.definitions.filter((d) => /^c:.*@(?:FT|ST|SP)[@>]/.test(d.usr)).map((d) => f.around(f.at(d.line, d.column)))),
      ...f.path.endsWith('.swift') ? [] : f.own.symbols.filter((s) => hasCode(s) && /\]\s*(?:<[^<>]*>\s*)?\([^()]*\bauto\b/.test(f.source.slice(s.span.start, s.span.end))),
    ];
    /**
     * Whether a call in a template can reach more than clang names there. For a method clang may go by the type the
     * template is made for by default (`Factory::make()`), and `ring(loaf)` is also looked for beside the type of `loaf`,
     * once that is known. Not so for a function given nothing, or called by its whole name (`shop::ring`).
     */
    const open = (r: Name) => {
      if (!CALLABLE.has(r.kind) || r.kind === CONSTRUCTOR || !templates.length) return false;
      const offset = f.at(r.line, r.column);
      if (!templates.some((s) => s && s.span.start <= offset && offset < s.span.end)) return false;
      return r.kind !== FUNCTION || !/::\s*$/.test(f.source.slice(Math.max(0, offset - 20), offset)) && !/^\s*\(\s*\)/.test(f.source.slice(offset + r.name.length, offset + r.name.length + 20));
    };
    for (const r of f.references) {
      const offset = f.at(r.line, r.column);
      const from = f.around(offset)?.id ?? f.path;
      const to = reached(r.usr, f.path);
      const key = `${from}\u0000${r.name}`;
      const seen = named.get(key) ?? named.set(key, { usrs: new Set(), to: new Set() }).get(key)!;
      seen.usrs.add(r.usr);
      if (r.virtual) seen.virtual = true;
      for (const id of to) seen.to.add(id);
      const link = (map: typeof calls, id: string) => { if (id !== from) map.set(`${from}\u0000${id}`, { from, to: id }); };
      for (const id of to) if (hasCode(symbols.get(id)!) || implementers.has(r.usr)) link(to.length > 1 || r.handed || (overloads.get(placeOf(r))?.size ?? 0) > 1 || open(r) ? maybe : calls, id);
      if (r.kind === CONSTRUCTOR) {
        // In C++ the type isn't written where its constructor is called (`Oven oven(3)`), but is part of its id.
        const type = typesAt.get(`${r.line}:${r.column}`) ?? r.usr.slice(0, Math.max(0, r.usr.lastIndexOf('@F@')));
        const types = reached(type, f.path);
        for (const id of types) link(types.length > 1 ? maybe : calls, id);
      }
      for (const id of implementers.get(r.usr) ?? []) link(maybe, id);
    }

    /**
     * Whether the compiler says what is meant at every place in `caller` that could name `to`. It says nothing about
     * what `#if` left out of this build, about most of what a macro makes, or enough about most calls in a template
     * (`open`), so it can't rule out a call there. Nor can it with a name that leads into this repo, but to nothing the facts list: a
     * member of a template made for some type (`>` in its id) has an id of its own. And an Objective-C
     * message can run any class's method of that name: a subclass or a protocol's follower may have it in a category,
     * which the index doesn't tie to the method it stands in for.
     */
    const leads = (n: Name) => !open(n) && (!CALLABLE.has(n.kind) || (!/^c:objc\(|objc\(pl\)/.test(n.usr) && (declared(n.usr).length || !(unlisted.has(n.usr) || /^c:.*>/.test(n.usr)))));
    const said = new Set([...f.definitions, ...f.declarations, ...f.references.filter(leads)].map((n) => f.at(n.line, n.column)));
    const everywhere = (caller: SymbolFact | undefined, to: string) => {
      const start = caller?.span.start ?? 0;
      const code = f.source.slice(start, caller?.span.end);
      return calledAs(to).every((word) => /^[\p{L}\p{N}_]+$/u.test(word) && [...code.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_])${word}(?![\\p{L}\\p{N}_])`, 'gu'))].every((m) => said.has(start + m.index)));
    };

    const not: CompiledFile['not'] = [];
    const suggested = [...(f.own.maybe ?? []), ...f.own.calls.filter((c) => c.confidence === 'syntactic')];
    for (const { from, to } of suggested) {
      const target = symbols.get(to);
      const caller = symbols.get(from);
      const key = `${from}\u0000${to}`;
      if (!target || !hasCode(target) || !usrsOf.has(to) || calls.has(key) || maybe.has(key)) continue;
      // A C++ constructor is named like its type, and can run wherever the type is named (`std::make_shared<Oven>(3)`).
      const path = pathOf(to);
      if (path.at(-1) === path.at(-2)) continue;
      const there = named.get(`${from}\u0000${baseOf(target)}`);
      if (!there || !everywhere(caller, to) || [...(implemented.get(to) ?? [])].some((usr) => there.usrs.has(usr))) continue;
      // Clang doesn't say what a class made from a template, or following one (`>` in the ids), overrides there.
      if (there.virtual && [...(usrsOf.get(to) ?? []), ...(implemented.get(to) ?? [])].some((usr) => usr.includes('>'))) continue;
      not.push({ from, to, goes: [...there.to] });
    }
    const prev = out[f.path];
    // A file compiled for two targets is indexed for each: what either says it calls, it calls.
    const merge = (a: { from: string; to: string }[], b: { from: string; to: string }[]) => [...new Map([...a, ...b].map((c) => [`${c.from}\u0000${c.to}`, c])).values()];
    const all = merge(prev?.calls ?? [], [...calls.values()]);
    const has = new Set(all.map((c) => `${c.from}\u0000${c.to}`));
    const unsure = merge(prev?.maybe ?? [], [...maybe.values()]).filter((c) => !has.has(`${c.from}\u0000${c.to}`));
    const could = new Set(unsure.map((c) => `${c.from}\u0000${c.to}`));
    const wrong = prev ? not.filter((n) => prev.not.some((p) => p.from === n.from && p.to === n.to)) : not;
    out[f.path] = { hash: f.own.hash, calls: all, maybe: unsure, not: wrong.filter((n) => !has.has(`${n.from}\u0000${n.to}`) && !could.has(`${n.from}\u0000${n.to}`)) };
  }
  return out;
}
