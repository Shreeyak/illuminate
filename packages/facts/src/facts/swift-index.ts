// What the Swift compiler knows about calls, in this repo's terms. A build leaves an index: every name in every file it
// compiled, with the declaration it stands for. The server builds and reads that index, only when the person asks
// (`compiler.ts` there); this turns it into links between symbols. Pure: the index comes in as text.
import type { FileFacts, SymbolFact } from '../contracts/facts';

/** What the compiler says about the calls in one file, and the source it said it about. */
export type CompiledFile = {
  /** Content hash of the source that was compiled (`FileFacts.hash`). It says nothing about any other version. */
  hash: string;
  calls: { from: string; to: string }[];
  /** A call to a protocol's requirement, or to a method that is overridden: which of these runs is only known then. */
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

type Name = { line: number; column: number; usr: string; name: string; kind: number };
type IndexedFile = { path: string; /** When the compiler last wrote it (epoch ms). */ builtAt: number; definitions: Name[]; references: Name[] };
export type SwiftIndex = { files: IndexedFile[]; /** A declaration, and what it overrides or implements. */ overrides: Map<string, string[]> };

/** Reads what the index reader prints (`swift-index-reader.ts` in the server): one tab-separated line per fact. */
export function parseSwiftIndex(text: string, root: string): SwiftIndex {
  const files: IndexedFile[] = [];
  const overrides = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    const [what, ...f] = line.split('\t');
    if (what === 'F') files.push({ builtAt: Number(f[0]), path: f[1]!.slice(root.length + 1), definitions: [], references: [] });
    else if (what === 'O') overrides.set(f[0]!, [...(overrides.get(f[0]!) ?? []), f[1]!]);
    else if (what === 'D' || what === 'R') {
      const at = { line: Number(f[0]), column: Number(f[1]), kind: Number(f[2]), usr: f[3]!, name: f[4]!.replace(/\(.*$/, '') };
      files.at(-1)?.[what === 'D' ? 'definitions' : 'references'].push(at);
    }
  }
  return { files, overrides };
}

const CONSTRUCTOR = 22;
/** Enum, struct, class: what a reference beside a constructor's names. */
const TYPES = new Set([5, 6, 7]);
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
export function compiledCalls(index: SwiftIndex, facts: Readonly<Record<string, FileFacts>>, read: (path: string) => string | null): CompiledCalls {
  const symbols = new Map(Object.values(facts).flatMap((f) => f.symbols.map((s) => [s.id, s] as const)));
  const placed = index.files.flatMap((f) => {
    const own = facts[f.path];
    const source = own ? read(f.path) : null;
    if (!own || source === null) return [];
    const at = offsets(source);
    const around = (offset: number) => own.symbols.reduce<SymbolFact | null>((best, s) => (s.span.start <= offset && offset < s.span.end && (!best || s.span.end - s.span.start <= best.span.end - best.span.start) ? s : best), null);
    return [{ ...f, own, source, at, around }];
  });

  // Where each declaration is. One compiled in two modules has a name in each, and is still one symbol here.
  const declared = new Map<string, string>();
  for (const f of placed) {
    for (const d of f.definitions) {
      const s = f.around(f.at(d.line, d.column));
      // One the facts don't list (a local, a generated member) sits inside another symbol: the name tells them apart.
      if (s && (baseOf(s) === d.name || (TYPES.has(d.kind) && !hasCode(s) && baseOf(s).split('.').at(-1) === d.name))) declared.set(d.usr, s.id);
    }
  }
  const implementers = new Map<string, Set<string>>();
  const implemented = new Map<string, Set<string>>();
  const put = (map: Map<string, Set<string>>, key: string, value: string) => (map.get(key) ?? map.set(key, new Set()).get(key)!).add(value);
  for (const usr of index.overrides.keys()) {
    const own = declared.get(usr);
    const seen = new Set<string>();
    for (const queue = [usr]; queue.length; ) {
      for (const up of index.overrides.get(queue.pop()!) ?? []) {
        if (seen.has(up)) continue;
        seen.add(up);
        queue.push(up);
        if (!own) continue;
        put(implementers, up, own);
        put(implemented, own, up);
      }
    }
  }

  const out: CompiledCalls = {};
  for (const f of placed) {
    const calls = new Map<string, { from: string; to: string }>();
    const maybe = new Map<string, { from: string; to: string }>();
    /** Per caller and name: what the compiler says that name is there. */
    const named = new Map<string, { usrs: Set<string>; to: Set<string> }>();
    const typesAt = new Map(f.references.filter((r) => TYPES.has(r.kind)).map((r) => [`${r.line}:${r.column}`, r.usr]));
    for (const r of f.references) {
      const offset = f.at(r.line, r.column);
      const from = f.around(offset)?.id ?? f.path;
      const to = declared.get(r.usr) ?? null;
      const key = `${from}\u0000${r.name}`;
      const seen = named.get(key) ?? named.set(key, { usrs: new Set(), to: new Set() }).get(key)!;
      seen.usrs.add(r.usr);
      if (to) seen.to.add(to);
      const link = (map: typeof calls, id: string | undefined) => { if (id && id !== from) map.set(`${from}\u0000${id}`, { from, to: id }); };
      const target = to ? symbols.get(to) : null;
      if (target && (hasCode(target) || implementers.has(r.usr))) link(calls, to!);
      if (r.kind === CONSTRUCTOR) {
        const type = typesAt.get(`${r.line}:${r.column}`);
        link(calls, type && declared.get(type));
      }
      for (const id of implementers.get(r.usr) ?? []) link(maybe, id);
    }

    const not: CompiledFile['not'] = [];
    const suggested = [...(f.own.maybe ?? []), ...f.own.calls.filter((c) => c.confidence === 'syntactic')];
    const known = new Set(declared.values());
    for (const { from, to } of suggested) {
      const target = symbols.get(to);
      const caller = symbols.get(from);
      const key = `${from}\u0000${to}`;
      if (!target || !hasCode(target) || !known.has(to) || calls.has(key) || maybe.has(key)) continue;
      // What `#if` left out of this build wasn't compiled, so the compiler can't rule on it.
      if (/^[ \t]*#if\b/m.test(caller ? f.source.slice(caller.span.start, caller.span.end) : f.source)) continue;
      const there = named.get(`${from}\u0000${baseOf(target)}`);
      if (!there || [...(implemented.get(to) ?? [])].some((usr) => there.usrs.has(usr))) continue;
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
