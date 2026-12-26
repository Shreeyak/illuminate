// What one C, C++ or Objective-C file says, read from its tree-sitter tree: its declarations, what it includes, and every
// call with the names in scope around it. One grammar (C++) reads them all: C is close enough, and Objective-C is
// rewritten first (objc.ts). Nothing here looks at another file, so the result is kept by content (`readC`), and a file is
// parsed once however many times it is checked. Following includes, and linking calls to declarations, is c-family-link.ts.
//
// Nothing here runs the preprocessor either. A macro the grammar trips over is blanked (`readable`), and of an `#if` with
// two sides that can't both be read, the first is.
import type { SymbolKind } from '../contracts/facts';
import { hashText, squash } from './hash';
import { holdsMetal, isMetal, isMetalHeader, plainEntries, plainSpaces, RUNS, usesMetal, type ShaderText } from './metal';
import { looksObjc, readObjc, type ObjcClass, type ObjcFile, type ObjcMethod } from './objc';

type Tree = import('@vscode/tree-sitter-wasm').Tree;
type Parser = import('@vscode/tree-sitter-wasm').Parser;

/**
 * A type as written, without `const`: `std::map<int, Till>` is ['std', 'map'] of [int, Till]. A pointer to one has the
 * same members, so it is the same type, except that a field that is a pointer (`far`) doesn't make one.
 */
export type CType = { path: string[]; args: (CType | null)[]; far?: true };

/** The parts of an expression that say what it is a value of. `other` is anything else. */
export type CExpr =
  | { k: 'name'; path: string[]; /** Starts with `::`. */ root: boolean }
  | { k: 'self' }
  | { k: 'super' }
  | { k: 'member'; of: CExpr; name: string; arrow: boolean; /** `x.Base::go()` */ via: string[] }
  | { k: 'call'; fn: CExpr; /** How many; with `args...` among them, as few as one less. */ args: number; more?: true }
  | { k: 'message'; to: CExpr; selector: string }
  | { k: 'deref'; of: CExpr } // `*x`
  | { k: 'element'; of: CExpr } // `xs[0]`, or the item of `for (x : xs)`
  | { k: 'typed'; type: CType } // `new Till`, `(Till *)x`, `static_cast<Till *>(x)`
  | { k: 'other' };

/** A name declared inside a function: its type, or (for `auto`) what it starts as. */
export type CLocal = { at: number; type: CType | null; init: CExpr | null };
export type CScope = {
  parent: CScope | null;
  locals: Map<string, CLocal[]>;
  /** The namespaces and classes around it, which is where a name is looked for. */
  path: string[];
  /** The class whose method this is in, by its full name (`bakery::Oven`; an Objective-C protocol as `@Baker`). */
  owner: string | null;
  /** In a `+` method, `self` is the class itself. */
  onClass: boolean;
  generics: ReadonlySet<string> | null;
  /** Names for types given inside a function (`using Clock = std::chrono::steady_clock`). */
  types: Map<string, CType | null> | null;
};

export type CSymbol = {
  /**
   * Qualified within the file, without namespaces: `Oven.bake`, `Oven.bake:with:`. Of functions with one name, the first
   * has it bare, and another says its parameters' types (`Oven.bake(Loaf,int)`).
   */
  name: string;
  base: string;
  /** What tells it apart from another of the same name: `(Loaf,int)`. */
  label: string | null;
  kind: SymbolKind;
  exported: boolean;
  parent: CSymbol | null;
  start: number;
  end: number;
  sigHash: string;
  bodyHash: string;
  fn: CFunction | null;
};

export type CFunction = {
  name: string;
  /** Its class's or namespace's full name and its own: `bakery::Oven::bake`, `Oven::bake:with:`. */
  key: string;
  owner: string | null;
  symbol: CSymbol;
  /** How many arguments it takes. */
  min: number;
  max: number;
  /** Its parameters' types in short, and `const`: how a declaration is matched to its body. */
  signature: string;
  returns: CType | null;
  scope: CScope;
  hasBody: boolean;
  /** `static`, or in a namespace without a name: only this file can call it. */
  internal: boolean;
  /** Which of these runs can depend on the object: C++'s `virtual`, and a protocol's methods. */
  virtual: boolean;
  /** Has no code of its own anywhere: `= 0`, or a protocol's. */
  pure: boolean;
  onClass: boolean;
  /** Metal's `kernel`, `vertex` and `fragment` functions: the app runs one by its name. */
  shader: boolean;
};
export type CClass = {
  key: string;
  symbol: CSymbol | null;
  kind: 'class' | 'protocol';
  /** Objective-C's: there is one of its name in the whole program, with parts in any file. */
  objc: boolean;
  bases: CType[];
  fields: Map<string, CType | null>;
  /** The methods that read and set an Objective-C property, when they aren't called what they usually are. */
  accessors: Map<string, { read: string; write: string }>;
  scope: CScope;
};
/** Another name for a type, a function or a namespace: `typedef`, `using`. */
export type CAlias = { key: string; to: CType; scope: CScope };
/** `ref` is a function's name used as a value; `read` and `write` are `self.till`, which can run a method. */
export type CSite = { at: number; from: CSymbol | null; expr: CExpr; scope: CScope; what: 'call' | 'make' | 'ref' | 'read' | 'write' };

export type CFile = {
  parsed: boolean;
  objc: boolean;
  includes: { path: string; angled: boolean }[];
  modules: string[];
  symbols: CSymbol[];
  functions: CFunction[];
  classes: CClass[];
  aliases: CAlias[];
  /** Namespaces whose names it uses bare (`using namespace bakery`). */
  using: string[][];
  sites: CSite[];
  strings: { text: string; from: CSymbol | null }[];
  /** Metal written in a string, and strings that could be the name of a shader. */
  shaders: ShaderText[];
  names: { text: string; from: CSymbol | null }[];
  main: CSymbol | null;
};

const EXTENSION = /\.(?:c|h|cc|cpp|cxx|c\+\+|hh|hpp|hxx|h\+\+|inl|ipp|tpp|m|mm)$/i;
export const isCFamily = (path: string) => EXTENSION.test(path);
export const isHeader = (path: string) => /\.(?:h|hh|hpp|hxx|h\+\+|inl|ipp|tpp)$/i.test(path);
/** Past this a file is data or many files made into one, and reading it takes seconds. */
const MAX_SIZE = 2_000_000;

// ---------------------------------------------------------------- what the grammar can't read

