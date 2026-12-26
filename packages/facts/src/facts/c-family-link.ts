// Links the calls in a C, C++ or Objective-C file to the functions they reach, and each declaration in a header to the
// body it stands for. A file sees what it includes, and what that includes, so a name is looked for there, in the
// namespaces and classes around the call, and a method by the type it is called on when the code spells that type out.
// Overloads are told apart by how many arguments they take and no further, and templates are not worked out: when more
// than one function fits, there is no link, since a wrong arrow is worse than a missing one. What such a call could
// reach is kept apart (`maybe`), for the checker.
import type { CallConfidence, FileFacts } from '../contracts/facts';
import { dirname, normalizePath } from '../imports';
import { isCFamily, isHeader, isShaderFile, readC, type CAlias, type CClass, type CExpr, type CFile, type CFunction, type CScope, type CSite, type CType } from './c-family';
import type { Args } from './swift';
import type { SwiftProject } from './swift-link';
import { asInit, isSelector, startsWithWords, type Selector } from './swift-objc';

type Parser = import('@vscode/tree-sitter-wasm').Parser;
export type CSources = {
  files?: () => readonly string[];
  read?: (path: string) => string | null;
  /** Read many files at once, when that is cheaper than one by one (from a commit). */
  preload?: (paths: readonly string[]) => void;
  /** The repo's Swift, when it has any. */
  swift?: () => SwiftProject | null;
};

type Fn = { file: string; f: CFunction };
type Cls = { file: string; c: CClass };
type Alias = { file: string; a: CAlias };
type Place = { file: string; scope: CScope };
/** What an expression is: an object of a class in this repo (`key`), or of a type from elsewhere. `meta`: the class itself. */
type Value = { key: string | null; type: CType; meta: boolean };

const MAX_DEPTH = 10;
/** How many expressions one can be worked out from, each from the next. */
const MAX_STEPS = 200;
const TEST_FILE = /(^|\/)\w*(?:tests?|mocks?|fixtures?)\/|(?:Tests?|Mocks?|_test|_unittest)\.\w+$/i;
/** Names C's own library has: `<string.h>` is never the repo's `util/string.h`. */
const C_LIBRARY = new Set(['assert', 'complex', 'ctype', 'errno', 'fenv', 'float', 'inttypes', 'iso646', 'limits', 'locale', 'math', 'setjmp', 'signal', 'stdalign', 'stdarg', 'stdatomic', 'stdbool', 'stddef', 'stdint', 'stdio', 'stdlib', 'stdnoreturn', 'string', 'tgmath', 'threads', 'time', 'uchar', 'wchar', 'wctype', 'unistd', 'fcntl', 'poll', 'pthread', 'sched', 'semaphore', 'syslog', 'termios', 'dirent', 'dlfcn', 'netdb', 'glob', 'regex', 'pwd', 'grp', 'strings', 'malloc', 'alloca', 'memory', 'process', 'io', 'windows', 'zlib']);
/** Types that hold a value `->` goes through to, and types that hold many. */
const POINTER = /(?:^|_)(?:ptr|ref|ref_ptr|refptr)$|(?:Ptr|Ref|Pointer|Handle)$|^optional$/;
const COLLECTION = new Set(['vector', 'array', 'deque', 'list', 'forward_list', 'set', 'unordered_set', 'multiset', 'span', 'initializer_list', 'queue', 'stack', 'priority_queue', 'NSArray', 'NSMutableArray', 'NSSet', 'NSMutableSet', 'NSOrderedSet', 'NSHashTable', 'NSEnumerator']);
const DICTIONARY = new Set(['map', 'unordered_map', 'multimap', 'NSDictionary', 'NSMutableDictionary', 'NSMapTable', 'NSCache']);
const ITEM_OF = new Set(['front', 'back', 'at', 'top', 'value', 'firstObject', 'lastObject', 'anyObject', 'nextObject', 'objectAtIndex:', 'objectForKey:', 'objectForKeyedSubscript:', 'objectAtIndexedSubscript:']);
/** Any object can be one of these. */
const ANY = new Set(['id', 'instancetype', 'auto']);
const add = <K, V>(map: Map<K, V[]>, key: K, value: V) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
const lastOf = (key: string) => key.slice(key.lastIndexOf('::') + 2);
/** A method with its parameters' types, which are the first names its scope has. */
const selectorOf = (f: CFunction): Selector => ({
  name: f.name,
  types: [...f.scope.locals.values()].slice(0, f.max).map(([l]) => (l!.type?.path[0] === 'id' && l!.type.args[0]?.path[0]) || (l!.type?.path.at(-1) ?? null)), // `id<Baker>` is a `Baker`
});

/** How many folders two paths share from the top. */
export const shared = (a: string, b: string) => { const [x, y] = [a.split('/'), b.split('/')]; let n = 0; while (n < x.length - 1 && x[n] === y[n]) n++; return n; };

export class CProject {
  private list: string[] | null = null;
  private readonly texts = new Map<string, string | null>();
  private readonly loaded = new Map<string, CFile>();
  private readonly functions = new Map<string, Fn[]>(); // by full name
  private readonly named = new Map<string, Fn[]>(); // by last name
  private readonly classes = new Map<string, Cls[]>();
  private readonly aliases = new Map<string, Alias[]>();
  /** Files by the last part of their path, and by the names that are followed by `(` in them. */
  private byBase: Map<string, string[]> | null = null;
  private mentions: Map<string, string[]> | null = null;
  private classNames: Map<string, string[]> | null = null;

  /** `reads`: which files are its own. */
  constructor(private readonly sources: CSources, private readonly parser: Parser, private readonly reads = isCFamily) {}

  private read(path: string) {
    if (!this.texts.has(path)) this.texts.set(path, this.sources.read?.(path) ?? null);
    return this.texts.get(path)!;
  }
  private files(): string[] {
    if (!this.list) {
      this.list = (this.sources.files?.() ?? []).filter(this.reads);
      this.sources.preload?.(this.list);
    }
    return this.list;
  }

