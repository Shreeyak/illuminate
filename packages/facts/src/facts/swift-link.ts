// Links the calls in a Swift file to the declarations they reach. Swift files don't import each other: every file of a
// module sees the rest of it, and `import X` brings in what another module makes public. So names are looked up by
// module (a Swift package's target, an XcodeGen target, or an app's folder), and a method by the type it is called on,
// worked out from what the code spells out (an annotation, `let oven = Oven()`, a function's return type). When the
// type can't be told, or more than one declaration fits the call's argument labels, there is no link: a wrong arrow is
// worse than a missing one. What such a call could reach is kept apart (`maybe`), for the checker.
import type { CallConfidence, FileFacts } from '../contracts/facts';
import { parse as parseYaml } from 'yaml';
import { matchesAny } from '../glob';
import { dirname, normalizePath } from '../imports';
import { givesItem, readManifest, readSwift, type Args, type Expr, type Local, type Member, type Param, type Scope, type Site, type SwiftFile, type TypeDecl, type TypeRef } from './swift';
import type { CProject } from './c-family-link';
import { isSelector, swiftNames, type Selector } from './swift-objc';

type Parser = import('@vscode/tree-sitter-wasm').Parser;
export type SwiftSources = {
  files?: () => readonly string[];
  read?: (path: string) => string | null;
  /** Read many files at once, when that is cheaper than one by one (from a commit). */
  preload?: (paths: readonly string[]) => void;
  /** The repo's C and Objective-C, when it has any. */
  c?: () => CProject | null;
};

type Module = { id: string; name: string; files: string[]; test: boolean };
type Entry = { file: string; m: Member };
type TypeEntry = { file: string; decl: TypeDecl };
/** A module's declarations. `extended` waits until asked: naming an extension's type can need other modules. */
type Loaded = {
  files: Map<string, SwiftFile>;
  types: Map<string, TypeEntry[]>;
  globals: Map<string, Entry[]>;
  /** What types declare, by name alone: for a call whose type can't be told. */
  named: Map<string, Entry[]>;
  members: Map<string, Map<string, Entry[]>> | null;
  supers: Map<string, { ref: TypeRef; file: string; scope: Scope }[]> | null;
};
/** Where a name is used: what it can see depends on the file, and on the types and generics around it. */
type Place = { file: string; scope: Scope };
/** What an expression is: a value of a type, or the type itself (`meta`). `element` is what a collection holds. */
type Value = { id: string; meta: boolean; element?: Value | null };
type Found = { entry: Entry; on: string | null };

const MAX_DEPTH = 10;
const TEST_DIR = /(^|\/)(?:\w*Tests?|\w*Mocks?|Fixtures?)\/|(?:Tests?|Mocks?)\.swift$/;
const add = <K, V>(map: Map<K, V[]>, key: K, value: V) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };
const under = (dir: string, path: string) => dir === '' || path === dir || path.startsWith(`${dir}/`);
const join = (dir: string, rel: string) => normalizePath(dir ? `${dir}/${rel}` : rel) ?? rel;

/** Whether a call's labels can be this function's: in order, leaving out only parameters that have a default. */
export function fits(params: readonly Param[], args: Args): boolean {
  let i = 0;
  for (const label of args.labels) {
    if (i > 0 && label === null && params[i - 1]!.variadic) continue; // one more item of `rest: Int...`
    while (i < params.length && params[i]!.label !== label) if (!params[i++]!.optional) return false;
    if (i++ >= params.length) return false;
  }
  for (const [n, label] of args.trailing.entries()) {
    if (n === 0) {
      // The first closure takes no label: it is the next parameter that must be given, else the last one.
      while (i < params.length - 1 && params[i]!.optional) i++;
    } else while (i < params.length && params[i]!.label !== label) if (!params[i++]!.optional) return false;
    if (i++ >= params.length) return false;
  }
  return params.slice(i).every((p) => p.optional);
}