const blank = (s: string) => s.replace(/[^\n]/g, ' ');
const ARGS = String.raw`(?:[ \t]*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))`;
/** Words of C++ that C and Objective-C code uses as names. */
const CPP_WORDS = /\b(?:new|class|delete|template|typename|namespace|private|public|protected|virtual|friend|using|operator|this|try|catch|explicit|mutable|export|and|or|not|xor|constexpr|concept|requires)\b/g;
const CPP_MARKS = /\b(?:class\s+(?:\w+\s+)?\w+\s*(?:final\s*)?[:{;]|namespace(?:\s+[\w:]+)?\s*\{|template\s*<|(?:public|private|protected)\s*:|virtual\s|std::|using\s+\w|constexpr\s|operator\s*[^\s\w]|static_cast<|nullptr)/;

/** The first side of every `#if` that has more than one, and no directives. Unlike `#if A … #endif`, its sides can't all be code at once. */
function oneSide(source: string): string {
  const lines = source.split('\n');
  const stack: { off: boolean; taken: boolean }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*#\s*(?:(if|ifdef|ifndef)|(elif|else|elifdef|elifndef)|(endif)|\w+)\b(.*)/.exec(lines[i]!);
    if (m?.[1]) { const never = /^\s*0\s*(?:$|\/)/.test(m[4]!); stack.push({ off: never, taken: !never }); }
    else if (m?.[2] && stack.length) { const top = stack.at(-1)!; top.off = top.taken; top.taken = true; }
    else if (m?.[3]) stack.pop();
    const off = !!m || stack.some((s) => s.off);
    if (!off) continue;
    for (;;) {
      const goesOn = !!m && lines[i]!.endsWith('\\') && i + 1 < lines.length;
      lines[i] = blank(lines[i]!);
      if (!goesOn) break;
      i++;
    }
  }
  return lines.join('\n');
}

/**
 * Macros that change what is read without an error to show for it: `class BAKERY_API Oven {` is a variable of type
 * `BAKERY_API`, `BAKERY_BEGIN` alone on a line is the type of whatever the next one declares, and
 * `BAKERY_PUBLIC(char *) name(int racks)` is a call.
 */
const plainDeclarations = (source: string) =>
  source.replace(/^([ \t]*(?:static\s+|extern\s+)?)([A-Z][A-Z0-9_]{3,}\s*\()(?=[\w\s]*[a-z])([\w\s]*(?:\*[*\s]*)?)\)(?=\s*\**\s*\w+\s*\([^;{]{0,2000}[;{])/gm, (_m, before: string, macro: string, type: string) => `${before}${blank(macro)}${type} `).replace(new RegExp(String.raw`^[A-Z][A-Z0-9_]{3,}${ARGS}?[ \t]*$(?!\s*\{)`, 'gm'), blank).replace(new RegExp(String.raw`\b(class|struct|union)(\s+)([A-Z][A-Z0-9_]{3,}${ARGS}?)(?=\s+\w+\s*(?:final\s*)?[:{])`, 'g'), (_m, word: string, space: string, macro: string) => word + space + blank(macro));

/** The source with what the grammar trips over blanked or swapped for something as long, so offsets stay. */
const readable = (source: string) =>
  oneSide(source)
    .replace(/\b(?:typedef\s+)?(?:NS|CF)_(?:CLOSED_|ERROR_)?(?:ENUM|OPTIONS)\((?:[^(),]*,)?\s*(\w*)\s*\)/g, (m, name: string) => { const at = m.lastIndexOf(name); return `${'enum'.padEnd(at)}${name}`.padEnd(m.length); })
    .replace(/\b(?:NS|CF)_(?:TYPED_|STRING_|EXTENSIBLE_)*ENUM\b/g, blank)
    .replace(new RegExp(String.raw`\b(?:__attribute__|__declspec|__asm__|alignas|_Alignas)\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)`, 'g'), blank)
    .replace(new RegExp(String.raw`\b[A-Z]{2}[A-Z0-9_]*(?:SWIFT_\w+|AVAILABLE|UNAVAILABLE|DEPRECATED|INITIALIZER|REQUIRES_SUPER|NOESCAPE|RETURNS_[A-Z_]+|RETAINED|SENDABLE|FORMAT_FUNCTION)[A-Z0-9_]*${ARGS}?`, 'g'), blank)
    .replace(/\b(?:nullable|nonnull|null_unspecified|__nullable|__nonnull|_Nullable|_Nonnull|_Null_unspecified|__kindof|__unused|__weak|__strong|__block|__autoreleasing|__unsafe_unretained|__bridge\w*|__covariant|__contravariant|__restrict(?:__)?|restrict|__extension__|__cdecl|__stdcall|WINAPI|CALLBACK|APIENTRY)\b/g, blank)
    .replace(new RegExp(String.raw`\b(?:[A-Z][A-Z0-9]*_)*(?:GUARDED_BY|LOCKS_REQUIRED|LOCKS_EXCLUDED|LOCK_RETURNED|LOCK_FUNCTION|SCOPED_LOCKABLE|LOCKABLE)${ARGS}?`, 'g'), blank)
    .replace(new RegExp(String.raw`\b(?!(?:EOF|NULL|TRUE|FALSE|BOOL)\b)[A-Z][A-Z0-9]*_(?:API|APIS|INLINE|EXPORT|EXPORTS|EXTERN|PUBLIC|NOEXCEPT|NODISCARD|CONSTEXPR[A-Z0-9_]*|CONSTEVAL|FUNC|ATTRIBUTE[A-Z_]*|ALWAYS_INLINE|FORCE_INLINE|NOINLINE|NORETURN)\b${ARGS}?`, 'g'), blank)
    .replace(new RegExp(String.raw`^[ \t]*[A-Z][A-Z0-9_]{3,}${ARGS}?[ \t]*;?[ \t]*$`, 'gm'), blank); // a macro alone on a line

// ---------------------------------------------------------------- the tree

/** One node, copied out of the wasm tree in a single pass: asking the tree for each field as needed is far slower. */
type N = { t: string; f: string | null; s: number; e: number; c: N[] };

/** The named nodes of a tree, and how much of the text it couldn't read. */
function copyTree(tree: Tree): { root: N; unread: number } {
  const cur = tree.walk();
  let unread = 0;
  const copy = (within: boolean): N => {
    const n: N = { t: cur.nodeType, f: cur.currentFieldName, s: cur.startIndex, e: cur.endIndex, c: [] };
    const bad = n.t === 'ERROR' || cur.nodeIsMissing;
    if (bad && !within) unread += Math.max(1, n.e - n.s);
    if (cur.gotoFirstChild()) {
      do {
        if (cur.nodeIsNamed && cur.nodeType !== 'comment') n.c.push(copy(within || bad));
        else if (cur.nodeIsMissing) unread++;
      } while (cur.gotoNextSibling());
      cur.gotoParent();
    }
    return n;
  };
  try {
    return { root: copy(false), unread };
  } finally {
    cur.delete();
  }
}

const kid = (n: N, t: string) => n.c.find((c) => c.t === t);
const field = (n: N, f: string) => n.c.find((c) => c.f === f);

const CLASS_NODES = new Set(['class_specifier', 'struct_specifier', 'union_specifier']);
const TYPE_NODES = new Set(['type_identifier', 'primitive_type', 'sized_type_specifier', 'qualified_identifier', 'template_type', 'placeholder_type_specifier', 'enum_specifier', 'decltype', 'dependent_type', 'type_descriptor', ...CLASS_NODES]);
const DECLARATORS = new Set(['pointer_declarator', 'reference_declarator', 'parenthesized_declarator', 'attributed_declarator', 'array_declarator', 'init_declarator', 'function_declarator', 'structured_binding_declarator', 'variadic_declarator']);
const NAMES = new Set(['identifier', 'field_identifier', 'type_identifier', 'destructor_name', 'operator_name', 'operator_cast', 'qualified_identifier', 'template_function', 'template_method']);
/** What makes one of the type it is given, and what only says something is one. */
const MAKERS = new Set(['make_unique', 'make_shared', 'make_ref', 'MakeUnique', 'MakeShared', 'allocate_shared']);
const CASTS = new Set(['static_cast', 'dynamic_cast', 'reinterpret_cast', 'const_cast', 'static_pointer_cast', 'dynamic_pointer_cast']);
const OTHER: CExpr = { k: 'other' };

/** A type written in Objective-C's own places: `(NSArray<Till *> *)`. */
export function typeText(text: string | null): CType | null {
  const plain = (text ?? '').replace(/\b(?:const|volatile|struct|enum|union|class|typename|in|out|inout|oneway|bycopy|byref|unsigned|signed|static|extern|_?_?(?:nullable|nonnull|kindof|weak|strong|block|unused|Nullable|Nonnull|autoreleasing|unsafe_unretained))\b/g, ' ').trim();
  const m = /^(?:::)?((?:\w+\s*::\s*)*\w+)\s*(<[\s\S]*>)?/.exec(plain);
  if (!m || /\(\s*[\^*]/.test(plain)) return null;
  const args: string[] = [];
  let depth = 0;
  let from = 1;
  const inside = m[2] ?? '';
  for (let i = 0; i < inside.length; i++) {
    if (inside[i] === '<' || inside[i] === '(') depth++;
    else if (inside[i] === '>' || inside[i] === ')') depth--;
    if ((inside[i] === ',' && depth === 1) || depth === 0) { args.push(inside.slice(from, i)); from = i + 1; }
    if (depth === 0) break;
  }
  return { path: m[1]!.split('::').map((s) => s.trim()), args: args.map(typeText) };
}

type Place = { scope: CScope; /** The names of the classes around it, for symbols. */ names: string[]; parent: CSymbol | null; internal: boolean; cls: CClass | null };

class Reader {
  readonly out: CFile;
  private readonly namespaces = new Set<string>();
  private outer: N | null = null; // `template <…>` around a declaration
  private readonly usesMetal: boolean;

  constructor(private readonly src: string, private readonly objc: ObjcFile | null) {
    this.out = { parsed: true, objc: !!objc, includes: [], modules: objc?.modules ?? [], symbols: [], functions: [], classes: [], aliases: [], using: [], sites: [], strings: [], shaders: [], names: [], main: null };
    this.usesMetal = usesMetal(src);
  }

  private text(n: N) { return this.src.slice(n.s, n.e); }

  // -------------------------------------------------------------- names, types and expressions

  /** `a::b<int>::c` as its parts, without template arguments. */
  private path(n: N | undefined): string[] {
    if (!n) return [];
    switch (n.t) {
      case 'qualified_identifier': case 'nested_namespace_specifier': return n.c.flatMap((c) => this.path(c));
      case 'template_type': case 'template_function': case 'template_method': case 'dependent_name': return this.path(field(n, 'name') ?? n.c[0]);
      case 'destructor_name': return [this.text(n).replace(/\s/g, '')];
      case 'operator_name': return [this.text(n).replace(/\s+/g, ' ').replace(/ (?=\W)/g, '')];
      case 'operator_cast': return [`operator ${this.type(field(n, 'type'))?.path.at(-1) ?? ''}`.trim()];
      case 'template_argument_list': case 'decltype': return [];
      default: return [this.text(n)];
    }
  }

  private type(n: N | undefined): CType | null {
    if (!n) return null;
    switch (n.t) {
      case 'type_identifier': case 'primitive_type': return { path: [this.text(n)], args: [] };
      case 'sized_type_specifier': return { path: ['int'], args: [] };
      case 'template_type': return { path: this.path(n), args: this.typeArgs(n) };
      case 'qualified_identifier': {
        let last: N = n;
        while (last.t === 'qualified_identifier' && field(last, 'name')) last = field(last, 'name')!;
        return { path: this.path(n), args: this.typeArgs(last) };
      }
      case 'type_descriptor': case 'dependent_type': return this.type(field(n, 'type') ?? n.c.find((c) => TYPE_NODES.has(c.t)));
      case 'enum_specifier': case 'class_specifier': case 'struct_specifier': case 'union_specifier': {
        const name = field(n, 'name');
        return name ? { path: this.path(name), args: [] } : null;
      }
      default: return null; // `auto`, `decltype(x)`
    }
  }
  private typeArgs(n: N): (CType | null)[] {
    return (n.t === 'template_type' || n.t === 'template_function' || n.t === 'template_method' ? kid(n, 'template_argument_list')?.c ?? [] : []).map((c) => this.type(c));
  }
  private typeNode(n: N) { return field(n, 'type') ?? n.c.find((c) => c.f === null && TYPE_NODES.has(c.t)); }

  private args(n: N | undefined): number { return n?.c.length ?? 0; }

  private expr(n: N | undefined): CExpr {
    if (!n) return OTHER;
    switch (n.t) {
      case 'identifier': case 'type_identifier': case 'field_identifier': {
        const name = this.text(n);
        if (this.objc && name === 'self') return { k: 'self' };
        if (this.objc && name === 'super') return { k: 'super' };
        return { k: 'name', path: [name], root: false };
      }
      case 'this': return this.src.startsWith('this', n.s) ? { k: 'self' } : OTHER;
      case 'qualified_identifier': return { k: 'name', path: this.path(n), root: this.src.startsWith('::', n.s) };
      case 'template_function': case 'template_type': return { k: 'name', path: this.path(n), root: false };
      case 'primitive_type': return { k: 'typed', type: { path: [this.text(n)], args: [] } };
      case 'field_expression': {
        const of = field(n, 'argument');
        const path = this.path(field(n, 'field'));
        if (!of || !path.length) return OTHER;
        return { k: 'member', of: this.expr(of), name: path.at(-1)!, arrow: this.src.startsWith('->', this.src.slice(of.e).search(/\S/) + of.e), via: path.slice(0, -1) };
      }
      case 'call_expression': {
        const fn = field(n, 'function');
        const given = this.given(n);
        if (given) return given.type ? { k: 'typed', type: given.type } : OTHER;
        return { k: 'call', fn: this.expr(fn), args: this.args(field(n, 'arguments')), ...(field(n, 'arguments')?.c.some((c) => c.t === 'parameter_pack_expansion') && { more: true as const }) };
      }
      case 'parenthesized_expression': case 'cast_expression': {
        const selector = this.objc?.messages.get(n.s);
        if (selector !== undefined) return { k: 'message', to: this.expr(this.receiver(n)), selector };
        if (n.t === 'cast_expression') { const type = this.type(field(n, 'type')); return type ? { k: 'typed', type } : OTHER; }
        return this.expr(n.c[0]);
      }
      case 'comma_expression': return this.expr(n.c.at(-1));
      case 'pointer_expression': return this.src[n.s] === '*' ? { k: 'deref', of: this.expr(n.c[0]) } : this.expr(n.c[0]);
      case 'subscript_expression': return { k: 'element', of: this.expr(field(n, 'argument') ?? n.c[0]) };
      case 'new_expression': case 'compound_literal_expression': { const type = this.type(field(n, 'type')); return type ? { k: 'typed', type } : OTHER; }
      case 'conditional_expression': return this.expr(field(n, 'consequence'));
      case 'assignment_expression': return this.expr(field(n, 'right'));
      case 'co_await_expression': return this.expr(n.c[0]);
      default: return OTHER;
    }
  }
  /** The type `std::make_unique<Till>(3)` makes one of, or `static_cast<Till *>(x)` says `x` is. */
  private given(call: N): { type: CType | null; made: boolean } | null {
    let last = field(call, 'function');
    while (last?.t === 'qualified_identifier') last = field(last, 'name');
    const name = last?.t === 'template_function' ? this.path(last).at(-1)! : '';
    return MAKERS.has(name) || CASTS.has(name) ? { type: this.typeArgs(last!)[0] ?? null, made: MAKERS.has(name) } : null;
  }
  /** What a message is sent to: the first of `(till , 3)`. */
  private receiver(n: N): N | undefined {
    let at = n.t === 'cast_expression' ? field(n, 'type') : n.c[0];
    while (at?.t === 'comma_expression') at = field(at, 'left') ?? at.c[0];
    return at?.t === 'type_descriptor' ? field(at, 'type') : at;
  }

  // -------------------------------------------------------------- declarations

  private scope(parent: CScope | null, more: Partial<CScope> = {}): CScope {
    return { parent, locals: new Map(), path: parent?.path ?? [], owner: parent?.owner ?? null, onClass: parent?.onClass ?? false, generics: null, types: null, ...more };
  }
  private bind(scope: CScope, name: string, at: number, type: CType | null, init: CExpr | null = null) {
    const list = scope.locals.get(name) ?? [];
    list.push({ at, type, init });
    scope.locals.set(name, list);
  }

  private symbol(n: { s: number; e: number }, base: string, kind: SymbolKind, parent: CSymbol | null, bodyAt: number, exported: boolean, label: string | null = null): CSymbol {
    const s: CSymbol = {
      name: base, base, label, kind, exported, parent, start: n.s, end: n.e, fn: null,
      sigHash: hashText(squash(this.src.slice(n.s, bodyAt))), bodyHash: hashText(squash(this.src.slice(bodyAt, n.e))),
    };
    this.out.symbols.push(s);
    return s;
  }

  /** Down through `*`, `&` and brackets to the name being declared, and the function's parameters when it is one. */
  private declared(n: N | undefined): { name: N | null; fn: N | null; init: N | undefined; isPointer: boolean } {
    let fn: N | null = null;
    let init: N | undefined;
    let isPointer = false;
    for (let at = n; at; ) {
      if (NAMES.has(at.t)) return { name: at, fn: fn ?? (at.t === 'operator_cast' ? kid(at, 'abstract_function_declarator') ?? null : null), init, isPointer };
      if (at.t === 'pointer_declarator' || at.t === 'reference_declarator' || at.t === 'array_declarator') isPointer = true;
      if (at.t === 'init_declarator') init = field(at, 'value');
      const inner: N | undefined = field(at, 'declarator') ?? at.c.find((c) => DECLARATORS.has(c.t) || NAMES.has(c.t));
      if (at.t === 'function_declarator') {
        if (inner?.t === 'parenthesized_declarator' && inner.c.some((c) => c.t === 'pointer_declarator')) { fn = null; isPointer = true; } // `void (*done)(int)`
        else fn = at;
      }
      at = inner;
    }
    return { name: null, fn, init, isPointer };
  }

  private params(fn: N | null, scope: CScope | null): { min: number; max: number; types: string[] } {
    const list = fn && (field(fn, 'parameters') ?? kid(fn, 'parameter_list'));
    const out = { min: 0, max: 0, types: [] as string[] };
    for (const p of list?.c ?? []) {
      if (p.t === 'identifier') { out.min++; out.max++; continue; } // C before 1989
      if (!p.t.endsWith('parameter_declaration')) continue;
      const type = this.type(this.typeNode(p));
      const { name } = this.declared(p.c.find((c) => c.f === 'declarator'));
      if (!name && list!.c.length === 1 && type?.path[0] === 'void' && !p.c.some((c) => c.f === 'declarator')) return out;
      if (p.t === 'variadic_parameter_declaration') out.max = Infinity;
      else { out.max++; if (p.t !== 'optional_parameter_declaration') out.min++; }
      out.types.push(`${type?.path.at(-1) ?? 'auto'}${/&&/.test(this.src.slice(p.s, name?.s ?? p.e)) ? '&&' : ''}`);
      if (name && scope) this.bind(scope, this.text(name), p.s, type);
    }
    if (list && /\.\.\.\s*\)$/.test(this.src.slice(list.s, list.e))) out.max = Infinity;
    return out;
  }

  private decls(list: readonly N[], at: Place) { for (const c of list) this.decl(c, at); }

  /** A declaration in a file, a namespace or a class. Anything else is code. */
  private decl(n: N, at: Place): void {
    switch (n.t) {
      case 'namespace_definition': {
        const name = this.path(field(n, 'name'));
        for (const x of name) this.namespaces.add(x);
        const inner: Place = { ...at, internal: at.internal || !name.length, scope: this.scope(at.scope, { path: [...at.scope.path, ...name] }) };
        return this.decls(field(n, 'body')?.c ?? [], inner);
      }
      case 'linkage_specification': { const body = field(n, 'body'); return this.decls(body?.t === 'declaration_list' ? body.c : body ? [body] : [], at); }
      case 'template_declaration': {
        const names = (field(n, 'parameters')?.c ?? []).flatMap((p) => { const id = field(p, 'name') ?? p.c.findLast((c) => c.t === 'type_identifier' || c.t === 'identifier'); return id && !p.t.startsWith('parameter') ? [this.text(id)] : []; });
        const outer = this.outer;
        this.outer ??= n;
        this.decls(n.c.filter((c) => c.f !== 'parameters'), { ...at, scope: this.scope(at.scope, { generics: new Set(names) }) });
        this.outer = outer;
        return;
      }
      case 'preproc_if': case 'preproc_ifdef': case 'preproc_else': case 'preproc_elif': case 'preproc_elifdef': case 'declaration_list': case 'ERROR':
        return this.decls(n.c.filter((c) => c.f !== 'name' && c.f !== 'condition'), at);
      case 'class_specifier': case 'struct_specifier': case 'union_specifier': this.classDecl(n, at, null); return;
      case 'enum_specifier': this.enumDecl(n, at, null); return;
      case 'using_declaration': {
        const path = this.path(n.c[0]);
        if (/^using\s+namespace\b/.test(this.text(n))) { this.out.using.push(path); for (const x of path) this.namespaces.add(x); }
        else if (path.length) this.out.aliases.push({ key: [...at.scope.path, path.at(-1)!].join('::'), to: { path, args: [] }, scope: at.scope });
        return;
      }
      case 'namespace_alias_definition': {
        const [name, to] = [field(n, 'name'), n.c.find((c) => c.f !== 'name')];
        if (name && to) this.out.aliases.push({ key: [...at.scope.path, this.text(name)].join('::'), to: { path: this.path(to), args: [] }, scope: at.scope });
        return;
      }
      case 'alias_declaration': return this.aliasDecl(n, field(n, 'name'), field(n, 'type'), at);
      case 'type_definition': {
        const type = field(n, 'type');
        const names = n.c.filter((c) => c.f === 'declarator').map((c) => this.declared(c).name).filter((x) => x !== null);
        const first = names[0] ? this.text(names[0]) : null;
        if (type && CLASS_NODES.has(type.t) && field(type, 'body')) this.classDecl(type, at, first, n);
        else if (type?.t === 'enum_specifier' && field(type, 'body')) this.enumDecl(type, at, first, n);
        for (const name of names) if (!type || field(type, 'name') || !field(type, 'body')) this.aliasDecl(n, name, type, at);
        return;
      }
      case 'function_definition': { if (!kid(n, 'delete_method_clause')) this.functionDecl(n, null, at); return; }
      case 'friend_declaration': {
        // A function written as a friend is the namespace's, though it is written in the class.
        const fn = kid(n, 'function_definition');
        if (fn && at.cls) this.functionDecl(fn, null, { ...at, scope: at.cls.scope, names: at.names.slice(0, -1), cls: null });
        return;
      }
      case 'expression_statement': {
        const made = n.c[0]?.t === 'assignment_expression' && this.src.startsWith('default', field(n.c[0], 'right')?.s) ? field(n.c[0], 'left') : undefined;
        const name = made?.t === 'call_expression' ? field(made, 'function') : undefined;
        if (name?.t !== 'qualified_identifier') return this.code(n, at.parent, at.scope);
        // `Oven::~Oven() = default;` reads as an assignment outside a class.
        const as = (t: string, f: string | null, c: N[]): N => ({ t, f, s: made!.s, e: made!.e, c });
        this.functionDecl({ ...n, c: [as('function_declarator', 'declarator', [{ ...name, f: 'declarator' }, { ...as('parameter_list', 'parameters', []), s: name.e }]), as('default_method_clause', null, [])] }, null, at);
        return;
      }
      case 'declaration': case 'field_declaration': return this.variableDecl(n, at);
      case 'access_specifier': case 'static_assert_declaration': case 'preproc_def': case 'preproc_function_def': case 'preproc_include': case 'preproc_call': case 'attribute_declaration':
        return;
      default: this.code(n, at.parent, at.scope);
    }
  }

  private aliasDecl(n: N, name: N | undefined, type: N | undefined, at: Place) {
    if (!name) return;
    const [own, to] = [this.text(name), this.type(type)];
    if (to?.path.join('::') === own) return; // `typedef struct Till Till;`
    this.symbol(n, [...at.names, own].join('.'), 'type', at.parent, n.e, !at.internal);
    if (to) this.out.aliases.push({ key: [...at.scope.path, own].join('::'), to, scope: at.scope });
  }

  private enumDecl(n: N, at: Place, name: string | null, whole: N = n) {
    const own = field(n, 'name') ? this.text(field(n, 'name')!) : name;
    if (own && field(n, 'body')) this.symbol(whole, [...at.names, own].join('.'), 'type', at.parent, field(n, 'body')!.s, !at.internal);
  }

  /** `named`: what a `typedef` calls a struct that has no name of its own. */
  private classDecl(n: N, at: Place, named: string | null, whole: N = n): CClass | null {
    const body = field(n, 'body');
    if (!body) return null; // `class Till;`
    const ivars = this.objc?.ivarsAt.get(n.s);
    if (ivars) return null; // read with its class
    const path = field(n, 'name') ? this.path(field(n, 'name')) : named ? [named] : [];
    const names = [...at.names, ...path.filter((x, i) => i === path.length - 1 || !this.namespaces.has(x))];
    const outer = this.outer ?? whole;
    this.outer = null;
    const symbol = path.length ? this.symbol(outer, names.join('.'), 'class', at.parent, body.s, !at.internal) : null;
    const key = [...at.scope.path, ...path];
    const scope = this.scope(at.scope, { path: key, owner: path.length ? key.join('::') : at.scope.owner });
    const cls: CClass = { key: key.join('::'), symbol, kind: 'class', objc: false, bases: [], fields: path.length ? new Map() : at.cls?.fields ?? new Map(), accessors: new Map(), scope: at.scope };
    for (const c of kid(n, 'base_class_clause')?.c ?? []) { const type = TYPE_NODES.has(c.t) ? this.type(c) : null; if (type) cls.bases.push(type); }
    if (path.length) this.out.classes.push(cls);
    this.decls(body.c, { scope, names, parent: symbol ?? at.parent, internal: at.internal, cls });
    return cls;
  }

  /** `int a = 1, *b;`, `Till till(3);`, or a function that is only declared. */
  private variableDecl(n: N, at: Place) {
    const typeNode = this.typeNode(n);
    const outer = this.outer;
    if (typeNode && CLASS_NODES.has(typeNode.t)) this.classDecl(typeNode, at, null);
    else if (typeNode?.t === 'enum_specifier') this.enumDecl(typeNode, at, null);
    this.outer = outer;
    const type = this.type(typeNode);
    for (const d of n.c) {
      if (d.f !== 'declarator' && !DECLARATORS.has(d.t)) continue;
      const { name, fn, init, isPointer } = this.declared(d);
      if (!name) continue;
      if (fn && !init) { this.functionDecl(n, d, at); continue; }
      const own = this.path(name).at(-1)!;
      at.cls?.fields.set(own, type && isPointer ? { ...type, far: true } : type);
      if (at.cls) continue;
      const list = this.scope(at.scope);
      this.making(d, type, at.parent, at.scope);
      if (init) this.code(init, at.parent, list);
    }
    const value = field(n, 'default_value');
    if (value && value.t !== 'number_literal') this.code(value, at.parent, at.scope);
  }

  /** `only`: the declarator, when this only declares it. */
  private functionDecl(n: N, only: N | null, at: Place): void {
    if (this.objc?.methodAt.has(n.s)) return; // read with its class
    const { name, fn } = this.declared(only ?? field(n, 'declarator'));
    const body = only ? undefined : field(n, 'body');
    if (!name || !fn) { if (body) this.code(body, at.parent, this.scope(at.scope)); return; }
    const outer = this.outer ?? n;
    this.outer = null;
    const path = this.path(name);
    const own = path.pop()!;
    // `bakery::Oven::bake` in a file that opens `bakery` is `Oven.bake`; a namespace the file doesn't name is told by its case.
    const quals = path.filter((x, i) => !this.namespaces.has(x) && !(i < path.length - 1 && /^[a-z]/.test(x) && !this.out.classes.some((c) => c.key.split('::').at(-1) === x)));
    const names = [...at.names, ...quals, own];
    const inits = kid(n, 'field_initializer_list');
    const bodyAt = Math.min(inits?.s ?? n.e, body?.s ?? n.e);
    const words = this.src.slice(n.s, name.s);
    const isStatic = /\bstatic\b/.test(words);
    const method = !!at.cls || quals.length > 0;
    const full = [...at.scope.path, ...path];
    const owner = method ? full.join('::') : null;
    const inner = this.scope(at.scope, { path: full, owner, onClass: false });
    const { min, max, types } = this.params(fn, inner);
    const tail = this.src.slice(fn.e - 1 > n.e ? n.e : (field(fn, 'parameters')?.e ?? fn.e), bodyAt);
    const label = `(${types.join(',')})`;
    // `TEST(Oven, Bakes) { … }`: a macro that makes a function, named by what it is given.
    const macro = !!body && !this.typeNode(n) && !method && /^[A-Z][A-Z0-9_]+$/.test(own);
    const internal = !at.cls && (at.internal || isStatic);
    const symbol = this.symbol(outer, names.join('.') + (macro ? label : ''), method ? 'method' : 'function', at.parent, bodyAt, !internal, macro ? null : label);
    const made: CFunction = {
      name: own, key: [...full, own].join('::'), owner, symbol, min, max, signature: `${label}${/\)\s*const\b|^\s*const\b/.test(tail) ? ' const' : ''}`,
      returns: this.type(field(kid(fn, 'trailing_return_type') ?? fn, 'type') ?? kid(fn, 'trailing_return_type')?.c[0]) ?? this.type(this.typeNode(n)),
      scope: inner, hasBody: !!body || /=\s*default\b/.test(tail) || !!kid(n, 'default_method_clause'), internal,
      virtual: /\bvirtual\b/.test(words) || /\b(?:override|final)\b/.test(tail), pure: !body && /=\s*0\s*$/.test(this.src.slice(name.e, n.e).replace(/;?\s*$/, '')), onClass: !!at.cls && isStatic,
      shader: !!body && !method && RUNS.test(words),
    };
    symbol.fn = made;
    this.out.functions.push(made);
    if (body && /^(?:main|wmain|WinMain|wWinMain)$/.test(own) && !method) this.out.main = symbol;
    for (const i of inits?.c ?? []) {
      const of = i.c[0];
      const args = i.c.find((c) => c.t === 'argument_list' || c.t === 'initializer_list');
      if (of && NAMES.has(of.t) || of?.t === 'template_type') this.out.sites.push({ at: i.s, from: symbol, expr: { k: 'call', fn: { k: 'name', path: this.path(of), root: false }, args: this.args(args) }, scope: inner, what: 'make' });
      if (args) this.code(args, symbol, inner);
    }
    if (body) this.code(body, symbol, inner);
  }

  // -------------------------------------------------------------- Objective-C

  /** A class, extension, category or protocol, with what it declares. Its methods' code was left in the tree as functions. */
  private objcClasses(functions: Map<number, N>, ivars: Map<number, N>) {
    const all = this.objc!.classes;
    const root = this.root;
    const symbols = new Map<ObjcClass, CSymbol | null>();
    const main = (c: ObjcClass) => all.find((x) => x.name === c.name && x.what === 'implementation' && !x.category) ?? all.find((x) => x.name === c.name && x.what === 'interface' && x.category === null);
    const symbolOf = (c: ObjcClass): CSymbol | null => {
      if (symbols.has(c)) return symbols.get(c)!;
      // An interface or extension beside its implementation is part of it: the implementation is what a box points at.
      const beside = c.what === 'interface' ? (c.category ? all.find((x) => x.what === 'implementation' && x.name === c.name && x.category === c.category) : main(c)) : undefined;
      const s = beside && beside !== c ? symbolOf(beside) : this.symbol({ s: c.start, e: c.end }, c.name, c.what === 'protocol' ? 'type' : 'class', null, c.bodyAt, true, c.category ? `(${c.category})` : c.what === 'protocol' ? '(protocol)' : null);
      symbols.set(c, s);
      return s;
    };
    // Implementations first, so that they have the plain name.
    const order = [...all].sort((a, b) => Number(!!a.category) - Number(!!b.category) || Number(a.what !== 'implementation') - Number(b.what !== 'implementation') || a.start - b.start);
    for (const c of order) {
      const parent = symbolOf(c);
      const protocol = c.what === 'protocol';
      const key = protocol ? `@${c.name}` : c.name;
      const scope = this.scope(root, { owner: key });
      const cls: CClass = {
        key, symbol: c.category === null && parent?.start === c.start ? parent : null, kind: protocol ? 'protocol' : 'class', objc: true, fields: new Map(), accessors: new Map(), scope: root,
        bases: [...(c.superclass ? [{ path: [c.superclass], args: [] }] : []), ...c.protocols.map((p) => ({ path: ['id'], args: [{ path: [p], args: [] }] }))],
      };
      this.out.classes.push(cls);
      const held = ivars.get(c.start) && field(ivars.get(c.start)!, 'body');
      if (held) this.decls(held.c, { scope, names: [c.name], parent, internal: false, cls });
      for (const p of c.properties) {
        const type = typeText(p.type);
        cls.fields.set(p.name, type);
        cls.fields.set(`_${p.name}`, type);
        cls.accessors.set(p.name, { read: p.getter, write: p.setter });
        this.symbol({ s: p.start, e: p.end }, `${c.name}.${p.name}`, 'property', parent, p.end, true);
      }
      for (const m of c.methods) this.objcMethod(c, m, parent, scope, key, functions.get(m.start));
    }
  }

  private objcMethod(c: ObjcClass, m: ObjcMethod, parent: CSymbol | null, scope: CScope, owner: string, code: N | undefined) {
    const inner = this.scope(scope, { onClass: m.onClass });
    const symbol = this.symbol({ s: m.start, e: m.end }, `${c.name}.${m.selector}`, 'method', parent, m.bodyAt ?? m.end, true, m.onClass ? '(class)' : null);
    for (const p of m.params) if (p.name) this.bind(inner, p.name, m.start, typeText(p.type));
    const made: CFunction = {
      name: m.selector, key: `${owner}::${m.selector}`, owner, symbol, min: m.params.length, max: m.params.length, signature: m.onClass ? '+' : '-',
      returns: typeText(m.returns), scope: inner, hasBody: m.bodyAt !== null, internal: false, virtual: c.what === 'protocol', pure: c.what === 'protocol', onClass: m.onClass, shader: false,
    };
    symbol.fn = made;
    this.out.functions.push(made);
    const body = code && field(code, 'body');
    if (body) this.code(body, symbol, inner);
  }

  // -------------------------------------------------------------- code

  private site(n: N, from: CSymbol | null, scope: CScope, what: CSite['what'], expr = this.expr(n)) { this.out.sites.push({ at: n.s, from, expr, scope, what }); }

  /** `Till till(3);` makes one; `Till *till;` doesn't. */
  private making(d: N, type: CType | null, from: CSymbol | null, scope: CScope) {
    if (!type) return;
    const { init, isPointer, fn } = this.declared(d);
    if (isPointer || (init && init.t !== 'argument_list' && init.t !== 'initializer_list')) return;
    this.site(d, from, scope, 'make', { k: 'call', fn: { k: 'typed', type }, args: init ? this.args(init) : fn ? this.args(field(fn, 'parameters')) : 0 });
  }

  private localDecl(n: N, from: CSymbol | null, scope: CScope) {
    const typeNode = this.typeNode(n);
    if (typeNode && CLASS_NODES.has(typeNode.t) && field(typeNode, 'body')) this.classDecl(typeNode, { scope, names: [], parent: from, internal: true, cls: null }, null);
    const type = this.type(typeNode);
    for (const d of n.c) {
      if (d.f !== 'declarator' && !DECLARATORS.has(d.t)) continue;
      const { name, fn, init = field(n, 'value') } = this.declared(d); // or `if (Till *till = next())`
      if (init) this.code(init, from, scope);
      if (d.t === 'structured_binding_declarator' || !name) { for (const x of d.c) if (x.t === 'identifier') this.bind(scope, this.text(x), d.s, null); continue; }
      // `int weigh(int);` inside a function declares one; `Till till(other);` is a variable, and reads the same.
      if (fn && !init && (field(fn, 'parameters')?.c ?? []).some((p) => p.c.some((x) => x.f === 'declarator') || p.c.some((x) => x.t === 'primitive_type'))) continue;
      this.bind(scope, this.text(name), d.s, type, type || !init ? null : this.expr(init.t === 'argument_list' || init.t === 'initializer_list' ? init.c[0] : init));
      this.making(d, type, from, scope);
      for (const p of fn && !init ? field(fn, 'parameters')?.c ?? [] : []) for (const x of p.c) if (x.t === 'type_identifier') this.site(x, from, scope, 'ref');
    }
  }

  private code(n: N, from: CSymbol | null, scope: CScope): void {
    const each = (list: readonly N[], inner = scope) => { for (const c of list) this.code(c, from, inner); };
    switch (n.t) {
      case 'compound_statement': case 'if_statement': case 'while_statement': case 'for_statement': case 'switch_statement': case 'case_statement': case 'do_statement':
        return each(n.c, this.scope(scope));
      case 'declaration': return this.localDecl(n, from, scope);
      case 'for_range_loop': {
        const inner = this.scope(scope);
        const right = field(n, 'right');
        if (right) this.code(right, from, scope);
        const type = this.type(this.typeNode(n));
        const d = field(n, 'declarator');
        const { name } = this.declared(d);
        if (name) this.bind(inner, this.text(name), n.s, type, type ? null : { k: 'element', of: this.expr(right) });
        const body = field(n, 'body');
        if (body) this.code(body, from, inner);
        return;
      }
      case 'catch_clause': {
        const inner = this.scope(scope);
        this.params(n, inner);
        return each(n.c.filter((c) => c.f === 'body'), inner);
      }
      case 'lambda_expression': {
        const inner = this.scope(scope);
        const fn = field(n, 'declarator');
        if (fn) this.params(fn, inner);
        each(kid(n, 'lambda_capture_specifier')?.c.filter((c) => c.t === 'lambda_capture_initializer') ?? []);
        const body = field(n, 'body');
        if (body) this.code(body, from, inner);
        return;
      }
      case 'call_expression': {
        const fn = field(n, 'function');
        const given = this.given(n);
        if (!given) this.site(n, from, scope, 'call');
        else if (given.made && given.type) this.site(n, from, scope, 'make', { k: 'call', fn: { k: 'typed', type: given.type }, args: this.args(field(n, 'arguments')) });
        if (fn?.t === 'field_expression') each(fn.c.filter((c) => c.f === 'argument'));
        else if (fn && !NAMES.has(fn.t)) this.code(fn, from, scope);
        return each(field(n, 'arguments')?.c ?? []);
      }
      case 'new_expression': {
        const made = this.expr(n);
        const args = field(n, 'arguments');
        if (made.k === 'typed') this.site(n, from, scope, 'make', { k: 'call', fn: made, args: this.args(args) });
        return each(args?.c ?? []);
      }
      case 'compound_literal_expression': {
        const made = this.expr(n);
        const value = field(n, 'value');
        if (made.k === 'typed') this.site(n, from, scope, 'make', { k: 'call', fn: made, args: this.args(value) });
        return each(value?.c ?? []);
      }
      case 'parenthesized_expression': case 'cast_expression':
        if (this.objc?.messages.has(n.s)) { this.site(n, from, scope, 'call'); const to = this.receiver(n); return each(n.c.flatMap((c) => this.flat(c)).filter((c) => c !== to || !NAMES.has(c.t))); }
        return each(n.c.filter((c) => c.t !== 'type_descriptor'));
      case 'assignment_expression': {
        const left = field(n, 'left');
        if (this.objc && left?.t === 'field_expression' && this.src[n.e] !== undefined) {
          this.site(left, from, scope, 'write');
          each(left.c.filter((c) => c.f === 'argument'));
          return each(n.c.filter((c) => c !== left));
        }
        return each(n.c);
      }
      case 'field_expression':
        if (this.objc) this.site(n, from, scope, 'read');
        return each(n.c.filter((c) => c.f === 'argument'));
      case 'number_literal': {
        const selector = this.objc?.selectors.get(n.s);
        if (selector) this.site(n, from, scope, 'ref', { k: 'message', to: { k: 'self' }, selector });
        return;
      }
      case 'identifier': case 'qualified_identifier': {
        const e = this.expr(n);
        if (e.k === 'name' && (e.path.length > 1 || !this.isLocal(scope, e.path[0]!))) this.site(n, from, scope, 'ref', e);
        return;
      }
      case 'string_literal': case 'raw_string_literal': case 'concatenated_string': {
        const text = this.text(n).replace(/"\s*@?"/g, '').replace(/^@?(?:u8|[LuUR])*"/, '');
        if (this.usesMetal) {
          const name = /^([A-Za-z_]\w*)"$/.exec(text)?.[1];
          if (name) this.out.names.push({ text: name, from });
          else if (holdsMetal(text)) {
            const raw = /^(?:u8|[LuU])?R"([^(]*)\(/.exec(this.text(n));
            this.out.shaders.push(raw ? { start: n.s + raw[0].length, end: n.e - raw[1]!.length - 2, raw: true } : { start: n.s, end: n.e, raw: false });
          }
        }
        if (/\b(?:INSERT|UPDATE|DELETE|MERGE|REPLACE|SELECT|WITH)\b/.test(text)) this.out.strings.push({ text, from });
        return;
      }
      case 'alias_declaration': { const name = field(n, 'name'); if (name) (scope.types ??= new Map()).set(this.text(name), this.type(field(n, 'type'))); return; }
      case 'type_definition': {
        const type = field(n, 'type');
        for (const c of n.c) { const name = c.f === 'declarator' && this.declared(c).name; if (name) (scope.types ??= new Map()).set(this.text(name), this.type(type)); }
        return;
      }
      case 'function_definition': case 'class_specifier': case 'struct_specifier': case 'using_declaration':
        return this.decl(n, { scope, names: [], parent: from, internal: true, cls: null });
      case 'type_descriptor': case 'template_argument_list': case 'field_identifier': case 'type_identifier': case 'statement_identifier': case 'preproc_def': case 'preproc_function_def': case 'preproc_include': case 'preproc_call':
        return;
      case 'preproc_ifdef': case 'preproc_if': case 'preproc_elif': return each(n.c.filter((c) => c.f !== 'name' && c.f !== 'condition'));
      default: each(n.c);
    }
  }
  private flat(n: N): N[] { return n.t === 'comma_expression' ? n.c.flatMap((c) => this.flat(c)) : n.t === 'type_descriptor' ? n.c : [n]; }
  private isLocal(scope: CScope, name: string) { for (let s: CScope | null = scope; s; s = s.parent) if (s.locals.has(name)) return true; return false; }

  // -------------------------------------------------------------- the file

  private root: CScope = this.scope(null);

  read(tree: N): CFile {
    for (const m of this.src.matchAll(/^[ \t]*#[ \t]*(?:include|import|include_next)[ \t]*(?:"([^"\n]+)"|<([^>\n]+)>)/gm)) this.out.includes.push({ path: (m[1] ?? m[2])!, angled: m[2] !== undefined });
    // Names of namespaces are needed to read what comes before them too.
    for (const m of this.src.matchAll(/\bnamespace\s+([A-Za-z_][\w:]*)\s*[{;=]/g)) for (const x of m[1]!.split('::')) this.namespaces.add(x);
    this.decls(tree.c, { scope: this.root, names: [], parent: null, internal: false, cls: null });
    if (this.objc) {
      const functions = new Map<number, N>();
      const ivars = new Map<number, N>();
      const visit = (n: N) => {
        if (n.t === 'function_definition' && this.objc!.methodAt.has(n.s)) { functions.set(n.s, n); return; }
        if (CLASS_NODES.has(n.t) && this.objc!.ivarsAt.has(n.s)) { ivars.set(n.s, n); return; }
        n.c.forEach(visit);
      };
      visit(tree);
      this.objcClasses(functions, ivars);
    }
    // A type can be named one way on each side of an `#if`, and only one side may have been read.
    const said = new Map<string, CType[]>();
    for (const m of this.src.matchAll(/\busing\s+(\w+)\s*=([^;]+);/g)) { const to = typeText(m[2]!); if (to) said.set(m[1]!, [...said.get(m[1]!) ?? [], to]); }
    for (const a of [...this.out.aliases]) {
      for (const to of said.get(a.key.split('::').at(-1)!) ?? []) if (to.path.join('::') !== a.to.path.join('::')) this.out.aliases.push({ ...a, to });
    }
    this.together();
    this.number();
    return this.out;
  }

  /** A function declared and written in one file is one symbol: the written one. */
  private together() {
    const written = new Map<string, CFunction>();
    const id = (f: CFunction) => `${f.key}\u0000${f.signature}`;
    for (const f of this.out.functions) if (f.hasBody && !written.has(id(f))) written.set(id(f), f);
    const gone = new Set<CSymbol>();
    this.out.functions = this.out.functions.filter((f) => {
      const body = written.get(id(f));
      if (f.hasBody || !body) return true;
      body.virtual ||= f.virtual;
      body.onClass ||= f.onClass;
      body.internal ||= f.internal;
      if (f.min < body.min) body.min = f.min; // defaults are written on the declaration
      if (f.symbol.parent && !body.symbol.parent) body.symbol.parent = f.symbol.parent;
      gone.add(f.symbol);
      return false;
    });
    // Declared more than once (both sides of an `#if`, or again for its attributes): once is enough.
    const seen = new Set<string>();
    this.out.functions = this.out.functions.filter((f) => {
      if (f.hasBody) return true;
      if (seen.has(id(f))) { gone.add(f.symbol); return false; }
      seen.add(id(f));
      return true;
    });
    if (gone.size) this.out.symbols = this.out.symbols.filter((s) => !gone.has(s));
  }

  /** Tells apart symbols of one name: what has code comes first, then each says its parameters, then `~2`. */
  private number() {
    const taken = new Set<string>();
    const first = (s: CSymbol) => (s.fn ? s.fn.hasBody && !s.fn.onClass : true);
    this.out.symbols.sort((a, b) => a.start - b.start || b.end - a.end);
    for (const s of [...this.out.symbols.filter(first), ...this.out.symbols.filter((s) => !first(s))]) {
      let name = s.base;
      if (taken.has(name) && s.label) name = s.base + s.label;
      for (let n = 2, stem = name; taken.has(name); n++) name = `${stem}~${n}`;
      taken.add(name);
      s.name = name;
    }
  }
}

// ---------------------------------------------------------------- kept by content

/** Read files by content hash, oldest dropped first. A check reads what a file includes, and most of it hasn't changed. */
const seen = new Map<string, CFile>();
const KEEP = 6000;
const NOTHING: CFile = { parsed: false, objc: false, includes: [], modules: [], symbols: [], functions: [], classes: [], aliases: [], using: [], sites: [], strings: [], shaders: [], names: [], main: null };

/** Whether a file is Metal through and through, by its name or, for a header, by what is in it. */
export const isShaderFile = (path: string, source: string) => isMetal(path) || (isHeader(path) && isMetalHeader(source));

export function readC(path: string, source: string, parser: Parser, hash = hashText(source)): CFile {
  const isShader = isShaderFile(path, source);
  const isObjc = /\.mm?$/i.test(path) || (isHeader(path) && looksObjc(source));
  const isCpp = isShader || /\.mm$/i.test(path) || !/\.[cmh]$/i.test(path) || (/\.h$/i.test(path) && CPP_MARKS.test(source));
  const id = `${hash}:${isObjc}:${isCpp}:${isShader}`;
  const hit = seen.get(id);
  if (hit) return hit;
  let file = NOTHING;
  /** How much of `text` can't be read, and what the rest says. */
  const attempt = (text: string): { unread: number; read: () => CFile } | null => {
    const objc = isObjc ? readObjc(text) : null;
    const plain = objc?.text ?? text;
    const tree = parser.parse(isCpp ? plain : plain.replace(CPP_WORDS, (w) => w[0]!.toUpperCase() + w.slice(1)));
    if (!tree) return null;
    try {
      const { root, unread } = copyTree(tree);
      return { unread, read: () => new Reader(source, objc).read(root) };
    } finally {
      tree.delete();
    }
  };
  if (source.length <= MAX_SIZE) {
    try {
      const text = plainDeclarations(plainEntries(isShader ? plainSpaces(source) : source));
      let best = attempt(text);
      if (best?.unread) {
        const again = attempt(readable(text));
        if (again && again.unread < best.unread) best = again;
      }
      if (best) {
        file = best.read();
        file.parsed = !best.unread;
      }
    } catch (err) {
      if (!(err instanceof RangeError)) throw err; // nested deeper than the stack: generated code
    }
  }
  seen.set(id, file);
  if (seen.size > KEEP) seen.delete(seen.keys().next().value!);
  return file;
}