  load(path: string, source: string | null = this.read(path)): CFile | null {
    const hit = this.loaded.get(path);
    if (hit) return hit;
    return source === null ? null : this.take(path, readC(path, source, this.parser));
  }
  /** Adds a file that has been read. */
  take(path: string, file: CFile): CFile {
    this.loaded.set(path, file);
    for (const f of file.functions) { add(this.functions, f.key, { file: path, f }); add(this.named, f.name, { file: path, f }); }
    for (const c of file.classes) add(this.classes, c.key, { file: path, c });
    for (const a of file.aliases) add(this.aliases, a.key, { file: path, a });
    return file;
  }

  // -------------------------------------------------------------- what a file sees

  /**
   * The repo's file an `#include` names: beside the file, else the one whose path ends that way, the nearest when several
   * do. More than one when they are as near (`liba/util.h` and `libb/util.h`), the likeliest first.
   */
  private including(from: string, path: string, angled: boolean): string[] {
    const beside = normalizePath(`${dirname(from)}/${path}`);
    if (!this.byBase) {
      this.byBase = new Map();
      for (const f of this.files()) add(this.byBase, f.slice(f.lastIndexOf('/') + 1), f);
    }
    const clean = path.replace(/^(?:\.\.?\/)+/, '');
    const same = this.byBase.get(clean.slice(clean.lastIndexOf('/') + 1)) ?? [];
    if (!angled && beside !== null && same.includes(beside)) return [beside];
    if (angled && C_LIBRARY.has(path.replace(/\.h$/, ''))) return [];
    let fit = same.filter((f) => f === clean || f.endsWith(`/${clean}`));
    // `<Bakery/Oven.h>`: a framework's headers are all under its name, wherever they are kept.
    if (!fit.length && /^\w+\/[^/]+\.h$/.test(clean)) fit = same.filter((f) => f.split('/').some((d) => d.startsWith(clean.slice(0, clean.indexOf('/')))));
    const near = Math.max(...fit.map((f) => shared(f, from)));
    return fit.filter((f) => shared(f, from) === near).sort((a, b) => a.length - b.length || a.localeCompare(b));
  }
  private readonly direct = new Map<string, string[]>();
  private includesOf(file: string): string[] {
    let hit = this.direct.get(file);
    if (!hit) {
      const own = this.load(file);
      this.direct.set(file, (hit = [...new Set((own?.includes ?? []).flatMap((i) => this.including(file, i.path, i.angled)))]));
    }
    return hit;
  }
  private readonly closures = new Map<string, Set<string>>();
  /** The file, and every file it includes, however many steps away. */
  reach(file: string): Set<string> {
    let out = this.closures.get(file);
    if (out) return out;
    out = new Set([file]);
    for (const f of out) for (const i of this.includesOf(f)) out.add(i); // a set grows as it is read
    this.closures.set(file, out);
    return out;
  }
  private users: Map<string, string[]> | null = null;
  private readonly wider = new Map<string, Set<string>>();
  /**
   * What a header can see on top of that: what the files that include it had included before. Only their own `#include`
   * lines are read for this, not the files.
   */
  private around(file: string): Set<string> {
    const hit = this.wider.get(file);
    if (hit) return hit;
    const out = new Set<string>();
    this.wider.set(file, out);
    if (!isHeader(file)) return out;
    if (!this.users) {
      this.users = new Map();
      for (const f of this.files()) {
        for (const m of (this.read(f) ?? '').matchAll(/^[ \t]*#[ \t]*(?:include|import)[ \t]*(?:"([^"\n]+)"|<([^>\n]+)>)/gm)) {
          for (const to of this.including(f, (m[1] ?? m[2])!, m[2] !== undefined)) add(this.users, to, f);
        }
      }
    }
    for (const user of (this.users.get(file) ?? []).slice(0, 20)) for (const f of this.reach(user)) out.add(f);
    return out;
  }

  /** The files whose text has a function's name before a `(`, or before a `:` in Objective-C. */
  private mentioning(name: string): string[] {
    if (!this.mentions) {
      this.mentions = new Map();
      for (const f of this.files()) {
        const names = new Set<string>();
        const text = this.read(f) ?? '';
        for (const m of text.matchAll(/([A-Za-z_]\w*)\s*\(/g)) names.add(m[1]!);
        for (const m of text.matchAll(/^[ \t]*[-+][ \t]*(?:\([^;{]*?\))?[ \t]*([A-Za-z_]\w*)/gm)) names.add(m[1]!);
        for (const n of names) add(this.mentions, n, f);
      }
    }
    const word = /^operator/.test(name) ? 'operator' : /^~?(\w+)/.exec(name)?.[1] ?? name;
    return this.mentions.get(word) ?? [];
  }
  private everywhere(name: string): Fn[] {
    for (const f of this.mentioning(name)) this.load(f);
    return this.named.get(name) ?? [];
  }
  /** The files that say what a class is. */
  private declaring(name: string): string[] {
    if (!this.classNames) {
      this.classNames = new Map();
      for (const f of this.files()) {
        const names = new Set<string>();
        for (const m of (this.read(f) ?? '').matchAll(/(?:\b(?:class|struct|union)\s+(?:[A-Z_]+\s+)?|@(?:interface|protocol|implementation)\s+)(\w+)(?=[^;()]*?[{:<\n(])/g)) names.add(m[1]!);
        for (const n of names) add(this.classNames, n, f);
      }
    }
    return this.classNames.get(name) ?? [];
  }
  private seen(file: string, at: string): boolean { return this.reach(at).has(file) || this.around(at).has(file); }

  // -------------------------------------------------------------- types

  /** Every full name a path could have at a place, the nearest first. */
  private names(path: readonly string[], at: Place, root = false): string[] {
    const full = path.join('::');
    if (path.length > 1 && this.macroNamespaces().has(path[0]!)) return this.names(path.slice(1), at, root);
    if (root) return [full];
    const out: string[] = [];
    for (let n = at.scope.path.length; n >= 0; n--) out.push([...at.scope.path.slice(0, n), full].join('::'));
    for (const f of this.reach(at.file)) for (const u of this.loaded.get(f)?.using ?? []) if (f === at.file || isHeader(f)) out.push([...u, full].join('::'));
    return out;
  }
  private opened: Set<string> | null = null;
  /** Namespaces a macro opens (`#define BAKERY_BEGIN namespace bakery {`): what is in them is read as in none. */
  private macroNamespaces(): Set<string> {
    if (!this.opened) {
      this.opened = new Set();
      const words = new Map<string, string>(); // `#define BAKERY_NAMESPACE bakery`
      for (const f of this.files()) {
        for (const m of (this.read(f) ?? '').matchAll(/^[ \t]*#[ \t]*define[ \t]+(\w+)(?:[ \t]|\\\r?\n)+(?:(\w+)[ \t]*$|((?:inline\s+)?namespace\s(?:[^\\\n]|\\\r?\n)*))/gm)) {
          if (m[2]) words.set(m[1]!, m[2]);
          else for (const n of m[3]!.matchAll(/namespace\s+(\w+)/g)) this.opened.add(n[1]!);
        }
      }
      for (const n of this.opened) if (words.has(n)) this.opened.add(words.get(n)!);
    }
    return this.opened;
  }
  private generic(scope: CScope, name: string) { for (let s: CScope | null = scope; s; s = s.parent) if (s.generics?.has(name)) return true; return false; }

  /**
   * What a written type is here: a class of this repo, a type from elsewhere (no `key`), or null when that can't be told
   * (a template's parameter, `id`, `auto`).
   */
  private typed(type: CType | null, at: Place, depth = 0): Value | null {
    const head = type?.path[0];
    if (!type || !head || depth > MAX_DEPTH) return null;
    if (type.path.length === 1 && this.generic(at.scope, head)) return null;
    for (let s: CScope | null = at.scope; s; s = s.parent) {
      const to = s.types?.get(head);
      if (to !== undefined) return to && type.path.length === 1 && to.path[0] !== head ? this.typed(to, { file: at.file, scope: s }, depth + 1) : null;
    }
    if (type.path.length === 1 && ANY.has(head)) {
      const protocol = head === 'id' ? type.args[0]?.path[0] : undefined;
      if (!protocol) return null;
      const key = `@${protocol}`;
      if (!this.classes.has(key)) for (const f of this.declaring(protocol)) this.load(f);
      return this.classes.has(key) ? { key, type, meta: false } : null;
    }
    this.reach(at.file);
    this.around(at.file);
    for (const key of this.names(type.path, at)) {
      const cls = this.classes.get(key)?.filter((c) => c.c.kind === 'class');
      if (cls?.some((c) => this.seen(c.file, at.file))) return { key, type, meta: false };
      const said = this.aliases.get(key)?.filter((a) => this.seen(a.file, at.file)) ?? [];
      if (new Set(said.map((a) => a.a.to.path.join('::'))).size > 1) return null; // one per side of an `#if`
      const alias = said[0];
      if (alias && alias.a.to.path.join('::') !== type.path.join('::')) {
        const to = this.typed(alias.a.to, { file: alias.file, scope: alias.a.scope }, depth + 1);
        // `using TillPtr = std::shared_ptr<T>` for whatever T is given.
        return to && !to.key && !to.type.args.length && type.args.length ? { ...to, type: { ...to.type, args: type.args } } : to;
      }
    }
    // An Objective-C class has one name in the whole program, so where it is declared doesn't matter.
    const own = type.path.at(-1)!;
    const known = this.declaring(own);
    if (known.length && this.loaded.get(at.file)?.objc) {
      for (const f of known) this.load(f);
      if (this.classes.get(own)?.some((c) => c.c.kind === 'class')) return { key: own, type, meta: false };
    }
    // The repo has one of that name, out of sight: an include that wasn't found, or another's. No telling.
    return known.length && head !== 'std' ? null : { key: null, type, meta: false };
  }

  private readonly homes = new Map<string, Set<string>>();
  /** The files that say what a class is, of those a file sees. */
  private home(key: string, file: string): Set<string> {
    const id = `${key}\u0000${file}`;
    let hit = this.homes.get(id);
    if (!hit) {
      const near = this.reach(file); // and reads them, so the classes in them are known
      const of = (files: Set<string>) => new Set((this.classes.get(key) ?? []).flatMap((c) => (files.has(c.file) ? [c.file] : [])));
      hit = of(near);
      if (!hit.size) hit = of(this.around(file));
      this.homes.set(id, hit);
    }
    return hit;
  }
  /** Whether what a file calls `key` is another class than the one `at` sees: two programs, or two tests, can each have their own. */
  private another(key: string, file: string, at: string): boolean {
    if (!at || file === at || this.classes.get(key)?.some((c) => c.c.objc)) return false;
    const [ours, theirs] = [this.home(key, at), this.home(key, file)];
    return ours.size > 0 && theirs.size > 0 && ![...theirs].some((f) => ours.has(f));
  }
  private readonly gathered = new Set<string>();
  /** What says what a class is, as a file sees it. */
  private parts(key: string, at: string): Cls[] {
    if (!this.gathered.has(key) && this.classes.get(key)?.some((c) => c.c.objc)) {
      this.gathered.add(key);
      for (const f of this.declaring(key.replace(/^@/, ''))) this.load(f);
    }
    return (this.classes.get(key) ?? []).filter((c) => !this.another(key, c.file, at));
  }

  private bases(key: string, at: string): string[] {
    return this.parts(key, at).flatMap((c) => c.c.bases.flatMap((b) => {
      const to = this.typed(b, { file: c.file, scope: c.c.scope });
      return to?.key && to.key !== key ? [to.key] : [];
    }));
  }
  /** Whether everything a class takes on is in this repo, so that what isn't found on it isn't there. */
  private whole(key: string, at: string, depth = 0): boolean {
    const all = this.parts(key, at);
    // Only categories of it here: the class itself is an SDK's.
    return depth > MAX_DEPTH || (all.some((c) => c.c.symbol || c.c.kind === 'protocol') && all.every((c) => c.c.bases.every((b) => {
      const to = this.typed(b, { file: c.file, scope: c.c.scope });
      return !!to?.key && this.whole(to.key, c.file, depth + 1);
    })));
  }
  /** An SDK's class: only categories of it are here. */
  private isOutside(key: string, at: string): boolean { return !key.startsWith('@') && this.parts(key, at).every((c) => !c.c.symbol); }
  private chain(key: string, at: string): string[] {
    const out = new Set([key]);
    for (const k of out) { if (out.size > 60) break; for (const b of this.bases(k, at)) out.add(b); }
    return [...out];
  }
  /** What a class has by that name: its own, else the nearest it inherits. */
  private members(key: string, name: string, at: string, want: (f: CFunction) => boolean = () => true): Fn[] {
    if (/^@|^\w+$/.test(key) && this.loaded.get(at)?.objc) for (const f of this.mentioning(name)) this.load(f); // a category can be in any file
    for (const k of this.chain(key, at)) {
      const found = (this.functions.get(`${k}::${name}`) ?? []).filter((e) => want(e.f) && !this.another(k, e.file, at));
      if (found.length) return found;
    }
    return [];
  }
  private fieldOf(key: string, name: string, at: string): Value | null | undefined {
    for (const k of this.chain(key, at)) for (const c of this.parts(k, at)) {
      const type = c.c.fields.get(name);
      if (type !== undefined) return this.typed(type, { file: c.file, scope: { ...c.c.scope, path: k.split('::') } });
    }
    return undefined;
  }

  // -------------------------------------------------------------- values

  private local(scope: CScope, name: string, at: number) {
    for (let s: CScope | null = scope; s; s = s.parent) {
      const local = s.locals.get(name)?.findLast((l) => l.at <= at);
      if (local) return { local, scope: s };
    }
    return null;
  }
  private inside(v: Value | null, n = 0): Value | null { return v && !v.key ? this.held(v, n) : null; }
  private readonly places = new WeakMap<CType, Place>();
  private held(v: Value, n: number): Value | null { const arg = v.type.args[n]; return arg ? this.typed(arg, this.places.get(v.type) ?? this.here!) : null; }
  private here: Place | null = null;
  private item(v: Value | null): Value | null {
    const kind = v?.type.path.at(-1) ?? '';
    return COLLECTION.has(kind) ? this.inside(v) : DICTIONARY.has(kind) ? this.inside(v, 1) : null;
  }
  private through(v: Value | null): Value | null {
    if (!v) return null;
    if (v.key) return v.type.args.length && this.members(v.key, 'operator->', this.here!.file).length ? this.held(v, 0) : v;
    return POINTER.test(v.type.path.at(-1)!) ? this.inside(v) : v;
  }

  /** What each expression of the call being linked is, so that a long chain is followed once and not again at every step. */
  private readonly worked = new Map<CExpr, Value | null>();
  private steps = 0;
  private value(e: CExpr, at: Place, pos: number): Value | null {
    const hit = this.worked.get(e);
    if (hit !== undefined || this.steps >= MAX_STEPS) return hit ?? null;
    this.steps++;
    const v = this.valueOf(e, at, pos);
    this.steps--;
    this.worked.set(e, v);
    return v;
  }
  private valueOf(e: CExpr, at: Place, pos: number): Value | null {
    const next = (x: CExpr) => this.value(x, at, pos);
    switch (e.k) {
      case 'self': return at.scope.owner && this.classes.has(at.scope.owner) ? { key: at.scope.owner, type: { path: [], args: [] }, meta: at.scope.onClass } : null;
      case 'super': {
        const up = at.scope.owner ? this.bases(at.scope.owner, at.file).find((b) => !b.startsWith('@')) : undefined;
        return up ? { key: up, type: { path: [], args: [] }, meta: at.scope.onClass } : null;
      }
      case 'typed': return this.typed(e.type, at);
      case 'deref': return this.through(next(e.of));
      case 'element': return this.item(next(e.of));
      case 'name': {
        const own = e.path.at(-1)!;
        if (e.path.length === 1 && !e.root) {
          const l = this.local(at.scope, own, pos);
          // What it starts as was written before there was one: in `for (auto &loaf : loaf.slices())`, the second is another.
          if (l) return l.local.type ? this.typed(l.local.type, at) : l.local.init ? this.value(l.local.init, { file: at.file, scope: l.scope }, l.local.at - 1) : null;
          const field = at.scope.owner ? this.fieldOf(at.scope.owner, own, at.file) : undefined;
          if (field !== undefined) return field;
        } else if (e.path.length > 1) { // `Oven::till_`
          const cls = this.typed({ path: e.path.slice(0, -1), args: [] }, at);
          const field = cls?.key ? this.fieldOf(cls.key, own, at.file) : undefined;
          if (field !== undefined) return field;
        }
        const type = this.typed({ path: e.path, args: [] }, at);
        return type?.key ? { ...type, meta: true } : null;
      }
      case 'member': {
        const on = e.arrow ? this.through(next(e.of)) : next(e.of);
        if (!on) return null;
        if (e.name === 'class' && this.loaded.get(at.file)?.objc) return { ...on, meta: true };
        if (!on.key) return ITEM_OF.has(e.name) ? this.item(on) : null;
        const field = this.fieldOf(on.key, e.name, at.file);
        if (field !== undefined) return field;
        const got = this.members(on.key, e.name, at.file); // `self.till`, a method with no arguments
        return got.length && this.loaded.get(at.file)?.objc ? this.returned(got, on, at) : null;
      }
      case 'call': {
        if (e.fn.k === 'typed') return this.typed(e.fn.type, at);
        if (e.fn.k === 'member') {
          const on = e.fn.arrow ? this.through(next(e.fn.of)) : next(e.fn.of);
          if (on && !on.key) return e.fn.name === 'get' && POINTER.test(on.type.path.at(-1)!) ? this.inside(on) : ITEM_OF.has(e.fn.name) ? this.item(on) ?? this.through(on) : null;
        }
        const made = e.fn.k === 'name' && !this.local(at.scope, e.fn.path[0]!, pos) && !this.isFunction(e.fn, at) ? this.typed({ path: e.fn.path, args: [] }, at) : null;
        if (made?.key) return made;
        const found = this.callees(e, at, pos);
        return found.sure.length ? this.returned(found.sure, null, at) : null;
      }
      case 'message': {
        const on = next(e.to);
        if (!on) return null;
        if (e.selector === 'class' || e.selector === 'self') return e.selector === 'class' ? { ...on, meta: true } : on;
        if (!on.key) return on.meta || !ITEM_OF.has(e.selector) ? (/^(?:alloc|new|init|copy|mutableCopy|autorelease|retain|array|dictionary|set)/.test(e.selector) ? { ...on, meta: false } : null) : this.item(on);
        const got = this.members(on.key, e.selector, at.file, (f) => f.onClass === on.meta);
        if (got.length) return this.returned(got, on, at);
        return /^(?:alloc|new|init|copy|mutableCopy|autorelease|retain|shared\w*|default\w*)/.test(e.selector) ? { ...on, meta: false } : null;
      }
      default: return null;
    }
  }
  /** What a function gives back, when everything it could be agrees. `instancetype` and an `init`'s `id` are the receiver's own. */
  private returned(list: readonly Fn[], on: Value | null, at: Place): Value | null {
    const { f, file } = list[0]!;
    if (!f.returns || list.some((x) => x.f.returns?.path.at(-1) !== f.returns!.path.at(-1))) return null;
    const place: Place = { file, scope: f.scope };
    if (on && ANY.has(f.returns.path[0]!) && !f.returns.args.length) return f.returns.path[0] === 'instancetype' || /^init|^alloc|^new/.test(f.name) ? { ...on, meta: false } : null;
    const v = this.typed(f.returns, place) ?? null;
    if (v) this.places.set(v.type, place);
    return v ?? (this.loaded.get(file)?.objc ? null : this.typed(f.returns, at));
  }

  // -------------------------------------------------------------- calls

  private takes(f: CFunction, args: number) { return args >= f.min && args <= f.max; }
  private visible(x: Fn, at: string) { return x.f.internal ? x.file === at || (isHeader(x.file) && this.seen(x.file, at)) : this.seen(x.file, at); }
  /** Whether a name is a function's where a type can have it too: C lets the two share one, and `timer(3)` is then the call. */
  private isFunction(name: { path: string[]; root: boolean }, at: Place): boolean {
    this.reach(at.file);
    this.around(at.file);
    for (const key of this.names(name.path, at, name.root)) {
      if (this.functions.get(key)?.some((x) => !x.f.owner && this.visible(x, at.file))) return true;
      if ([...this.classes.get(key) ?? [], ...this.aliases.get(key) ?? []].some((x) => this.seen(x.file, at.file))) return false;
    }
    return false;
  }
  /** What was found, by function: each with its declarations, and its bodies (one per platform when it has several). */
  private distinct(list: readonly Fn[]): Fn[][] {
    const out = new Map<string, Fn[]>();
    for (const e of list) if (!out.get(`${e.f.key}\u0000${e.f.signature}`)?.includes(e)) add(out, `${e.f.key}\u0000${e.f.signature}`, e);
    return [...out.values()];
  }

  /**
   * What a call reaches: `sure` when the code says so (declarations of one function), else what it could reach
   * (`maybe`): what has its name, takes that many arguments and can be seen from there, on the type it is made on when
   * that is known. Neither when it goes elsewhere, such as to a method of a type from another library.
   */
  private callees(e: CExpr & { k: 'call' | 'message' }, at: Place, pos: number): { sure: Fn[]; maybe: Fn[] } {
    const nothing = { sure: [], maybe: [] };
    const settle = (found: Fn[], fit: (f: CFunction) => boolean) => {
      const fits = found.filter((x) => fit(x.f));
      return this.distinct(fits).length === 1 ? { sure: fits, maybe: [] } : { sure: [], maybe: fits };
    };
    this.reach(at.file);
    this.around(at.file);
    if (e.k === 'message') {
      const on = this.value(e.to, at, pos);
      const all = this.everywhere(e.selector).filter((x) => x.f.owner);
      // `[button bake]`: what an SDK's class inherits from isn't in this repo, so a category here on any such class could have it.
      const added = (meta: boolean) => all.filter((x) => x.f.onClass === meta && this.isOutside(x.f.owner!, x.file));
      if (on && !on.key) return { sure: [], maybe: added(on.meta) };
      if (!on) {
        const onClass = e.to.k === 'name' && /^[A-Z]/.test(e.to.path[0]!) && !this.local(at.scope, e.to.path[0]!, pos);
        return { sure: [], maybe: onClass ? [] : all.filter((x) => !x.f.onClass) };
      }
      const own = this.members(on.key!, e.selector, at.file, (f) => f.onClass === on.meta);
      if (own.length) return { sure: own, maybe: [] };
      // `id<Baker>` can be anything that also has more.
      return { sure: [], maybe: on.key!.startsWith('@') ? all.filter((x) => !x.f.onClass) : this.whole(on.key!, at.file) ? [] : added(on.meta) };
    }
    const { fn, args } = e;
    const fit = (f: CFunction) => (e.more ? f.max >= args - 1 : this.takes(f, args));
    if (fn.k === 'member') {
      if (fn.via.length) {
        const base = this.typed({ path: fn.via, args: [] }, at);
        return base?.key ? settle(this.members(base.key, fn.name, at.file), fit) : nothing;
      }
      const on = fn.arrow ? this.through(this.value(fn.of, at, pos)) : this.value(fn.of, at, pos);
      if (on?.key) {
        const own = this.members(on.key, fn.name, at.file);
        if (own.length || this.whole(on.key, at.file)) return settle(own, fit);
      } else if (on) return nothing;
      const could = this.everywhere(fn.name).filter((x) => x.f.owner && fit(x.f) && this.classSeen(x, at.file));
      return { sure: [], maybe: could };
    }
    if (fn.k !== 'name') return nothing;
    const own = fn.path.at(-1)!;
    /** Whether the class this is in could have a method of that name from a class elsewhere, which would be the one called. */
    let hidden = false;
    if (fn.path.length === 1 && !fn.root) {
      if (this.local(at.scope, own, pos)) return nothing;
      const owner = at.scope.owner && this.classes.has(at.scope.owner) ? at.scope.owner : null;
      const isObjc = !!owner && this.parts(owner, at.file).some((c) => c.c.objc); // whose methods aren't called this way
      if (owner && !isObjc) {
        const mine = this.members(owner, own, at.file);
        if (mine.length) return settle(mine, fit);
        hidden = !this.whole(owner, at.file);
      }
      if (owner && this.fieldOf(owner, own, at.file) !== undefined) return nothing;
    }
    const visible = (x: Fn) => this.visible(x, at.file);
    const free = (list: Fn[]) => {
      const { sure, maybe } = settle(list, fit);
      // `bake(loaf)` is also looked for in the namespace of the type of `loaf`.
      const others = fn.path.length > 1 || fn.root || !args || !sure.length ? [] : this.named.get(own)!.filter((x) => !x.f.owner && x.f.key !== sure[0]!.f.key && fit(x.f) && x.f.key.includes('::') && visible(x));
      return hidden || others.length ? { sure: [], maybe: [...sure, ...maybe, ...others] } : { sure, maybe };
    };
    for (const key of this.names(fn.path, at, fn.root)) {
      const list = (this.functions.get(key) ?? []).filter(visible);
      if (list.length) return free(list);
      if (fn.path.length > 1) { // `Oven::make()`, which it may inherit
        const cls = this.typed({ path: fn.path.slice(0, -1), args: [] }, at);
        const found = cls?.key ? this.members(cls.key, own, at.file) : [];
        if (found.length) return settle(found, fit);
      }
      const alias = this.aliases.get(key)?.find((a) => this.seen(a.file, at.file));
      const to = alias && this.names(alias.a.to.path, { file: alias.file, scope: alias.a.scope }).flatMap((k) => this.functions.get(k) ?? []).filter(visible);
      if (to?.length) return free(to);
    }
    // By its arguments' namespace, from a base class that is a template, or on a template's own parameter.
    const of = fn.path.at(-2);
    const could = this.everywhere(own).filter((x) => fit(x.f) && !x.f.internal && (!of || this.generic(at.scope, of) || lastOf(x.f.owner ?? x.f.key.slice(0, -own.length - 2)) === of) && (x.f.owner ? (!!of || !!at.scope.owner) && this.classSeen(x, at.file) : this.seen(x.file, at.file)));
    return { sure: [], maybe: could };
  }
  /** Whether a method's class can be seen from a file. */
  private classSeen(x: Fn, at: string) {
    this.reach(x.file);
    const all = this.classes.get(x.f.owner!);
    return !all || (all.some((c) => this.seen(c.file, at)) && !this.another(x.f.owner!, x.file, at));
  }

  /** The bodies a declaration can stand for: one, or one per platform when a repo has several. */
  bodies(e: Fn): Fn[] {
    if (e.f.hasBody) return [e];
    if (e.f.internal) return [];
    const all = this.everywhere(e.f.name).filter((x) => x.f.hasBody && x.f.key === e.f.key && !x.f.internal && !(e.f.owner && this.another(e.f.owner, x.file, e.file)));
    const same = all.filter((x) => x.f.signature === e.f.signature);
    // The types may be written another way there; with as many parameters, and no other candidate, it is still the one.
    const fit = same.length || /^[-+]$/.test(e.f.signature) ? same : all.filter((x) => x.f.max === e.f.max);
    return same.length || fit.length < 2 ? fit : [];
  }

  private readonly overriding = new Map<string, Fn[]>();
  /** What runs when a method is called on an object of a class that has its own. */
  private overriders(e: Fn): Fn[] {
    const { owner, name, signature } = e.f;
    if (!owner) return [];
    const id = `${e.file}\u0000${owner}\u0000${name}\u0000${signature}`;
    let hit = this.overriding.get(id);
    if (!hit) {
      const list = this.everywhere(name).filter((x) => x.f.hasBody && x.f.owner && x.f.owner !== owner && x.f.onClass === e.f.onClass && x.f.max === e.f.max && this.chain(x.f.owner, x.file).includes(owner) && !this.another(owner, x.file, e.file));
      this.overriding.set(id, (hit = list));
    }
    return hit;
  }

  /** `<file>#<symbol>` for what a call reaches, or (`maybe`) could reach when that can't be told. */
  private targets(site: CSite, file: string): { to: string; confidence: CallConfidence | 'maybe' }[] {
    const at: Place = { file, scope: site.scope };
    this.here = at;
    this.worked.clear();
    const out: { to: string; confidence: CallConfidence | 'maybe' }[] = [];
    const idOf = (e: Fn) => `${e.file}#${e.f.symbol.name}`;
    const put = (list: readonly Fn[], sure: boolean) => {
      for (const found of this.distinct(list)) {
        const declared = found.filter((x) => !x.f.hasBody);
        const e = declared[0] ?? found[0]!;
        const all = declared.length ? this.bodies(e) : [];
        const bodies = all.length ? all : found.filter((x) => x.f.hasBody);
        const one = sure && bodies.length === 1;
        for (const b of bodies) out.push({ to: idOf(b), confidence: one ? 'syntactic' : 'maybe' });
        // Declared here, written elsewhere; or in two files, of which only one may be the one included.
        if (bodies.length !== 1) for (const d of declared) out.push({ to: idOf(d), confidence: sure && declared.length === 1 ? 'syntactic' : 'maybe' });
        if (!e.f.virtual && !this.loaded.get(e.file)?.objc) continue;
        const runs = this.overriders(e);
        // With one class that has it, that one runs. A test may be running its own stand-in.
        const only = sure && !bodies.length && e.f.virtual && runs.length === 1 && !TEST_FILE.test(file) && !this.followersInSwift(e.f).length;
        for (const r of runs) out.push({ to: idOf(r), confidence: only ? 'dispatch' : 'maybe' });
      }
    };
    const { expr } = site;
    if (site.what === 'ref') {
      if (expr.k === 'name') {
        // A function handed over by name: what it is given to calls it, so this isn't a call yet.
        const found = this.callees({ k: 'call', fn: expr, args: 0 }, at, site.at);
        const all = [...found.sure, ...found.maybe];
        const list = all.length ? all : this.names(expr.path, at, expr.root).flatMap((k) => this.functions.get(k) ?? []).filter((x) => this.seen(x.file, file));
        if (!this.local(site.scope, expr.path[0]!, site.at)) put(list, false);
      } else if (expr.k === 'message') {
        const own = site.scope.owner ? this.members(site.scope.owner, expr.selector, file, (f) => !f.onClass) : [];
        put(own.length ? own : this.everywhere(expr.selector), false);
      }
      return out;
    }
    if (site.what === 'read' || site.what === 'write') {
      if (expr.k !== 'member') return out;
      const on = this.value(expr.of, at, site.at);
      if (!on?.key) return out;
      const said = this.chain(on.key, file).flatMap((k) => this.parts(k, file)).find((c) => c.c.accessors.has(expr.name))?.c.accessors.get(expr.name);
      const name = said?.[site.what] ?? (site.what === 'read' ? expr.name : `set${expr.name[0]!.toUpperCase()}${expr.name.slice(1)}:`);
      put(this.members(on.key, name, file, (f) => f.onClass === on.meta), true);
      return out;
    }
    if (expr.k !== 'call' && expr.k !== 'message') return out;
    // Making an object reaches its class, and the constructor that runs.
    const type = expr.k !== 'call' ? null : expr.fn.k === 'typed' ? expr.fn.type : expr.fn.k === 'name' && !this.local(at.scope, expr.fn.path[0]!, site.at) && !(site.what === 'call' && this.isFunction(expr.fn, at)) ? { path: expr.fn.path, args: [] } : null;
    if (type && expr.k === 'call') {
      let made = this.typed(type, at);
      if (!made?.key && site.what === 'make' && site.scope.owner && expr.fn.k === 'name') { // `till_(3)` in a constructor
        made = this.fieldOf(site.scope.owner, expr.fn.path.at(-1)!, file) ?? null;
        if (made?.type.far) return out;
      }
      if (made?.key) {
        const all = this.parts(made.key, file).filter((c) => c.c.symbol && this.seen(c.file, file));
        for (const c of all) out.push({ to: `${c.file}#${c.c.symbol!.name}`, confidence: all.length === 1 ? 'syntactic' : 'maybe' });
        const makers = (this.functions.get(`${made.key}::${lastOf(`::${made.key}`)}`) ?? []).filter((x) => this.takes(x.f, expr.args) && !this.another(made.key!, x.file, file));
        put(makers, this.distinct(makers).length === 1);
        return out;
      }
      if (expr.fn.k === 'typed' || site.what === 'make') return out;
    }
    if (expr.k === 'message' && /^(?:alloc|allocWithZone:|new)$/.test(expr.selector)) { // `[[Till alloc] init]` makes a `Till`
      const made = this.value(expr.to, at, site.at);
      const all = made?.key && made.meta ? this.parts(made.key, file).filter((c) => c.c.symbol && c.c.kind === 'class') : [];
      const cls = all.find((c) => !isHeader(c.file)) ?? all[0];
      if (cls) out.push({ to: `${cls.file}#${cls.c.symbol!.name}`, confidence: 'syntactic' });
    }
    const { sure, maybe } = this.callees(expr, at, site.at);
    put(sure, true);
    put(maybe, false);
    if (expr.k === 'message') out.push(...this.inSwift(expr, sure, at, site.at).map((to) => ({ to, confidence: 'maybe' as const })));
    return out;
  }

  // -------------------------------------------------------------- to and from Swift

  /** The class a message goes to, as Swift would name it: null when that can't be told. */
  private receiver(e: CExpr, at: Place, pos: number): { name: string; meta: boolean } | null {
    const v = this.value(e, at, pos);
    const name = v && (v.key ?? v.type.path.at(-1)!);
    if (name) return name.startsWith('@') ? null : { name, meta: v.meta };
    if (e.k === 'name') return /^[A-Z]/.test(e.path[0]!) && !this.local(at.scope, e.path[0]!, pos) ? { name: e.path[0]!, meta: true } : null;
    if (e.k !== 'message' || !/^(?:alloc|new|init|self|class)/.test(e.selector)) return null;
    const on = this.receiver(e.to, at, pos);
    return on && { name: on.name, meta: e.selector === 'class' || (e.selector === 'self' && on.meta) };
  }

  /** What runs in Swift when a method is called on a subclass written there, or on a follower of its protocol. */
  private followersInSwift(f: CFunction): string[] {
    return (f.owner && this.sources.swift?.()?.overriding(selectorOf(f), f.owner.replace(/^@/, ''), f.onClass)) || [];
  }

  /** What a message could reach in Swift: a class written there, or a subclass or delegate of what is written here. */
  private inSwift(e: CExpr & { k: 'message' }, sure: readonly Fn[], at: Place, pos: number): string[] {
    const swift = this.sources.swift?.();
    if (!swift) return [];
    if (sure.length) return sure.flatMap(({ f }) => this.followersInSwift(f));
    const on = this.receiver(e.to, at, pos);
    if (on?.meta && /^(?:alloc|new)$/.test(e.selector)) return swift.classNamed(on.name);
    if (!on && e.to.k === 'super') return [];
    return swift.answering(e.selector, on);
  }

  private firstWords: Map<string, string[]> | null = null;
  /** Methods in headers whose selector starts with these words. */
  private starting(name: string): Fn[] {
    const first = (s: string) => /^[^A-Z]*[A-Z]?/.exec(s)![0].replace(/(?<=.)[A-Z]$/, '');
    if (!this.firstWords) {
      this.firstWords = new Map();
      for (const f of this.files()) {
        if (!isHeader(f)) continue;
        for (const w of new Set([...(this.read(f) ?? '').matchAll(/^[ \t]*[-+][ \t]*\([^;{]*?\)[ \t]*([A-Za-z_]\w*)/gm)].map((m) => first(m[1]!)))) add(this.firstWords, w, f);
      }
    }
    return (this.firstWords.get(first(name)) ?? []).flatMap((file) => (this.load(file)?.functions ?? []).flatMap((f) => (f.owner && startsWithWords(f.name.replace(/:.*$/, ''), name) ? [{ file, f }] : [])));
  }
  private ids(list: readonly Fn[]): string[] {
    return [...new Set(list.flatMap((e) => { const bodies = this.bodies(e); return (bodies.length ? bodies : [e]).map((b) => `${b.file}#${b.f.symbol.name}`); }))];
  }

  /**
   * Methods a Swift call could reach. `on`: the classes and protocols its receiver is one of, null when that can't be
   * told. `meta`: whether it is made on the class itself, null when it could be either.
   */
  methodsFor(name: string, args: Args, on: readonly string[] | null, meta: boolean | null): string[] {
    const fit = this.starting(name).filter((x) => (meta === null || x.f.onClass === meta) && isSelector(selectorOf(x.f), name, args));
    if (!fit.length || !on) return this.ids(fit);
    for (const n of on) for (const f of this.declaring(n)) this.load(f);
    const own = new Set(on.flatMap((n) => [n, `@${n}`]).filter((k) => this.classes.has(k)).flatMap((k) => this.chain(k, '')));
    const mine = fit.filter((x) => own.has(x.f.owner!));
    // On an SDK's class, or one that inherits from it: a category here could be on any of those.
    return this.ids(mine.length ? mine : fit.filter((x) => this.isOutside(x.f.owner!, x.file)));
  }

  /** What making one of these classes in Swift, `Till(float: 3)`, could reach: the class, and what makes it. */
  makersFor(on: readonly string[], args: Args): string[] {
    const name = on.find((n) => { for (const f of this.declaring(n)) this.load(f); return this.classes.get(n)?.some((c) => c.c.symbol && c.c.kind === 'class' && this.loaded.get(c.file)?.objc); });
    if (!name) return [];
    const chain = new Set(this.chain(name, ''));
    const makers = [...new Set([...chain].flatMap((k) => this.declaring(k)))].filter(isHeader).flatMap((file) => (this.load(file)?.functions ?? []).flatMap((f) => {
      if (!f.owner || !chain.has(f.owner)) return [];
      const as = asInit(f.name, f.owner, f.onClass);
      return isSelector({ ...selectorOf(f), name: as }, 'init', args) ? [{ file, f }] : [];
    }));
    const all = (this.classes.get(name) ?? []).filter((c) => c.c.symbol && c.c.kind === 'class');
    const cls = all.find((c) => !isHeader(c.file)) ?? all[0]!;
    return [`${cls.file}#${cls.c.symbol!.name}`, ...this.ids(makers)];
  }

  /** The method that runs when Swift reads a property (`Till.shared`) of one of these classes, when it is written out. */
  gettersFor(name: string, on: readonly string[], meta: boolean | null): string[] {
    for (const n of on) for (const f of this.declaring(n)) this.load(f);
    for (const f of this.mentioning(name)) this.load(f);
    const chain = new Set(on.filter((n) => this.classes.get(n)).flatMap((n) => this.chain(n, '')));
    const read = [...chain].flatMap((k) => this.classes.get(k) ?? []).find((c) => c.c.accessors.has(name))?.c.accessors.get(name)?.read;
    return read ? this.ids([...chain].flatMap((k) => this.functions.get(`${k}::${read}`) ?? []).filter((x) => x.f.hasBody && (meta === null || x.f.onClass === meta))) : [];
  }

  /** C functions a Swift call could reach: those a header declares, unless it is Metal's. */
  functionsFor(name: string, args: number): string[] {
    return this.ids(this.everywhere(name).filter((x) => !x.f.owner && x.f.key === name && isHeader(x.file) && this.takes(x.f, args) && !isShaderFile(x.file, this.sources.read?.(x.file) ?? '')));
  }

  /** Fills in what a file includes and calls, and which body each of its declarations stands for. */
  link(file: string, own: CFile, facts: FileFacts) {
    const imports = new Set<string>();
    for (const i of own.includes) {
      const to = this.including(file, i.path, i.angled)[0];
      if (to !== file) imports.add(to ?? `vendor:${i.path.split('/')[0]!.replace(/\.h$/, '')}`);
    }
    for (const m of own.modules) imports.add(`vendor:${m}`);
    facts.imports = [...imports].map((to) => ({ to, typeOnly: false }));

    const calls = new Map<string, FileFacts['calls'][number]>();
    const maybe = new Map<string, { from: string; to: string }>();
    for (const site of own.sites) {
      const from = site.from ? `${file}#${site.from.name}` : file;
      for (const { to, confidence } of this.targets(site, file)) {
        if (to === from) continue;
        const key = `${from}\u0000${to}`;
        if (confidence === 'maybe') { maybe.set(key, { from, to }); continue; }
        const prev = calls.get(key);
        if (prev) prev.count++;
        else calls.set(key, { from, to, confidence, count: 1 });
      }
    }
    facts.calls = [...calls.values()];
    const unsure = [...maybe].flatMap(([key, m]) => (calls.has(key) ? [] : [m]));
    if (unsure.length) facts.maybe = unsure;

    const symbols = new Map(facts.symbols.map((s) => [s.name, s]));
    for (const f of own.functions) {
      if (f.hasBody || f.pure) continue;
      const [body, ...rest] = this.bodies({ file, f });
      if (body && !rest.length && body.file !== file) symbols.get(f.symbol.name)!.body = `${body.file}#${body.f.symbol.name}`;
    }
    // An Objective-C class is declared in one file and written in another.
    for (const c of own.classes) {
      if (!own.objc || !c.symbol || c.kind !== 'class') continue;
      for (const f of this.declaring(c.key)) this.load(f);
      const written = (this.classes.get(c.key) ?? []).filter((x) => x.file !== file && x.c.symbol && !isHeader(x.file));
      if (isHeader(file) && written.length === 1) symbols.get(c.symbol.name)!.body = `${written[0]!.file}#${written[0]!.c.symbol!.name}`;
    }
  }
}
