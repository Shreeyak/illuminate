// What one Swift file says, read from its tree-sitter tree: its declarations, and every call and property read with the
// names in scope around it. Nothing here looks at another file, so the result is kept by content (`readSwift`), and
// a file is parsed once however many times it is checked. Linking those calls to declarations across a module is
// swift-link.ts.
import type { SymbolKind } from '../contracts/facts';
import { hashText, squash } from './hash';
import { holdsMetal, usesMetal, type ShaderText } from './metal';

type Tree = import('@vscode/tree-sitter-wasm').Tree;
type Parser = import('@vscode/tree-sitter-wasm').Parser;

/** A type as written: `Kitchen.Shelf` is ['Kitchen', 'Shelf']. `element` is what a collection holds. */
export type TypeRef = { path: string[]; element?: TypeRef | null };

/** Labels of the arguments in parentheses, then of the closures after them (the first has none). */
export type Args = { labels: (string | null)[]; trailing: (string | null)[] };

/** The parts of an expression that say what it is a value of. `other` is anything else. */
export type Expr =
  | { k: 'id'; name: string }
  | { k: 'self' }
  | { k: 'super' }
  | { k: 'member'; of: Expr | null; name: string } // `of` is null for an implicit member (`.shared`)
  | { k: 'call'; fn: Expr; args: Args }
  | { k: 'element'; of: Expr } // `xs[0]`, or the item of `for x in xs`
  | { k: 'typed'; type: TypeRef } // `x as Shelf`, `Shelf<Loaf>(…)`
  | { k: 'array'; of: Expr | null }
  | { k: 'other' };

/** `type` is null for a closure, and for what has no one type to look members up on. */
export type Param = { label: string | null; optional: boolean; variadic: boolean; type: TypeRef | null };

/** A name declared inside a function: what it holds (when that can be told), or the local function it is. */
export type Local = { at: number; type: TypeRef | null; init: Expr | null; fn: SwiftSymbol | null };
export type Scope = {
  parent: Scope | null;
  locals: Map<string, Local[]>;
  /** The type whose body this is, by its full name (`Kitchen.Shelf`). */
  owner: string | null;
  /** Generic parameters, with what each must conform to. */
  generics: Map<string, TypeRef | null> | null;
};

export type SwiftSymbol = {
  /**
   * Qualified within the file. The first of a name has it bare; another overload says its argument labels
   * (`Oven.init(racks:)`), and one that still isn't told apart gets `~2`.
   */
  name: string;
  /** `(racks:)`: how Swift itself tells overloads apart. Null for what isn't a function. */
  labels: string | null;
  kind: SymbolKind;
  exported: boolean;
  parent: SwiftSymbol | null;
  start: number;
  end: number;
  sigHash: string;
  bodyHash: string;
  /** Before duplicates are numbered: the name after the parent's. */
  base: string;
  /** Members are named from their type, functions inside a function from that function. */
  under: SwiftSymbol | string | null;
};

export type Access = 'public' | 'internal' | 'private';

/** A function, initialiser, property or enum case, as other code can refer to it. */
export type Member = {
  name: string;
  what: 'func' | 'init' | 'prop' | 'case';
  symbol: SwiftSymbol;
  owner: string | null;
  isStatic: boolean;
  access: Access;
  /** Null for a property. */
  params: Param[] | null;
  /** The type it returns or holds, or the expression it starts as. */
  type: TypeRef | null;
  init: Expr | null;
  scope: Scope;
  /** Reading it runs code: a computed property. */
  computed: boolean;
  /** Has code of its own (a protocol's requirement has none). */
  hasBody: boolean;
};

export type TypeDecl = {
  /** Full name: `Kitchen.Shelf`. For an extension, the type it extends as written. */
  path: string;
  kind: 'type' | 'protocol' | 'extension' | 'alias';
  symbol: SwiftSymbol;
  supers: TypeRef[];
  access: Access;
  alias: TypeRef | null;
  scope: Scope;
};

/** A call (or a property read), and where it was made. `from` is null for top-level code. */
export type Site = { at: number; from: SwiftSymbol | null; expr: Expr; scope: Scope; read: boolean };

export type SwiftFile = {
  parsed: boolean;
  imports: { module: string; testable: boolean; exported: boolean }[];
  symbols: SwiftSymbol[];
  types: TypeDecl[];
  members: Member[];
  sites: Site[];
  strings: { text: string; from: SwiftSymbol | null }[];
  /** Metal written in a string, and strings that could be the name of a shader. */
  shaders: ShaderText[];
  names: { text: string; from: SwiftSymbol | null }[];
  /** `@main`, or a `main.swift` (the caller knows the file's name). */
  main: SwiftSymbol | null;
  topLevelCode: boolean;
};

// ---------------------------------------------------------------- reading the tree

/** One node, copied out of the wasm tree in a single pass: asking the tree for each field as needed is far slower. */
type N = { t: string; f: string | null; s: number; e: number; c: N[] };

const KEYWORDS = new Set(['struct', 'class', 'enum', 'actor', 'extension', '...', '[', '=', 'case']);