/** Which files make up which module, from package manifests, XcodeGen specs and Xcode projects, else by folder. */
function modulesOf(files: readonly string[], read: (p: string) => string | null, parser: Parser): Module[] {
  const swift = files.filter((f) => f.endsWith('.swift'));
  const manifests = swift.filter((f) => /(^|\/)Package\.swift$/.test(f));
  const manifestSet = new Set(manifests);
  const modules = new Map<string, Module>();
  const put = (id: string, name: string, test: boolean, file: string) => {
    let m = modules.get(id);
    if (!m) modules.set(id, (m = { id, name: name.replace(/[^\w]/g, '_'), files: [], test }));
    m.files.push(file);
  };

  const targets: { id: string; name: string; dir: string; exclude: string[]; test: boolean }[] = [];
  for (const manifest of manifests) {
    const root = dirname(manifest);
    const declared = readManifest(read(manifest) ?? '', parser);
    for (const t of declared) {
      const usual = (t.test ? ['Tests', 'Sources'] : ['Sources', 'Source', 'src', 'srcs', 'Plugins', 'Tests']).map((d) => join(root, `${d}/${t.name}`));
      const dir = t.path !== null ? join(root, t.path === '.' ? '' : t.path) : usual.find((d) => swift.some((f) => under(d, f)));
      if (dir !== undefined) targets.push({ id: `${root}:${t.name}`, name: t.name, dir, exclude: t.exclude.map((e) => join(dir, e)), test: t.test });
    }
    // A target whose name isn't written out in the manifest still has its folder.
    for (const f of swift) {
      const m = /^(Sources|Tests)\/([^/]+)\/./.exec(root ? (under(root, f) ? f.slice(root.length + 1) : '') : f);
      const dir = m && join(root, `${m[1]}/${m[2]}`);
      if (dir && !targets.some((t) => t.dir === dir)) targets.push({ id: `${root}:${m[2]}`, name: m[2]!, dir, exclude: [], test: m[1] === 'Tests' });
    }
  }
  // XcodeGen: each target lists its folders, and two targets can share one.
  const specs: { id: string; name: string; test: boolean; dirs: { dir: string; excludes: string[] }[] }[] = [];
  for (const spec of files.filter((f) => /(^|\/)project\.ya?ml$/.test(f))) {
    let listedTargets: Record<string, { type?: string; sources?: unknown } | null> = {};
    try { listedTargets = (parseYaml(read(spec) ?? '') as { targets?: typeof listedTargets } | null)?.targets ?? {}; } catch { continue; }
    for (const [name, t] of Object.entries(listedTargets)) {
      const sources = [t?.sources ?? name].flat() as (string | { path?: string; excludes?: string[] })[];
      const dirs = sources.flatMap((s) => {
        const { path, excludes } = typeof s === 'string' ? { path: s, excludes: [] } : s ?? {};
        return path ? [{ dir: join(dirname(spec), path), excludes: (Array.isArray(excludes) ? excludes : []).map(String) }] : [];
      });
      specs.push({ id: `${spec}:${name}`, name, test: /test/i.test(String(t?.type ?? '')), dirs });
    }
  }
  // Xcode: a folder named for a target is that target's; the project's other folders are its app's.
  const projects = files.filter((f) => /\.xcodeproj\/project\.pbxproj$/.test(f)).map((f) => ({
    root: dirname(dirname(f)),
    targets: new Set([...(read(f) ?? '').matchAll(/isa = PBXNativeTarget;[\s\S]*?\n\s*name = "?([^";\n]+)"?;/g)].map((m) => m[1]!)),
  })).sort((a, b) => b.root.length - a.root.length);

  for (const f of swift) {
    if (manifestSet.has(f)) continue;
    const own = targets.filter((t) => under(t.dir, f) && !t.exclude.some((e) => under(e, f))).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (own) { put(own.id, own.name, own.test, f); continue; }
    if (targets.some((t) => under(t.dir, f))) continue; // left out by its target, so no module has it
    const listed = specs.filter((s) => s.dirs.some((d) => under(d.dir, f) && !matchesAny(d.excludes, d.dir ? f.slice(d.dir.length + 1) : f)));
    if (listed.length) { for (const s of listed) put(s.id, s.name, s.test, f); continue; }
    const project = projects.find((p) => under(p.root, f));
    const root = project?.root ?? '';
    const folder = (root ? f.slice(root.length + 1) : f).split('/').slice(0, -1).find((d) => project?.targets.has(d) || /Tests$/.test(d));
    put(`${root}/${folder ?? ''}`, folder ?? 'App', /Tests$/.test(folder ?? ''), f);
  }
  return [...modules.values()];
}

export class SwiftProject {
  private modules: Module[] | null = null;
  private readonly byFile = new Map<string, Module[]>();
  private readonly loaded = new Map<string, Loaded>();
  private readonly conforming = new Map<string, string[]>();
  private readonly texts = new Map<string, string | null>();

  constructor(private readonly sources: SwiftSources, private readonly parser: Parser) {}

  private read(path: string) {
    if (!this.texts.has(path)) this.texts.set(path, this.sources.read?.(path) ?? null);
    return this.texts.get(path)!;
  }
  private all(): Module[] {
    if (!this.modules) {
      const files = this.sources.files?.() ?? [];
      this.sources.preload?.(files.filter((f) => /(^|\/)(?:Package\.swift|project\.ya?ml|project\.pbxproj)$/.test(f)));
      this.modules = modulesOf(files, (p) => this.read(p), this.parser);
      for (const m of this.modules) for (const f of m.files) add(this.byFile, f, m);
    }
    return this.modules;
  }
  /** A file's modules: one, except when two app targets share it. A file no module lists is one by itself. */
  private of(file: string): Module[] {
    this.all();
    let own = this.byFile.get(file);
    if (!own) this.byFile.set(file, (own = [{ id: file, name: '', files: [file], test: false }]));
    return own;
  }

  private load(module: Module): Loaded {
    const hit = this.loaded.get(module.id);
    if (hit) return hit;
    const out: Loaded = { files: new Map(), types: new Map(), globals: new Map(), named: new Map(), members: null, supers: null };
    this.loaded.set(module.id, out);
    this.sources.preload?.(module.files);
    for (const file of module.files) {
      const text = this.read(file);
      if (text === null) continue;
      const f = readSwift(text, this.parser);
      out.files.set(file, f);
      for (const decl of f.types) if (decl.kind !== 'extension') add(out.types, decl.path, { file, decl });
      for (const m of f.members) add(m.owner === null ? out.globals : out.named, m.name, { file, m });
    }
    return out;
  }

  /** What `file` imports from this repo, with what those modules pass on. */
  private readonly importCache = new Map<string, { module: Module; testable: boolean }[]>();
  private imports(file: string): { module: Module; testable: boolean }[] {
    const hit = this.importCache.get(file);
    if (hit) return hit;
    const out: { module: Module; testable: boolean }[] = [];
    this.importCache.set(file, out);
    const own = this.of(file);
    const follow = (from: SwiftFile | undefined, onlyExported: boolean) => {
      for (const i of from?.imports ?? []) {
        if (onlyExported && !i.exported) continue;
        for (const module of this.all().filter((m) => m.name === i.module && !own.includes(m) && !out.some((o) => o.module === m))) {
          out.push({ module, testable: i.testable });
          for (const f of this.load(module).files.values()) follow(f, true);
        }
      }
    };
    follow(this.load(own[0]!).files.get(file), false);
    return out;
  }

  // -------------------------------------------------------------- types

  /** One type of a path: null when there is none, or when more than one file declares it and `file` isn't one of them. */
  private pick(list: TypeEntry[] | undefined, file: string, needPublic: boolean): TypeEntry | null {
    const seen = (list ?? []).filter((t) => (t.decl.access !== 'private' || t.file === file) && (!needPublic || t.decl.access === 'public'));
    const own = seen.find((t) => t.file === file); // a view with a file per platform: each file means its own
    return own ?? (seen.length && seen.every((t) => t.file === seen[0]!.file) ? seen[0]! : null); // two in one file are the sides of an `#if`
  }

  /** The type a name means in that place, as `<module>|<path>`; `|<path>` for one that isn't this repo's. */
  private resolve(ref: TypeRef, at: Place, depth = 0): string | null {
    if (depth > MAX_DEPTH) return null;
    const [head, ...rest] = ref.path;
    if (!head) return null;
    if (head === 'Self') { const o = this.ownerId(at); return o && !rest.length ? o : null; }
    for (let s: Scope | null = at.scope; s; s = s.parent) {
      if (!s.generics?.has(head)) continue;
      const bound = s.generics.get(head);
      return bound && !rest.length ? this.resolve(bound, { file: at.file, scope: s.parent ?? s }, depth + 1) : null;
    }
    const full = ref.path.join('.');
    const done = (module: Module, t: TypeEntry | null): string | null => {
      if (!t) return null;
      return t.decl.kind === 'alias' ? (t.decl.alias ? this.resolve(t.decl.alias, { file: t.file, scope: t.decl.scope }, depth + 1) : null) : `${module.id}|${t.decl.path}`;
    };
    const own = this.of(at.file);
    const owner = at.scope.owner?.split('.') ?? [];
    for (let n = owner.length; n >= 0; n--) {
      const path = [...owner.slice(0, n), full].join('.');
      for (const module of own) {
        const list = this.load(module).types.get(path);
        if (list) return done(module, this.pick(list, at.file, false));
      }
    }
    const hits: { module: Module; t: TypeEntry | null }[] = [];
    for (const { module, testable } of this.imports(at.file)) {
      const types = this.load(module).types;
      const list = types.get(full) ?? (rest.length && module.name === head ? types.get(rest.join('.')) : undefined);
      if (list?.some((t) => testable || t.decl.access === 'public')) hits.push({ module, t: this.pick(list, at.file, !testable) });
    }
    if (hits.length) return hits.length === 1 ? done(hits[0]!.module, hits[0]!.t) : null;
    return `|${full}`;
  }
  private ownerId(at: Place): string | null {
    const owner = at.scope.owner;
    if (!owner) return null;
    let s: Scope | null = at.scope;
    while (s?.parent && s.parent.owner === owner) s = s.parent;
    return this.resolve({ path: owner.split('.') }, { file: at.file, scope: s?.parent ?? { ...at.scope, owner: null, generics: null, parent: null } });
  }

  private typeAt(id: string, file?: string): { module: Module; entry: TypeEntry } | null {
    const cut = id.indexOf('|');
    const module = this.moduleById(id.slice(0, cut));
    const list = module && this.load(module).types.get(id.slice(cut + 1));
    const entry = list?.find((t) => t.file === file) ?? list?.[0];
    return module && entry ? { module, entry } : null;
  }
  private readonly ids = new Map<string, Module>();
  private moduleById(id: string): Module | null {
    if (!id) return null;
    if (!this.ids.size) for (const m of this.all()) this.ids.set(m.id, m);
    return this.ids.get(id) ?? this.byFile.get(id)?.[0] ?? null;
  }

  /** A module's members by the type they belong to, whichever module that type is from. */
  private membersIn(module: Module): NonNullable<Loaded['members']> {
    const l = this.load(module);
    if (l.members) return l.members;
    const members: NonNullable<Loaded['members']> = (l.members = new Map());
    const supers: NonNullable<Loaded['supers']> = (l.supers = new Map());
    for (const [file, f] of l.files) {
      const ids = new Map<string, string | null>();
      const idOf = (path: string, scope: Scope) => {
        const kind = l.types.get(path)?.[0]?.decl.kind;
        if (!ids.has(path)) ids.set(path, kind === 'type' || kind === 'protocol' ? `${module.id}|${path}` : this.resolve({ path: path.split('.') }, { file, scope }));
        return ids.get(path)!;
      };
      for (const t of f.types) {
        if (t.kind === 'alias') continue;
        const id = idOf(t.path, t.scope);
        if (id) for (const ref of t.supers) add(supers, id, { ref, file, scope: t.scope });
      }
      for (const m of f.members) {
        if (m.owner === null) continue;
        let top: Scope = m.scope;
        while (top.parent) top = top.parent;
        const id = idOf(m.owner, top);
        if (!id) continue;
        let named = members.get(id);
        if (!named) members.set(id, (named = new Map()));
        add(named, m.name, { file, m });
      }
    }
    return members;
  }

  /** The modules whose declarations `file` can use on a type: its own, what it imports, and the type's own. */
  private visible(file: string, id: string): Module[] {
    const home = this.moduleById(id.slice(0, id.indexOf('|')));
    return [...new Set([...this.of(file), ...this.imports(file).map((i) => i.module), ...(home ? [home] : [])])];
  }
  private superIds(id: string, file: string): string[] {
    return this.visible(file, id).flatMap((m) => { this.membersIn(m); return this.load(m).supers!.get(id) ?? []; })
      .flatMap((s) => { const r = this.resolve(s.ref, { file: s.file, scope: s.scope }); return r && r !== id ? [r] : []; });
  }

  /** Members of a type by name, from the type itself, else from what it inherits: the nearest that `want` accepts. */
  private members(id: string, name: string, file: string, want: (m: Member) => boolean): Entry[] {
    const seen = new Set([id]);
    for (let level = [id]; level.length && seen.size < 60; ) {
      const found = level.flatMap((t) => this.visible(file, t).flatMap((m) => this.membersIn(m).get(t)?.get(name) ?? []))
        .filter((e, i, list) => list.indexOf(e) === i && (e.m.access !== 'private' || e.file === file) && want(e.m));
      if (found.length) return found;
      level = level.flatMap((t) => this.superIds(t, file)).filter((t) => !seen.has(t) && seen.add(t));
    }
    return [];
  }

  // -------------------------------------------------------------- values

  private local(scope: Scope, name: string, at: number): { local: Local; scope: Scope } | null {
    for (let s: Scope | null = scope; s; s = s.parent) {
      const list = s.locals.get(name);
      for (let i = (list?.length ?? 0) - 1; i >= 0; i--) if (list![i]!.fn || list![i]!.at < at) return { local: list![i]!, scope: s };
    }
    return null;
  }

  private valueOf(ref: TypeRef | null, at: Place, depth: number): Value | null {
    if (!ref || depth > MAX_DEPTH) return null;
    if (ref.element !== undefined) return { id: `|${ref.path.join('.')}`, meta: false, element: this.valueOf(ref.element, at, depth + 1) };
    const id = this.resolve(ref, at, depth);
    return id ? { id, meta: false } : null;
  }

  private memberValue(e: Entry, on: string | null, depth: number): Value | null {
    if (e.m.what === 'case' || e.m.what === 'init') return on ? { id: on, meta: false } : null;
    if (e.m.type?.path.length === 1 && e.m.type.path[0] === 'Self') return on ? { id: on, meta: false } : null;
    if (e.m.type) return this.valueOf(e.m.type, { file: e.file, scope: e.m.scope }, depth + 1);
    return e.m.init ? this.value(e.m.init, { file: e.file, scope: e.m.scope }, e.m.symbol.start, depth + 1) : null;
  }

  /** A property by its bare name: of the types around, then of the module, then of what is imported. */
  private bareProperty(name: string, at: Place): Found | null {
    const want = (m: Member) => m.what === 'prop' || m.what === 'case';
    for (const id of this.owners(at)) {
      const found = this.members(id, name, at.file, want);
      if (found.length) return found.length === 1 ? { entry: found[0]!, on: id } : null;
    }
    const found = this.globals(name, at.file, want);
    return found.length === 1 ? { entry: found[0]!, on: null } : null;
  }
  private owners(at: Place): string[] {
    const parts = at.scope.owner?.split('.') ?? [];
    const out: string[] = [];
    const id = this.ownerId(at);
    if (id) out.push(id);
    for (let n = parts.length - 1; n > 0; n--) {
      const outer = this.resolve({ path: parts.slice(0, n) }, { file: at.file, scope: { parent: null, locals: new Map(), owner: null, generics: null } });
      if (outer) out.push(outer);
    }
    return out;
  }
  private globals(name: string, file: string, want: (m: Member) => boolean): Entry[] {
    const own = [...new Set(this.of(file).flatMap((m) => this.load(m).globals.get(name) ?? []))].filter((e) => (e.m.access !== 'private' || e.file === file) && want(e.m));
    if (own.length) return own;
    return this.imports(file).flatMap(({ module, testable }) =>
      (this.load(module).globals.get(name) ?? []).filter((e) => (e.m.access === 'public' || (testable && e.m.access !== 'private')) && want(e.m)));
  }

  private value(x: Expr, at: Place, pos: number, depth = 0): Value | null {
    if (depth > MAX_DEPTH) return null;
    switch (x.k) {
      case 'self': { const id = this.ownerId(at); return id ? { id, meta: false } : null; }
      case 'super': { const id = this.ownerId(at); const s = id ? this.superIds(id, at.file)[0] : undefined; return s ? { id: s, meta: false } : null; }
      case 'typed': return this.valueOf(x.type, at, depth + 1);
      case 'array': return { id: '|Array', meta: false, element: x.of ? this.value(x.of, at, pos, depth + 1) : null };
      case 'element': return this.value(x.of, at, pos, depth + 1)?.element ?? null;
      case 'id': {
        const l = this.local(at.scope, x.name, pos);
        if (l) {
          if (l.local.fn) return null;
          const place = { file: at.file, scope: l.scope };
          return l.local.type ? this.valueOf(l.local.type, place, depth + 1) : l.local.init ? this.value(l.local.init, place, l.local.at, depth + 1) : null;
        }
        const p = this.bareProperty(x.name, at);
        if (p) return this.memberValue(p.entry, p.on, depth);
        if (this.hides(x.name, at)) return null;
        const id = this.resolve({ path: [x.name] }, at, depth);
        return id && (!id.startsWith('|') || /^[A-Z]/.test(x.name)) ? { id, meta: true } : null;
      }
      case 'member': {
        if (!x.of) return null;
        const on = this.value(x.of, at, pos, depth + 1);
        if (!on) return null;
        if (x.name === 'self') return on;
        if (on.element && givesItem(x.name)) return on.element;
        if (on.meta) {
          const nested = this.nested(on.id, x.name, at.file);
          if (nested) return { id: nested, meta: true };
        }
        const found = this.members(on.id, x.name, at.file, (m) => (m.what === 'prop' || m.what === 'case') && (x.of!.k === 'self' || m.isStatic === on.meta));
        return found.length === 1 ? this.memberValue(found[0]!, on.id, depth) : null;
      }
      case 'call': {
        if (x.fn.k === 'member' && x.fn.of && givesItem(x.fn.name)) {
          const on = this.value(x.fn.of, at, pos, depth + 1);
          if (on?.element) return on.element;
        }
        const target = this.callee(x.fn, x.args, at, pos, depth + 1);
        if (!target) return null;
        if (target.constructs) return { id: target.constructs, meta: false };
        return target.found ? this.memberValue(target.found.entry, target.found.on, depth) : null;
      }
      default: return null;
    }
  }
  /** More than one property answers to this name here, so it can't be told what it is. */
  private hides(name: string, at: Place) {
    return this.owners(at).some((id) => this.members(id, name, at.file, (m) => m.what === 'prop').length > 1);
  }
  private nested(id: string, name: string, file: string): string | null {
    const cut = id.indexOf('|');
    const module = this.moduleById(id.slice(0, cut));
    const path = `${id.slice(cut + 1)}.${name}`;
    const t = module && this.pick(this.load(module).types.get(path), file, false);
    return t && t.decl.kind !== 'alias' ? `${module.id}|${path}` : null;
  }

  // -------------------------------------------------------------- calls

  private fitting(list: Entry[], args: Args): Entry[] {
    // `loaves.first { … }` isn't this repo's `first(matching: Loaf)`: something has to take the closure.
    const takesClosure = (e: Entry) => e.m.params!.some((p) => !p.type || (this.resolve(p.type, { file: e.file, scope: e.m.scope }) ?? '|').startsWith('|'));
    return list.filter((e) => e.m.params && fits(e.m.params, args) && (!args.trailing.length || takesClosure(e)));
  }
  private one(list: Entry[], args: Args, on: string | null): Entry | null {
    let fit = this.fitting(list, args);
    if (fit.length > 1) {
      // A protocol's requirement and its default: called on the protocol it is the first, on a type that has none of its own the second.
      const onProtocol = !!on && this.typeAt(on)?.entry.decl.kind === 'protocol';
      const side = fit.filter((e) => e.m.hasBody !== onProtocol);
      if (side.length) fit = side;
    }
    return fit.length === 1 ? fit[0]! : null;
  }

  private construct(id: string, args: Args, file: string): { found: Found | null; constructs: string } {
    const init = this.one(this.members(id, 'init', file, (m) => m.what === 'init'), args, id);
    return { found: init && { entry: init, on: id }, constructs: id };
  }

  /** What a call calls: a function, or a type it makes one of (with the initialiser, when it is written out). */
  private callee(fn: Expr, args: Args, at: Place, pos: number, depth: number): { found: Found | null; constructs?: string } | null {
    if (depth > MAX_DEPTH) return null;
    if (fn.k === 'typed') { const id = this.resolve(fn.type, at); return id ? this.construct(id, args, at.file) : null; }
    if (fn.k === 'id') {
      if (this.local(at.scope, fn.name, pos)) return null; // a closure in a variable; local functions are linked by `link`
      for (const id of this.owners(at)) {
        const all = this.members(id, fn.name, at.file, (m) => m.what !== 'init');
        if (!all.length) continue;
        const hit = this.one(all, args, id);
        if (hit) return { found: { entry: hit, on: id } };
        if (all.some((e) => e.m.what !== 'func') || all.filter((e) => e.m.params && fits(e.m.params, args)).length > 1) return null;
      }
      const type = this.resolve({ path: [fn.name] }, at);
      if (type && !type.startsWith('|')) return this.construct(type, args, at.file);
      const hit = this.one(this.globals(fn.name, at.file, (m) => m.what === 'func'), args, null);
      if (hit) return { found: { entry: hit, on: null } };
      return type && /^[A-Z]/.test(fn.name) ? this.construct(type, args, at.file) : null;
    }
    if (fn.k !== 'member' || !fn.of) return null;
    const on = this.value(fn.of, at, pos, depth + 1);
    if (!on) return null;
    if (fn.name === 'init') {
      const made = this.construct(on.id, args, at.file);
      return fn.of.k === 'self' || fn.of.k === 'super' ? { found: made.found } : made;
    }
    if (on.meta) {
      const nested = this.nested(on.id, fn.name, at.file);
      if (nested) return this.construct(nested, args, at.file);
    }
    const either = fn.of.k === 'self' || fn.of.k === 'super'; // `self` in a static function is the type
    const hit = this.one(this.members(on.id, fn.name, at.file, (m) => m.what === 'func' && (either || m.isStatic === on.meta)), args, on.id);
    return hit ? { found: { entry: hit, on: on.id } } : null;
  }

  /** The types outside tests that say they conform to a protocol. */
  private conformers(id: string): string[] {
    const hit = this.conforming.get(id);
    if (hit) return hit;
    const name = id.slice(id.indexOf('|') + 1).split('.').pop()!;
    const word = new RegExp(`\\b${name}\\b`);
    const out = new Set<string>();
    this.sources.preload?.(this.all().flatMap((m) => m.files));
    for (const module of this.all()) {
      if (module.test || !module.files.some((f) => word.test(this.read(f) ?? ''))) continue;
      this.membersIn(module);
      for (const [type, supers] of this.load(module).supers!) {
        if (supers.some((s) => !TEST_DIR.test(s.file) && s.ref.path.at(-1) === name && this.resolve(s.ref, { file: s.file, scope: s.scope }) === id)) out.add(type);
      }
    }
    const list = [...out];
    this.conforming.set(id, list);
    return list;
  }

  /** Members of whatever type, by name, that `file` can use. */
  private named(name: string, file: string, want: (m: Member) => boolean): Entry[] {
    const own = this.of(file).flatMap((m) => this.load(m).named.get(name) ?? []).filter((e) => e.m.access !== 'private' || e.file === file);
    const imported = this.imports(file).flatMap(({ module, testable }) =>
      (this.load(module).named.get(name) ?? []).filter((e) => e.m.access === 'public' || (testable && e.m.access !== 'private')));
    return [...new Set([...own, ...imported])].filter((e) => want(e.m));
  }

  /** Whether a member is in an extension of a type this repo doesn't have. */
  private ofSdk(e: Entry): boolean {
    let top: Scope = e.m.scope;
    while (top.parent) top = top.parent;
    return !!e.m.owner && !!this.resolve({ path: e.m.owner.split('.') }, { file: e.file, scope: top })?.startsWith('|');
  }

  /**
   * What a call that has no link could reach: what has its name and takes its arguments, on the type it is made on when
   * that is known. Nothing when it goes elsewhere: a closure in a variable, a type of another package.
   */
  private maybes(fn: Expr, args: Args, at: Place, pos: number): Entry[] {
    const isFunc = (m: Member) => m.what === 'func';
    if (fn.k === 'id') {
      if (this.local(at.scope, fn.name, pos)) return [];
      for (const id of this.owners(at)) {
        const all = this.members(id, fn.name, at.file, (m) => m.what !== 'init');
        if (!all.every((e) => isFunc(e.m))) return [];
        const fit = this.fitting(all, args);
        if (fit.length) return fit;
      }
      return this.fitting(this.globals(fn.name, at.file, isFunc), args);
    }
    if (fn.k !== 'member') return [];
    const on = fn.of && this.value(fn.of, at, pos);
    if (on) {
      if (fn.name === 'init') return this.fitting(this.members(on.id, 'init', at.file, (m) => m.what === 'init'), args);
      const either = fn.of!.k === 'self' || fn.of!.k === 'super';
      const want = (m: Member) => isFunc(m) && (either || m.isStatic === on.meta);
      const own = this.members(on.id, fn.name, at.file, want);
      if (own.length || !on.id.startsWith('|')) return this.fitting(own, args);
      // `Text("Rye").boxed()`: what an SDK type conforms to isn't in this repo, so any SDK type extended here could be it.
      return this.fitting(this.named(fn.name, at.file, want).filter((e) => this.ofSdk(e)), args);
    }
    // `.make()` is a static function of whatever type is expected there. An `init` here could be any type's.
    return this.fitting(this.named(fn.name, at.file, (m) => isFunc(m) && (!!fn.of || m.isStatic)), args);
  }

  /** `<file>#<symbol>` for everything a call or property read reaches, or (`maybe`) a call could reach when that can't be told. */
  private targets(site: Site, file: string): { to: string; confidence: CallConfidence | 'maybe' }[] {
    const at: Place = { file, scope: site.scope };
    const idOf = (e: Entry) => `${e.file}#${e.m.symbol.name}`;
    const maybe = (list: Entry[]) => list.map((e) => ({ to: idOf(e), confidence: 'maybe' as const }));
    if (site.read) {
      let found: Found | null = null;
      if (site.expr.k === 'id') found = this.bareProperty(site.expr.name, at);
      else if (site.expr.k === 'member' && site.expr.of) {
        const on = this.value(site.expr.of, at, site.at);
        const self = site.expr.of.k === 'self';
        const list = on ? this.members(on.id, site.expr.name, file, (m) => m.what === 'prop' && (self || m.isStatic === on.meta)) : [];
        if (list.length === 1) found = { entry: list[0]!, on: on!.id };
        const types = on && !list.length && this.sources.c?.() ? this.outside(on.id, file) : [];
        if (types.length) return this.sources.c!()!.gettersFor(site.expr.name, types, self ? null : on!.meta).map((to) => ({ to, confidence: 'maybe' as const }));
      }
      return found?.entry.m.computed ? [{ to: idOf(found.entry), confidence: 'syntactic' }] : [];
    }
    if (site.expr.k !== 'call') return [];
    const { fn, args } = site.expr;
    if (fn.k === 'id') {
      const l = this.local(site.scope, fn.name, site.at);
      if (l) return l.local.fn ? [{ to: `${file}#${l.local.fn.name}`, confidence: 'syntactic' }] : [];
    }
    const hit = this.callee(fn, args, at, site.at, 0);
    const out: { to: string; confidence: CallConfidence | 'maybe' }[] = [];
    const type = hit?.constructs ? this.typeAt(hit.constructs, file) : null;
    if (type) out.push({ to: `${type.entry.file}#${type.entry.decl.symbol.name}`, confidence: 'syntactic' });
    if (!hit?.found) {
      const inits = hit?.constructs && this.fitting(this.members(hit.constructs, 'init', file, (m) => m.what === 'init'), args);
      out.push(...maybe(inits || this.maybes(fn, args, at, site.at)));
      if (!out.some((o) => o.confidence === 'maybe')) out.push(...this.inC(fn, args, hit?.constructs ?? null, at, site.at).map((to) => ({ to, confidence: 'maybe' as const })));
    } else {
      const { entry } = hit.found;
      out.push({ to: idOf(entry), confidence: 'syntactic' });
      // A protocol's requirement is run by whatever conforms: with one such type in the app, by that one. A test
      // may be running its own stand-in, so its calls stop at the protocol.
      if (!entry.m.hasBody && entry.m.owner && hit.found.on && this.typeAt(hit.found.on)?.entry.decl.kind === 'protocol') {
        const impls = this.conformers(hit.found.on).flatMap((t) => this.one(this.membersFrom(t, entry.m.name), args, t) ?? []);
        if (impls.length === 1 && !TEST_DIR.test(file) && this.conformers(hit.found.on).length === 1) out.push({ to: idOf(impls[0]!), confidence: 'dispatch' });
        else out.push(...maybe(impls));
      }
    }
    return out;
  }
  private membersFrom(id: string, name: string): Entry[] {
    const home = this.typeAt(id);
    return home ? this.members(id, name, home.entry.file, (m) => m.what === 'func' && m.hasBody) : [];
  }

  // -------------------------------------------------------------- to and from C and Objective-C

  /** The types from outside this repo's Swift that a type is, or inherits from. */
  private outside(id: string, file: string): string[] {
    const seen = new Set([id]);
    for (const t of seen) if (!t.startsWith('|') && seen.size < 60) for (const s of this.superIds(t, file)) seen.add(s);
    return [...seen].filter((t) => t.startsWith('|')).map((t) => t.slice(1));
  }

  /** What a call that reaches nothing in Swift could reach in C or Objective-C. */
  private inC(fn: Expr, args: Args, makes: string | null, at: Place, pos: number): string[] {
    const c = this.sources.c?.();
    if (!c) return [];
    const makers = makes ? c.makersFor(this.outside(makes, at.file), args) : [];
    if (makers.length || (makes && !makes.startsWith('|'))) return makers;
    if (fn.k === 'id') { // a C function's name can start like a type's
      if (this.local(at.scope, fn.name, pos)) return [];
      const own = this.owners(at).flatMap((id) => this.outside(id, at.file));
      const inherited = own.length ? c.methodsFor(fn.name, args, own, null) : [];
      if (inherited.length) return inherited;
      return args.labels.every((l) => l === null) ? c.functionsFor(fn.name, args.labels.length + args.trailing.length) : [];
    }
    if (fn.k !== 'member' || !fn.of) return [];
    const on = this.value(fn.of, at, pos);
    if (!on) return c.methodsFor(fn.name, args, null, null);
    const types = this.outside(on.id, at.file);
    if (!types.length) return [];
    if (fn.name === 'init') return c.makersFor(types, args);
    return c.methodsFor(fn.name, args, types, fn.of.k === 'self' || fn.of.k === 'super' ? null : on.meta);
  }

  private declaring: Map<string, Set<Module>> | null = null;
  /**
   * The modules whose text declares a function (`func bake`) or a type (`class Oven`) of that name, or follows a type's
   * name (`: Oven`). Only their text is read for this, so that a module with nothing to find isn't parsed.
   */
  private declares(what: string): ReadonlySet<Module> {
    if (!this.declaring) {
      this.declaring = new Map();
      this.sources.preload?.(this.all().flatMap((m) => m.files));
      for (const module of this.all()) for (const f of module.files) {
        const text = this.read(f) ?? '';
        const keys = new Set<string>();
        for (const m of text.matchAll(/\bfunc\s+`?\w+|\binit\b|\b(?:class|protocol|extension)\s+\w+/g)) keys.add(m[0].replace(/^(?:protocol|extension)\b/, 'class').replace(/\s+`?/, ' '));
        for (const m of text.matchAll(/\b(?:class|protocol|extension)\s+[^{]*?:([^{]*)\{/g)) for (const n of m[1]!.matchAll(/\w+/g)) keys.add(`: ${n[0]}`);
        for (const key of keys) {
          const list = this.declaring.get(key);
          if (list) list.add(module); else this.declaring.set(key, new Set([module]));
        }
      }
    }
    return this.declaring.get(what) ?? new Set();
  }
  private loadDeclaring(what: string) { return [...this.declares(what)].map((m) => this.load(m)); }
  /** A type's name, and those of all it says it is, by name alone. */
  private kin(name: string): Set<string> {
    let out = this.kins.get(name);
    if (out) return out;
    out = new Set([name]);
    for (const n of out) {
      if (out.size > 60) break;
      for (const l of this.loadDeclaring(`class ${n}`)) for (const s of this.supersIn(l).get(n) ?? []) out.add(s);
    }
    this.kins.set(name, out);
    return out;
  }
  private readonly kins = new Map<string, Set<string>>();
  private readonly supersBy = new WeakMap<Loaded, Map<string, string[]>>();
  /** What a module's types say they are, by their last names. */
  private supersIn(l: Loaded): Map<string, string[]> {
    let out = this.supersBy.get(l);
    if (!out) {
      this.supersBy.set(l, (out = new Map()));
      for (const f of l.files.values()) for (const t of f.types) for (const s of t.supers) add(out, t.path.split('.').at(-1)!, s.path.at(-1)!);
    }
    return out;
  }
  private readonly bySelector = new Map<string, Entry[]>();
  private methodsNamed(selector: Selector, meta: boolean | null): Entry[] {
    const key = `${selector.name}\u0000${selector.types.join()}\u0000${meta}`;
    let hit = this.bySelector.get(key);
    if (!hit) {
      const all = swiftNames(selector.name).flatMap((n) => this.loadDeclaring(n === 'init' ? 'init' : `func ${n}`).flatMap((l) => l.named.get(n) ?? []));
      hit = [...new Set(all)].filter(({ m }) => m.hasBody && m.params && (meta === null || m.what === 'init' || m.isStatic === meta)
        && isSelector(selector, m.name, { labels: m.params.map((p) => p.label), trailing: [] }));
      this.bySelector.set(key, hit);
    }
    return hit;
  }
  private readonly ownerName = (e: Entry) => e.m.owner!.split('.').at(-1)!;
  private readonly idsOf = (list: readonly Entry[]) => [...new Set(list.map((e) => `${e.file}#${e.m.symbol.name}`))];

  /** What runs in Swift when a method of an Objective-C class or protocol is called on one of its subclasses or followers. */
  overriding(selector: Selector, owner: string, meta: boolean): string[] {
    if (!this.declares(`: ${owner}`).size) return [];
    return this.idsOf(this.methodsNamed(selector, meta).filter((e) => this.ownerName(e) !== owner && this.kin(this.ownerName(e)).has(owner)));
  }

  /** What an Objective-C message could reach, on that class, or on whatever Objective-C can see when that can't be told. */
  answering(selector: string, on: { name: string; meta: boolean } | null): string[] {
    if (on && !this.declares(`class ${on.name}`).size) return [];
    const fit = this.methodsNamed({ name: selector, types: [] }, on ? on.meta : null).filter((e) => e.m.access !== 'private');
    if (on) { const kin = fit.length ? this.kin(on.name) : null; return this.idsOf(fit.filter((e) => kin!.has(this.ownerName(e)))); }
    const marked = (e: Entry) => /@(?:objc|IBAction)\b/.test((this.read(e.file) ?? '').slice(e.m.symbol.start, e.m.symbol.end).split('{')[0]!);
    return this.idsOf(fit.filter((e) => marked(e) || [...this.kin(this.ownerName(e))].some((n) => /^(?:NS|UI)[A-Z][a-z]/.test(n))));
  }

  classNamed(name: string): string[] {
    return [...new Set(this.loadDeclaring(`class ${name}`).flatMap((l) => (l.types.get(name) ?? []).filter((t) => t.decl.kind === 'type').map((t) => `${t.file}#${t.decl.symbol.name}`)))];
  }

  /** Fills in what a file imports and calls. */
  link(file: string, own: SwiftFile, facts: FileFacts) {
    const mine = new Set(this.of(file));
    const imports = new Set<string>();
    for (const i of own.imports) {
      const modules = this.all().filter((m) => m.name === i.module);
      if (modules.some((m) => mine.has(m))) continue;
      if (modules.length) for (const m of modules) for (const f of m.files) imports.add(f);
      else imports.add(`vendor:${i.module}`);
    }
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
  }
}