function copyTree(tree: Tree): N {
  const cur = tree.walk();
  const copy = (): N => {
    const n: N = { t: cur.nodeType, f: cur.currentFieldName, s: cur.startIndex, e: cur.endIndex, c: [] };
    if (cur.gotoFirstChild()) {
      do {
        if (cur.nodeIsNamed ? cur.nodeType !== 'comment' && cur.nodeType !== 'multiline_comment' : KEYWORDS.has(cur.nodeType)) n.c.push(copy());
      } while (cur.gotoNextSibling());
      cur.gotoParent();
    }
    // After `let tray = `, the grammar reads `load(rye) { … }` as a call of what `load(rye)` returns. It is one call.
    const [inner, closures] = n.c;
    if (n.t === 'call_expression' && inner?.t === 'call_expression' && closures?.t === 'call_suffix' && !kid(closures, 'value_arguments')) {
      const suffix = kid(inner, 'call_suffix');
      if (suffix && !kid(suffix, 'lambda_literal')) n.c = [...inner.c.filter((c) => c !== suffix), { ...suffix, e: closures.e, c: [...suffix.c, ...closures.c] }];
    }
    return n;
  };
  try {
    return copy();
  } finally {
    cur.delete();
  }
}

const blank = (s: string) => s.replace(/[^\n]/g, ' ');
/**
 * The source with what the grammar can't read blanked or swapped for something as long, so offsets stay. Names and
 * hashes come from the source itself. Unread, each of these can lose the function or type around it.
 */
const readable = (source: string) =>
  source
    .replace(/\bnonisolated\(unsafe\)/g, blank) // on a local
    .replace(/(?<![\w`.#])(?:try[?!]?|await)(?=\s)(?!\s*:)/g, blank) // `while let x = try await next() {`, `for x in try load()`
    .replace(/(?<=[\w)]\(|[(,]\s*\w+:\s*)\(\)(?=\s*[,)])/g, '0 ') // `.success(())`, `resume(returning: ())`
    .replace(/(?<=@[A-Z]\w*)\(\)/g, blank) // `@Option() var name`
    .replace(/(?<=#[A-Z]\w*)<[^<>(){}]*>/g, blank) // `#Predicate<Loaf> { … }`
    .replace(/#_(?=[a-z])/g, blank) // `#_sourceLocation`
    .replace(/@available\([^)]*\)(?=\s*#[A-Z])/g, blank) // before a `#Preview`
    .replace(/(?<=:\s*)(?:sending|isolated)(?=\s+[\w(@])/g, blank) // `to oven: isolated Oven`
    .replace(/(?<=\bfunc\s+`)[^`\n]+(?=`)/g, (name) => name.replace(/\W/g, '_')); // func `bakes a loaf`()

const kid = (n: N, t: string) => n.c.find((c) => c.t === t);
const field = (n: N, f: string) => n.c.find((c) => c.f === f);

const TYPE_NODES = new Set(['user_type', 'optional_type', 'array_type', 'dictionary_type', 'tuple_type', 'existential_type', 'opaque_type', 'function_type', 'protocol_composition_type', 'metatype']);
const OTHER: Expr = { k: 'other' };
/** Code inside a function whose `return` isn't that function's. */
const OWN_RETURN = new Set(['lambda_literal', 'function_declaration', 'class_declaration', 'computed_property', 'computed_setter', 'willset_didset_block']);
/** Collection methods whose closure is handed the collection's items first. */
const PER_ITEM = new Set(['forEach', 'map', 'compactMap', 'flatMap', 'filter', 'first', 'last', 'contains', 'allSatisfy', 'firstIndex', 'removeAll', 'sorted', 'min', 'max']);
/** Members of a collection that are one of its items. */
const ITEM_OF = new Set(['first', 'last', 'randomElement', 'popLast', 'removeFirst', 'removeLast', 'min', 'max']);
const COLLECTIONS = new Set(['Array', 'Set', 'ContiguousArray', 'ArraySlice', 'AsyncStream', 'AsyncThrowingStream']);

class Reader {
  readonly out: SwiftFile = { parsed: true, imports: [], symbols: [], types: [], members: [], sites: [], strings: [], shaders: [], names: [], main: null, topLevelCode: false };
  private readonly usesMetal: boolean;

  /** Values whose type is written out beside them, which is what a bare `.init(…)` there makes one of. */
  private readonly expected = new Map<N, TypeRef>();

  constructor(private readonly src: string) { this.usesMetal = usesMetal(src); }

  private text(n: N) { return this.src.slice(n.s, n.e); }
  private name(n: N) { return this.text(n).replace(/^`|`$/g, ''); }

  // -------------------------------------------------------------- types and expressions

  private type(n: N | undefined | null): TypeRef | null {
    if (!n) return null;
    switch (n.t) {
      case 'user_type': {
        const path = n.c.filter((c) => c.t === 'type_identifier').map((c) => this.name(c));
        const args = kid(n, 'type_arguments')?.c.filter((c) => TYPE_NODES.has(c.t)) ?? [];
        if (path.length === 1 && path[0] === 'Optional') return this.type(args[0]);
        if (path.length === 1 && COLLECTIONS.has(path[0]!)) return { path, element: this.type(args[0]) };
        if (path.length === 1 && path[0] === 'Dictionary') return { path, element: this.type(args[1]) };
        return path.length ? { path } : null;
      }
      case 'array_type': return { path: ['Array'], element: this.type(n.c.find((c) => TYPE_NODES.has(c.t))) };
      case 'dictionary_type': return { path: ['Dictionary'], element: this.type(n.c.filter((c) => TYPE_NODES.has(c.t))[1]) };
      case 'optional_type': case 'existential_type': case 'opaque_type': return this.type(n.c.find((c) => TYPE_NODES.has(c.t)));
      case 'tuple_type': {
        const items = n.c.filter((c) => c.t === 'tuple_type_item');
        return items.length === 1 ? this.type(items[0]!.c.find((c) => TYPE_NODES.has(c.t))) : null;
      }
      default: return null; // functions, compositions, tuples: no one type to look members up on
    }
  }

  private args(suffix: N | undefined): Args {
    const labels = (kid(suffix ?? { t: '', f: null, s: 0, e: 0, c: [] }, 'value_arguments')?.c ?? [])
      .filter((c) => c.t === 'value_argument')
      .map((a) => { const l = kid(a, 'value_argument_label'); return l ? this.name(l) : null; });
    const trailing: (string | null)[] = [];
    let label: string | null = null;
    for (const c of suffix?.c ?? []) {
      if (c.t === 'simple_identifier') label = this.name(c);
      else if (c.t === 'lambda_literal') { trailing.push(label); label = null; }
    }
    return { labels, trailing };
  }

  private expr(n: N | undefined): Expr {
    if (!n) return OTHER;
    switch (n.t) {
      case 'simple_identifier': return this.src[n.s - 1] === '.' ? { k: 'member', of: null, name: this.name(n) } : { k: 'id', name: this.name(n) };
      case 'self_expression': return { k: 'self' };
      case 'super_expression': return { k: 'super' };
      case 'navigation_expression': {
        const target = field(n, 'target');
        const name = field(n, 'suffix')?.c.find((c) => c.t === 'simple_identifier');
        if (!name || target?.t === 'key_path_expression') return OTHER;
        const type = target && TYPE_NODES.has(target.t) ? this.type(target) : null;
        return { k: 'member', of: type ? { k: 'typed', type } : this.expr(target), name: this.name(name) };
      }
      case 'prefix_expression': return this.src[n.s] === '.' ? { k: 'member', of: null, name: this.name(n.c[n.c.length - 1]!) } : OTHER;
      case 'call_expression': {
        const suffix = kid(n, 'call_suffix');
        const args = suffix && kid(suffix, 'value_arguments');
        if (args && this.src[args.s] === '[') return { k: 'element', of: this.expr(n.c[0]) };
        return { k: 'call', fn: this.expr(n.c[0]), args: this.args(suffix) };
      }
      case 'constructor_expression': {
        const type = this.type(field(n, 'constructed_type'));
        return type ? { k: 'call', fn: { k: 'typed', type }, args: this.args(kid(n, 'constructor_suffix')) } : OTHER;
      }
      case 'try_expression': case 'await_expression': return this.expr(field(n, 'expr'));
      case 'postfix_expression': return this.expr(field(n, 'target'));
      case 'nil_coalescing_expression': return this.expr(field(n, 'value'));
      case 'as_expression': { const type = this.type(n.c.find((c) => TYPE_NODES.has(c.t))); return type ? { k: 'typed', type } : OTHER; }
      case 'tuple_expression': { const v = n.c.filter((c) => c.f === 'value'); return v.length === 1 ? this.expr(v[0]) : OTHER; }
      case 'array_literal': return { k: 'array', of: n.c.length ? this.expr(n.c.find((c) => c.f === 'element')) : null };
      default: return OTHER;
    }
  }

  // -------------------------------------------------------------- declarations

  private scope(parent: Scope | null, owner?: string | null, generics: Scope['generics'] = null): Scope {
    return { parent, locals: new Map(), owner: owner === undefined ? parent?.owner ?? null : owner, generics };
  }
  private bind(scope: Scope, name: string, at: number, what: Partial<Local> = {}) {
    if (name === '_') return;
    const list = scope.locals.get(name) ?? [];
    list.push({ at, type: null, init: null, fn: null, ...what });
    scope.locals.set(name, list);
  }
  /** Every name a pattern binds, with nothing known of what it holds. */
  private bindPattern(scope: Scope, n: N, at: number) {
    for (const c of n.c) {
      if (c.t === 'simple_identifier' && this.src[c.s - 1] !== '.') this.bind(scope, this.name(c), at);
      else this.bindPattern(scope, c, at);
    }
  }

  private access(n: N, inherited: Access = 'internal'): Access {
    const words = (kid(n, 'modifiers')?.c ?? []).filter((c) => c.t === 'visibility_modifier').map((c) => this.text(c)).filter((w) => !w.includes('('));
    if (words.some((w) => w === 'public' || w === 'open' || w === 'package')) return 'public';
    if (words.some((w) => w === 'private' || w === 'fileprivate')) return 'private';
    return words.length ? 'internal' : inherited;
  }
  private hasModifier(n: N, re: RegExp) { return (kid(n, 'modifiers')?.c ?? []).some((c) => re.test(this.text(c))); }

  private symbol(n: N, base: string, kind: SymbolKind, parent: SwiftSymbol | null, under: SwiftSymbol['under'], bodyAt: number, access: Access): SwiftSymbol {
    const s: SwiftSymbol = {
      name: base, labels: null, kind, exported: access !== 'private', parent, start: n.s, end: n.e, base, under,
      sigHash: hashText(squash(this.src.slice(n.s, bodyAt))), bodyHash: hashText(squash(this.src.slice(bodyAt, n.e))),
    };
    this.out.symbols.push(s);
    return s;
  }

  private generics(n: N): Scope['generics'] {
    const list = kid(n, 'type_parameters')?.c.filter((c) => c.t === 'type_parameter') ?? [];
    if (!list.length) return null;
    return new Map(list.map((p) => [this.name(p.c.find((c) => c.t === 'type_identifier') ?? p), this.type(p.c.find((c) => TYPE_NODES.has(c.t)))]));
  }

  private params(n: N, scope: Scope | null): Param[] {
    const out: Param[] = [];
    n.c.forEach((c, i) => {
      if (c.t !== 'parameter') return;
      const name = c.c.find((x) => x.t === 'simple_identifier' && x.f === 'name');
      const external = field(c, 'external_name');
      const label = this.name(external ?? name ?? c);
      const next = n.c.slice(i + 1).findIndex((x) => x.t === 'parameter' || x.t === 'function_body');
      const after = n.c.slice(i + 1, next < 0 ? undefined : i + 1 + next);
      const variadic = c.c.some((x) => x.t === '...') || after.some((x) => x.t === '...');
      const type = this.type(c.c.find((x) => TYPE_NODES.has(x.t)));
      out.push({ label: label === '_' ? null : label, optional: variadic || after.some((x) => x.t === '='), variadic, type }); // `= nil` has no node of its own
      if (name && scope) this.bind(scope, this.name(name), c.s, { type: variadic ? { path: ['Array'], element: type } : type });
    });
    return out;
  }

  private typeDecl(n: N, parent: SwiftSymbol | null, scope: Scope, inherited: Access) {
    const keyword = n.c.find((c) => ['struct', 'class', 'enum', 'actor', 'extension'].includes(c.t))?.t;
    const isExtension = keyword === 'extension';
    const nameNode = field(n, 'name');
    if (!nameNode) return this.children(n, parent, scope);
    const written = nameNode.t === 'user_type' ? nameNode.c.filter((c) => c.t === 'type_identifier').map((c) => this.name(c)).join('.') : this.name(nameNode);
    const path = !isExtension && scope.owner ? `${scope.owner}.${written}` : written;
    const body = field(n, 'body');
    const access = this.access(n, isExtension ? 'internal' : inherited);
    const isProtocol = n.t === 'protocol_declaration';
    const symbol = this.symbol(n, path, isProtocol ? 'type' : 'class', parent, null, body?.s ?? n.e, access);
    const inner = this.scope(scope, path, this.generics(n));
    const supers = n.c.filter((c) => c.t === 'inheritance_specifier').flatMap((c) => this.type(field(c, 'inherits_from')) ?? []);
    this.out.types.push({ path, kind: isExtension ? 'extension' : isProtocol ? 'protocol' : 'type', symbol, supers, access, alias: null, scope });
    if (this.hasModifier(n, /^@main\b/)) this.out.main = symbol;
    // Members of a public extension are public, and so are a public protocol's requirements; elsewhere they say so.
    const forMembers: Access = access === 'private' ? 'private' : isExtension || isProtocol ? access : 'internal';
    for (const c of body?.c ?? []) this.decl(c, symbol, inner, forMembers, access);
  }

  /** A declaration in a type's body, or at the top of the file. Anything else is code. */
  private decl(n: N, parent: SwiftSymbol | null, scope: Scope, inherited: Access, caseAccess: Access = inherited) {
    switch (n.t) {
      case 'class_declaration': case 'protocol_declaration': return this.typeDecl(n, parent, scope, inherited);
      case 'function_declaration': case 'protocol_function_declaration': case 'init_declaration': case 'deinit_declaration': case 'subscript_declaration':
        return this.functionDecl(n, parent, scope, inherited);
      case 'property_declaration': case 'protocol_property_declaration': return this.propertyDecl(n, parent, scope, inherited);
      case 'typealias_declaration': {
        const name = this.name(field(n, 'name') ?? n);
        const path = scope.owner ? `${scope.owner}.${name}` : name;
        const alias = this.type(n.c.find((c) => TYPE_NODES.has(c.t)));
        const access = this.access(n, inherited);
        this.out.types.push({ path, kind: 'alias', symbol: this.symbol(n, path, 'type', parent, null, n.e, access), supers: [], access, alias, scope });
        return;
      }
      case 'enum_entry': {
        for (const c of n.c) {
          if (c.t !== 'simple_identifier') continue;
          const name = this.name(c);
          const symbol = this.symbol(n, name, 'property', parent, scope.owner, n.e, caseAccess);
          this.out.members.push({ name, what: 'case', symbol, owner: scope.owner, isStatic: true, access: caseAccess, params: null, type: null, init: null, scope, computed: false, hasBody: false });
        }
        return;
      }
      default: this.code(n, parent, scope);
    }
  }

  private functionDecl(n: N, parent: SwiftSymbol | null, scope: Scope, inherited: Access, local = false) {
    const nameNode = n.c.find((c) => c.f === 'name' && c.t === 'simple_identifier');
    const special = { init_declaration: 'init', deinit_declaration: 'deinit', subscript_declaration: 'subscript' }[n.t];
    const name = special ?? (nameNode ? this.name(nameNode) : /\bfunc\s+([^\s(<]+)/.exec(this.text(n))?.[1]);
    if (!name) return;
    const body = field(n, 'body') ?? kid(n, 'computed_property');
    const access = this.access(n, inherited);
    const symbol = this.symbol(n, name, scope.owner && !local ? 'method' : 'function', parent, local ? parent : scope.owner, body?.s ?? n.e, access);
    const inner = this.scope(scope, undefined, this.generics(n));
    const params = this.params(n, inner);
    symbol.labels = `(${params.map((p) => `${p.label ?? '_'}:`).join('')})`;
    const returns = this.type(n.c.filter((c) => c.f === 'name' && TYPE_NODES.has(c.t)).at(-1));
    if (local) this.bind(scope, name, 0, { fn: symbol, type: returns }); // a local function can be called above where it is written
    else if (n.t !== 'deinit_declaration') {
      this.out.members.push({
        name, what: n.t === 'init_declaration' ? 'init' : 'func', symbol, owner: scope.owner, isStatic: this.hasModifier(n, /^(?:static|class)$/), access,
        params, type: returns, init: null, scope: inner, computed: false, hasBody: !!body,
      });
    }
    n.c.forEach((c, i) => {
      if (c.f !== 'default_value') return;
      this.expect(c, this.type(n.c.slice(0, i).findLast((x) => x.t === 'parameter')?.c.find((x) => TYPE_NODES.has(x.t))));
      this.code(c, symbol, inner);
    });
    if (body) { this.returning(body, returns); this.code(body, symbol, inner); }
  }

  private expect(value: N | undefined, type: TypeRef | null) { if (value && type) this.expected.set(value, type); }
  /** What a function or computed property gives back is of its type: each `return`, or its one expression. */
  private returning(body: N, type: TypeRef | null) {
    const only = kid(kid(body, 'computed_getter') ?? body, 'statements')?.c;
    if (only?.length === 1) this.expect(only[0], type);
    const visit = (n: N) => {
      if (n.t === 'control_transfer_statement' && this.src.startsWith('return', n.s)) this.expect(field(n, 'result'), type);
      else if (!OWN_RETURN.has(n.t)) n.c.forEach(visit);
    };
    body.c.forEach(visit);
  }

  /** `let a = 1, b: Int` as its parts: each pattern with its type, value and accessors. */
  private bindings(n: N): { pattern: N; type: TypeRef | null; value: N | undefined; block: N | undefined }[] {
    const out: { pattern: N; type: TypeRef | null; value: N | undefined; block: N | undefined }[] = [];
    for (const c of n.c) {
      const last = out[out.length - 1];
      if (c.t === 'pattern' && c.f === 'name') out.push({ pattern: c, type: null, value: undefined, block: undefined });
      else if (!last) continue;
      else if (c.t === 'type_annotation') last.type = this.type(c.c.find((x) => TYPE_NODES.has(x.t)));
      else if (c.f === 'computed_value' || c.t === 'willset_didset_block') last.block = c;
      else if (c.f === 'value') last.value = c;
    }
    return out;
  }

  private propertyDecl(n: N, parent: SwiftSymbol | null, scope: Scope, inherited: Access) {
    const access = this.access(n, inherited);
    // `@Environment(Model.self) var model` holds a Model.
    const environment = /@Environment\(\s*([\w.]+)\.self\s*\)/.exec(kid(n, 'modifiers') ? this.text(kid(n, 'modifiers')!) : '')?.[1];
    for (const b of this.bindings(n)) {
      const id = b.pattern.c.find((c) => c.f === 'bound_identifier');
      if (!id) { if (b.value) this.code(b.value, parent, scope); continue; }
      const name = this.name(id);
      const computed = b.block?.f === 'computed_value';
      const kind: SymbolKind = computed ? (scope.owner ? 'method' : 'function') : scope.owner ? 'property' : 'const';
      const symbol = this.symbol(n, name, kind, parent, scope.owner, b.block?.s ?? b.value?.s ?? n.e, access);
      const inner = this.scope(scope);
      this.out.members.push({
        name, what: 'prop', symbol, owner: scope.owner, isStatic: this.hasModifier(n, /^(?:static|class)$/), access, params: null,
        type: b.type ?? (environment ? { path: environment.split('.') } : null), init: b.value ? this.expr(b.value) : null, scope, computed, hasBody: computed,
      });
      this.expect(b.value, b.type);
      if (b.value) this.code(b.value, symbol, inner);
      if (b.block) { if (computed) this.returning(b.block, b.type); this.code(b.block, symbol, inner); }
    }
  }

  // -------------------------------------------------------------- code

  private children(n: N, from: SwiftSymbol | null, scope: Scope) { for (const c of n.c) this.code(c, from, scope); }

  private site(n: N, expr: Expr, from: SwiftSymbol | null, scope: Scope, read: boolean) {
    this.out.sites.push({ at: n.s, from, expr, scope, read });
  }
  private isLocal(scope: Scope, name: string): boolean {
    for (let s: Scope | null = scope; s; s = s.parent) if (s.locals.has(name)) return true;
    return false;
  }

  private code(n: N, from: SwiftSymbol | null, scope: Scope): void {
    switch (n.t) {
      case 'import_declaration': {
        const id = kid(n, 'identifier')?.c.find((c) => c.t === 'simple_identifier');
        if (id) this.out.imports.push({ module: this.name(id), testable: this.hasModifier(n, /^@testable\b/), exported: this.hasModifier(n, /^@_exported\b/) });
        return;
      }
      case 'class_declaration': case 'protocol_declaration': return this.typeDecl(n, from, scope, 'internal');
      case 'typealias_declaration': return this.decl(n, from, scope, 'internal');
      case 'function_declaration': return this.functionDecl(n, from, scope, 'internal', true);
      case 'property_declaration': {
        const parts = this.bindings(n);
        for (const b of parts) {
          this.expect(b.value, b.type);
          if (b.value) this.code(b.value, from, scope);
          if (b.block) { if (b.block.f === 'computed_value') this.returning(b.block, b.type); this.code(b.block, from, this.scope(scope)); }
          const id = b.pattern.c.find((c) => c.f === 'bound_identifier');
          if (id) this.bind(scope, this.name(id), n.e, { type: b.type, init: b.value ? this.expr(b.value) : null });
          else this.bindPattern(scope, b.pattern, n.e);
        }
        return;
      }
      case 'if_statement': case 'while_statement': return this.conditions(n, from, this.scope(scope));
      case 'guard_statement': return this.conditions(n, from, scope);
      case 'for_statement': {
        const inner = this.scope(scope);
        const collection = field(n, 'collection');
        const item = field(n, 'item');
        if (collection) this.code(collection, from, scope);
        const id = item?.c.length === 1 ? item.c.find((c) => c.f === 'bound_identifier') : undefined;
        if (id) this.bind(inner, this.name(id), n.s, { init: { k: 'element', of: this.expr(collection) } });
        else if (item) this.bindPattern(inner, item, n.s);
        for (const c of n.c) if (c !== collection && c !== item) this.code(c, from, inner);
        return;
      }
      case 'switch_entry': {
        const inner = this.scope(scope);
        for (const c of n.c) if (c.t === 'switch_pattern') this.patternNames(inner, c);
        for (const c of n.c) if (c.t !== 'switch_pattern') this.code(c, from, inner);
        return;
      }
      case 'do_statement': case 'statements': case 'computed_getter': case 'computed_setter': case 'willset_didset_block': case 'repeat_while_statement':
        return this.children(n, from, this.scope(scope));
      case 'catch_block': {
        const inner = this.scope(scope);
        const pattern = kid(n, 'pattern');
        this.bind(inner, 'error', n.s);
        if (pattern) {
          const type = this.type(pattern.c.find((c) => TYPE_NODES.has(c.t)));
          const names = this.idsIn(pattern);
          if (names.length === 1) this.bind(inner, names[0]!, n.s, { type });
          else for (const x of names) this.bind(inner, x, n.s);
        }
        for (const c of n.c) if (c !== pattern) this.code(c, from, inner);
        return;
      }
      case 'lambda_literal': return this.closure(n, from, scope, null);
      case 'call_expression': case 'constructor_expression': {
        const expr = this.expr(n);
        const type = this.expected.get(n);
        if (type && expr.k === 'call' && expr.fn.k === 'member' && !expr.fn.of && expr.fn.name === 'init') expr.fn = { k: 'typed', type };
        if (expr.k === 'call') this.site(n, expr, from, scope, false);
        const suffix = kid(n, n.t === 'call_expression' ? 'call_suffix' : 'constructor_suffix');
        // What is called is this call; only what it is called on can hold more calls.
        const callee = n.c[0];
        if (callee && callee !== suffix) {
          if (expr.k !== 'call') this.code(callee, from, scope);
          else if (callee.t === 'navigation_expression') { const t = field(callee, 'target'); if (t) this.code(t, from, scope); }
          else if (callee.t !== 'simple_identifier' && callee.t !== 'prefix_expression' && callee.t !== 'user_type') this.code(callee, from, scope);
        }
        const perItem = expr.k === 'call' && expr.fn.k === 'member' && expr.fn.of && PER_ITEM.has(expr.fn.name) ? expr.fn.of : null;
        for (const c of suffix?.c ?? []) {
          if (c.t === 'lambda_literal') this.closure(c, from, scope, perItem);
          else if (c.t === 'value_arguments') for (const a of c.c) { const v = field(a, 'value'); if (v) v.t === 'lambda_literal' ? this.closure(v, from, scope, perItem) : this.code(v, from, scope); }
        }
        return;
      }
      case 'navigation_expression': {
        const expr = this.expr(n);
        if (expr.k === 'member') this.site(n, expr, from, scope, true);
        const target = field(n, 'target');
        if (target && target.t !== 'key_path_expression') this.code(target, from, scope);
        return;
      }
      case 'simple_identifier': {
        const name = this.name(n);
        // `.easeIn` names a member of whatever is expected there, `$0` nothing with a name, and `Oven` a type.
        if (this.src[n.s - 1] !== '.' && !/^[$A-Z]/.test(name) && !this.isLocal(scope, name)) this.site(n, { k: 'id', name }, from, scope, true);
        return;
      }
      case 'additive_expression': {
        // A shader put together a line at a time: `"kernel void bake() {\n" + "}\n"`.
        const flat = (x: N): N[] => (x.t === 'additive_expression' ? x.c.flatMap(flat) : [x]);
        const pieces = this.usesMetal ? flat(n) : [];
        if (!pieces.length || !pieces.every((x) => /_string_literal$/.test(x.t)) || !holdsMetal(this.text(n))) return this.children(n, from, scope);
        this.out.shaders.push({ start: n.s, end: n.e, pieces: pieces.map((x) => ({ start: x.s, end: x.e })) });
        return;
      }
      case 'line_string_literal': case 'multi_line_string_literal': case 'raw_string_literal':
        if (this.usesMetal) {
          const name = /^"([A-Za-z_]\w*)"$/.exec(this.text(n))?.[1];
          if (name) this.out.names.push({ text: name, from });
          else if (holdsMetal(this.text(n))) this.out.shaders.push({ start: n.s, end: n.e, pieces: [{ start: n.s, end: n.e }] });
        }
        if (/\b(?:INSERT|UPDATE|DELETE|MERGE|SELECT|WITH|REPLACE)\b/.test(this.text(n))) this.out.strings.push({ text: this.text(n).replace(/^#*"+|"+#*$/g, ''), from });
        return this.children(n, from, scope);
      case 'macro_invocation':
        // `#expect(bake())`: the macro's own name is no call to this repo's code; what it is given can be.
        for (const c of n.c) if (c.t !== 'simple_identifier') this.code(c, from, scope);
        return;
      case 'call_suffix': case 'value_arguments': case 'value_argument':
        for (const c of n.c) if (c.t !== 'value_argument_label' && !(n.t === 'call_suffix' && c.t === 'simple_identifier')) this.code(c, from, scope);
        return;
      case 'modifiers': case 'pattern': case 'switch_pattern': case 'key_path_expression': case 'selector_expression': case 'availability_condition':
      case 'directive': case 'type_annotation': case 'navigation_suffix': case 'value_argument_label': case 'capture_list': case 'identifier':
        return;
      default:
        if (!TYPE_NODES.has(n.t)) this.children(n, from, scope);
    }
  }

  private idsIn(n: N): string[] {
    return n.c.flatMap((c) => (c.t === 'simple_identifier' ? [this.name(c)] : TYPE_NODES.has(c.t) ? [] : this.idsIn(c)));
  }
  /** Names a `case` binds (`case .baked(let loaf)`, `case let .baked(loaf)`). The case's own name isn't one. */
  private patternNames(scope: Scope, n: N) {
    for (const c of n.c) {
      if (c.t === 'simple_identifier' && this.src[c.s - 1] !== '.') this.bind(scope, this.name(c), n.s);
      else if (!TYPE_NODES.has(c.t)) this.patternNames(scope, c);
    }
  }

  /** `if let a, let b = make(), case .x(let c) = d { … }`: conditions in order, each name bound for what follows. */
  private conditions(n: N, from: SwiftSymbol | null, scope: Scope) {
    let bound: { name: string; at: number } | null = null;
    let type: TypeRef | null = null;
    // `if let delegate` is `if let delegate = delegate`: it holds what the outer name holds.
    const settle = () => {
      if (bound) this.bind(scope, bound.name, bound.at, { type, init: type ? null : { k: 'id', name: bound.name } });
      bound = null;
      type = null;
    };
    let given = false; // the `=` of a binding was seen, so what comes next is its value
    for (const c of n.c) {
      if (c.f === 'bound_identifier') { settle(); bound = { name: this.name(c), at: c.e }; given = false; }
      else if (c.t === '=') given = true;
      else if (c.t === 'type_annotation') type = this.type(c.c.find((x) => TYPE_NODES.has(x.t)));
      else if (c.t === 'pattern') { settle(); this.patternNames(scope, c); }
      else if (c.t === 'value_binding_pattern' || c.t === 'case') settle();
      else {
        const b = bound as { name: string; at: number } | null;
        if (b && given && c.f === 'condition') {
          this.code(c, from, scope);
          this.bind(scope, b.name, c.e, { type, init: this.expr(c) });
          bound = null;
          type = null;
        } else {
          if (c.t === 'statements' || c.t === 'else') settle();
          this.code(c, from, scope);
        }
        given = false;
      }
    }
    settle();
  }

  /** `perItem`: the collection whose items this closure is handed. */
  private closure(n: N, from: SwiftSymbol | null, scope: Scope, perItem: Expr | null) {
    const inner = this.scope(scope);
    for (const item of kid(n, 'captures')?.c ?? []) {
      const name = item.c.find((c) => c.t === 'simple_identifier');
      const value = field(item, 'value');
      if (name && value) { this.code(value, from, scope); this.bind(inner, this.name(name), n.s, { init: this.expr(value) }); }
    }
    const item: Expr | null = perItem && { k: 'element', of: perItem };
    const params = kid(n, 'lambda_function_type') ?? field(n, 'type');
    const list = params?.c.find((c) => c.t === 'lambda_function_type_parameters')?.c.filter((c) => c.t === 'lambda_parameter') ?? [];
    list.forEach((p, i) => {
      const name = p.c.find((c) => c.t === 'simple_identifier');
      if (name) this.bind(inner, this.name(name), n.s, { type: this.type(p.c.find((c) => TYPE_NODES.has(c.t))), init: i === 0 ? item : null });
    });
    this.bind(inner, '$0', n.s, { init: item });
    for (const c of n.c) if (c.t !== 'capture_list' && c.t !== 'lambda_function_type' && c.t !== 'attribute') this.code(c, from, inner);
  }

  // -------------------------------------------------------------- the file

  read(root: N): SwiftFile {
    const top = this.scope(null, null);
    for (const c of root.c) {
      if (['class_declaration', 'protocol_declaration', 'function_declaration', 'property_declaration', 'typealias_declaration'].includes(c.t)) this.decl(c, null, top, 'internal');
      else {
        if (c.t !== 'import_declaration' && c.t !== 'directive' && c.t !== 'macro_invocation' && c.t !== 'ERROR') this.out.topLevelCode = true;
        this.code(c, null, top);
      }
    }
    this.number();
    return this.out;
  }

  /**
   * Full names, told apart when two are the same. A type comes before its extensions wherever they are written, so
   * `Oven` is always the type; the rest go in the order they are written.
   */
  private number() {
    const extensions = new Set(this.out.types.filter((t) => t.kind === 'extension').map((t) => t.symbol));
    const taken = new Set<string>();
    for (const s of [...this.out.symbols.filter((x) => !extensions.has(x)), ...extensions]) {
      const under = typeof s.under === 'string' ? s.under : s.under?.name;
      let full = under ? `${under}.${s.base}` : s.base;
      if (taken.has(full) && s.labels) full += s.labels;
      let name = full;
      for (let n = 2; taken.has(name); n++) name = `${full}~${n}`;
      taken.add(name);
      s.name = name;
    }
  }
}

// ---------------------------------------------------------------- kept by content

/** Read files by content hash, oldest dropped first. A check reads a whole module, and most of it hasn't changed. */
const seen = new Map<string, SwiftFile>();
const KEEP = 4000;

export function readSwift(source: string, parser: Parser, hash = hashText(source)): SwiftFile {
  const hit = seen.get(hash);
  if (hit) return hit;
  const tree = parser.parse(readable(source));
  let file: SwiftFile;
  if (!tree) file = { parsed: false, imports: [], symbols: [], types: [], members: [], sites: [], strings: [], shaders: [], names: [], main: null, topLevelCode: false };
  else {
    try {
      file = new Reader(source).read(copyTree(tree));
      file.parsed = !tree.rootNode.hasError;
    } finally {
      tree.delete();
    }
  }
  seen.set(hash, file);
  if (seen.size > KEEP) seen.delete(seen.keys().next().value!);
  return file;
}

/** The parts of a name on a collection that give one of its items (`racks.first`). */
export const givesItem = (name: string) => ITEM_OF.has(name);

/**
 * The targets a `Package.swift` declares: name, folder when it gives one, and what it leaves out. A `.target(name:)`
 * inside another target is a dependency on one, not one.
 */
export function readManifest(source: string, parser: Parser): { name: string; path: string | null; exclude: string[]; test: boolean }[] {
  const tree = parser.parse(source);
  if (!tree) return [];
  const out: { name: string; path: string | null; exclude: string[]; test: boolean }[] = [];
  const text = (n: N) => source.slice(n.s, n.e);
  const string = (n: N | undefined) => (n && n.t === 'line_string_literal' && !n.c.some((c) => c.t === 'interpolated_expression') ? text(n).slice(1, -1) : null);
  const walk = (n: N) => {
    const kind = n.t === 'call_expression' ? /^(?:Target)?\s*\.\s*(target|executableTarget|testTarget|macro|plugin)$/.exec(text(n.c[0]!))?.[1] : undefined;
    if (!kind) return n.c.forEach(walk);
    const args = new Map<string, N | undefined>();
    for (const a of kid(kid(n, 'call_suffix')!, 'value_arguments')?.c ?? []) {
      const label = kid(a, 'value_argument_label');
      if (label) args.set(text(label), field(a, 'value'));
    }
    const name = string(args.get('name'));
    if (name) out.push({ name, path: string(args.get('path')), exclude: (args.get('exclude')?.c ?? []).flatMap((x) => string(x) ?? []), test: kind === 'testTarget' });
  };
  try {
    walk(copyTree(tree));
  } finally {
    tree.delete();
  }
  return out;
}
