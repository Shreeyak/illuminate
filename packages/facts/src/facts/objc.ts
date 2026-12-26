// Objective-C, made readable for the C++ grammar. No grammar reads Objective-C++ (`.mm`), where a C++ call sits inside a
// message that sits inside a C++ lambda; but what Objective-C adds to C and C++ is small and marked: `@…`, methods that
// start with `-` or `+`, `[receiver message]` and `^{ blocks }`. This finds those, says what they are, and puts
// something as long in their place that C++ has too (`[till ring:3]` → `(till , 3)`), so every offset stays right.
// Names and hashes come from the source itself.

export type ObjcParam = { type: string | null; name: string };
export type ObjcMethod = {
  /** `bake:with:` */
  selector: string;
  /** A `+` method, called on the class itself. */
  onClass: boolean;
  returns: string | null;
  params: ObjcParam[];
  start: number;
  end: number;
  /** Where its code starts, or null for a declaration. */
  bodyAt: number | null;
};
export type ObjcProperty = { name: string; type: string; start: number; end: number; /** The methods that read and set it. */ getter: string; setter: string; onClass: boolean };
export type ObjcClass = {
  what: 'interface' | 'implementation' | 'protocol';
  name: string;
  /** The name in parentheses: '' for a class extension, null when there are none. */
  category: string | null;
  superclass: string | null;
  protocols: string[];
  methods: ObjcMethod[];
  properties: ObjcProperty[];
  start: number;
  /** Where what it holds starts. */
  bodyAt: number;
  end: number;
};
export type ObjcFile = {
  /** The source with what is only Objective-C swapped for C++ as long. */
  text: string;
  classes: ObjcClass[];
  modules: string[];
  /** Selectors of the messages, by where the `(` that stands for the `[` is. */
  messages: Map<number, string>;
  /** `@selector(…)`, by where it starts. */
  selectors: Map<number, string>;
  /** Where the body of each method starts, as a function in `text`, and the instance variables of a class, as a struct. */
  methodAt: Map<number, { cls: ObjcClass; method: ObjcMethod }>;
  ivarsAt: Map<number, ObjcClass>;
};

type Token = { k: 'id' | 'num' | 'str' | 'p'; s: number; e: number; t: string };

const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\bR"([^()\\\s"]*)\([\s\S]*?\)\1"|^[ \t]*#(?:[^\n\\]|\\[\s\S])*|(?:u8|[LuUR])?"(?:[^"\\\n]|\\[\s\S])*"|(?:[LuU])?'(?:[^'\\\n]|\\.)*'|[A-Za-z_$][\w$]*|\d[\w.']*|::|->|[^\s\w]/gm;
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
/** Words that come before a value and aren't one. */
const NOT_VALUE = new Set(['return', 'case', 'else', 'do', 'in', 'sizeof', 'new', 'delete', 'throw', 'co_await', 'co_return', 'co_yield', 'typeof', 'goto']);

export const looksObjc = (source: string) => /^\s*@(?:interface|implementation|protocol|class|import|end)\b/m.test(source);

export function readObjc(source: string): ObjcFile {
  const tokens: Token[] = [];
  for (const m of source.matchAll(TOKEN)) {
    const t = m[0];
    if (/^(?:\/\/|\/\*|[ \t]*#)/.test(t)) continue;
    const k = /^[A-Za-z_$][\w$]*$/.test(t) ? 'id' : /["']$/.test(t) && t.length > 1 ? 'str' : /^\d/.test(t) ? 'num' : 'p';
    tokens.push({ k, s: m.index, e: m.index + t.length, t });
  }
  /** For each opening bracket, its closing one (the last token when it has none). */
  const close = new Map<number, number>();
  const stack: number[] = [];
  tokens.forEach((t, i) => {
    if (t.k !== 'p') return;
    if (OPEN[t.t]) stack.push(i);
    else if (t.t === ')' || t.t === ']' || t.t === '}') {
      const at = stack.findLastIndex((o) => OPEN[tokens[o]!.t] === t.t);
      if (at >= 0) { close.set(stack[at]!, i); stack.length = at; }
    }
  });
  const last = tokens.length - 1;
  const closeOf = (i: number) => close.get(i) ?? last;

  const out: ObjcFile = { text: '', classes: [], modules: [], messages: new Map(), selectors: new Map(), methodAt: new Map(), ivarsAt: new Map() };
  const edits: { s: number; e: number; t: string }[] = [];
  /** Puts `text` in place of what is from `s` to `e`, filled up with spaces. */
  const put = (s: number, e: number, text = '') => { if (e > s) edits.push({ s, e, t: text.slice(0, e - s).padEnd(e - s) }); };
  const is = (i: number, t: string) => tokens[i]?.t === t && tokens[i]!.k !== 'str';
  const word = (i: number) => (tokens[i]?.k === 'id' ? tokens[i]!.t : null);
  const slice = (from: number, to: number) => source.slice(tokens[from]!.s, tokens[to]?.s ?? source.length).trim();
  /** The next `what` from `i` on, outside brackets. */
  const find = (i: number, what: string, end = last + 1) => {
    while (i < end && !is(i, what)) i = tokens[i]!.k === 'p' && OPEN[tokens[i]!.t] ? closeOf(i) + 1 : i + 1;
    return Math.min(i, end);
  };
  const endsValue = (i: number) => { const t = tokens[i]; return !!t && (t.k === 'id' ? !NOT_VALUE.has(t.t) : t.k !== 'p' || t.t === ')' || t.t === ']' || t.t === '}'); };

  // -------------------------------------------------------------- code

  /** `[receiver message:argument]`, or false when the bracket is an index, a capture list or an attribute. */
  const message = (open: number): boolean => {
    const shut = closeOf(open);
    if (!is(shut, ']')) return false;
    const pieces: number[] = [];
    let asked = 0;
    let prev = -1; // the last token of the item before
    let beforePrev = -1;
    for (let i = open + 1; i < shut; ) {
      if (is(i, '?')) asked++;
      else if (is(i, ':')) {
        if (asked) asked--;
        else if (word(prev) !== null && endsValue(beforePrev)) pieces.push(prev);
      }
      beforePrev = prev;
      if (tokens[i]!.k === 'p' && OPEN[tokens[i]!.t]) i = closeOf(i);
      prev = i++;
    }
    const unary = !pieces.length && word(prev) !== null && beforePrev > open && endsValue(beforePrev);
    if (!pieces.length && !unary) return false;
    const start = tokens[open]!.s;
    out.messages.set(start, unary ? word(prev)! : pieces.map((p) => `${word(p)}:`).join(''));
    put(start, start + 1, '(');
    put(tokens[shut]!.s, tokens[shut]!.e, ')');
    if (unary) {
      const { s, e } = tokens[prev]!;
      if (e - s > 1) put(s, e, ',0');
      else if (/\s/.test(source[s - 1]!)) { put(s - 1, s, ','); put(s, e, '0'); } else put(s, e);
      code(open + 1, prev);
    } else {
      let from = open + 1;
      for (const p of pieces) {
        code(from, p);
        put(tokens[p]!.s, tokens[p + 1]!.e, ',');
        from = p + 2;
      }
      code(from, shut);
    }
    return true;
  };

  /** `@[…]` and `@{…}` as a call of nothing: `0(…)`. */
  const literal = (at: number) => {
    const open = at + 1;
    const shut = closeOf(open);
    put(tokens[at]!.s, tokens[at]!.e, '0');
    put(tokens[open]!.s, tokens[open]!.e, '(');
    put(tokens[shut]!.s, tokens[shut]!.e, ')');
    if (is(shut - 1, ',')) put(tokens[shut - 1]!.s, tokens[shut - 1]!.e);
    if (is(open, '{')) {
      let asked = 0;
      for (let i = open + 1; i < shut; i = tokens[i]!.k === 'p' && OPEN[tokens[i]!.t] ? closeOf(i) + 1 : i + 1) {
        if (is(i, '?')) asked++;
        else if (is(i, ':')) { if (asked) asked--; else put(tokens[i]!.s, tokens[i]!.e, ','); }
      }
    }
    code(open + 1, shut);
    return shut + 1;
  };

  /** A block literal as a lambda. `^` is one letter short of `[]`: the space before it, or after its brace, makes room. */
  const block = (i: number) => {
    const { s, e } = tokens[i]!;
    let next = i + 1;
    while (next <= last && !is(next, '{') && !is(next, '(') && !is(next, ';')) next++; // its return type
    const params = is(next, '(') ? next : null;
    const body = params === null ? next : closeOf(params) + 1;
    if (!is(body, '{')) return i + 1;
    const upTo = tokens[params ?? body]!.s;
    const roomBefore = /\s/.test(source[s - 1] ?? '') || edits.some((x) => x.e === s && x.t.length > 1);
    if (upTo - s > 1) put(s, upTo, '[]');
    else if (roomBefore) {
      const before = edits.findLast((x) => x.e === s);
      if (before) before.t = `${before.t.slice(0, -1)}[`;
      else put(s - 1, s, '[');
      put(s, e, ']');
    } else if (params !== null) put(s, tokens[body]!.s, '[]');
    else if (/\s/.test(source[e + 1] ?? '')) put(s, e + 2, '[]{');
    else return i + 1;
    return i + 1;
  };

  const at = (i: number): number => {
    const next = i + 1;
    const t = tokens[next];
    const here = tokens[i]!.s;
    if (!t || t.s !== tokens[i]!.e) return next;
    if (t.t === '[' || t.t === '{') return literal(i);
    if (t.k !== 'id' || /^(?:YES|NO|true|false|TRUE|FALSE)$/.test(t.t)) { put(here, here + 1); return next; }
    const args = is(next + 1, '(') ? closeOf(next + 1) : null;
    switch (t.t) {
      case 'selector': case 'protocol': case 'encode': case 'available':
        if (args === null) return next;
        if (t.t === 'selector') out.selectors.set(here, source.slice(tokens[next + 1]!.e, tokens[args]!.s).replace(/\s/g, ''));
        put(here, tokens[args]!.e, '0');
        return args + 1;
      case 'catch': case 'synchronized':
        put(here, args === null ? t.e : tokens[args]!.e);
        return (args ?? next) + 1;
      case 'throw': put(here, here + 1); return next;
      case 'class': case 'import': case 'compatibility_alias': case 'synthesize': case 'dynamic': {
        const end = find(next, ';');
        if (t.t === 'import') out.modules.push(...(/^[\w.]+/.exec(slice(next + 1, end)) ?? []).map((m) => m.split('.')[0]!));
        put(here, tokens[end]?.e ?? source.length);
        return end + 1;
      }
      default: put(here, t.e); return next + 1; // @try, @finally, @autoreleasepool, @public, @optional
    }
  };

  /** Rewrites the tokens from `i` up to `end`. */
  function code(i: number, end: number): void {
    while (i < end) {
      const t = tokens[i]!;
      if (t.t === '@' && t.k === 'p') { i = at(i); continue; }
      if (t.t === '[' && t.k === 'p' && message(i)) { i = closeOf(i) + 1; continue; }
      if (t.t === '^' && t.k === 'p') {
        if (is(i - 1, '(') && (is(i + 1, ')') || (word(i + 1) !== null && is(i + 2, ')')))) put(t.s, t.e, '*'); // `void (^done)(int)`
        else if (!endsValue(i - 1) || is(i - 1, ')')) { i = block(i); continue; }
      }
      if (t.t === 'for' && is(i + 1, '(')) { // `for (Till *till in tills)`
        const within = closeOf(i + 1);
        const each = find(i + 2, 'in', within);
        if (each < within) put(tokens[each]!.s, tokens[each]!.e, ':');
      }
      if (/^(?:__)?typeof(?:__)?$/.test(t.t) && is(i + 1, '(')) { put(t.s, tokens[closeOf(i + 1)]!.e, 'auto'); i = closeOf(i + 1) + 1; continue; }
      i++;
    }
  }

  // -------------------------------------------------------------- declarations

  /** A method from its `-` or `+`: what it is, and the token after its last parameter. */
  const method = (i: number): { m: ObjcMethod; next: number } | null => {
    const m: ObjcMethod = { selector: '', onClass: is(i, '+'), returns: null, params: [], start: tokens[i]!.s, end: 0, bodyAt: null };
    const type = (): string | null => {
      if (!is(i, '(')) return null;
      const shut = closeOf(i);
      const text = source.slice(tokens[i]!.e, tokens[shut]!.s).trim();
      i = shut + 1;
      return text;
    };
    i++;
    m.returns = type();
    for (;;) {
      const name = word(i);
      if (is(name === null ? i : i + 1, ':')) {
        i += name === null ? 1 : 2;
        const of = type();
        m.selector += `${name ?? ''}:`;
        while (word(i) !== null && word(i + 1) !== null && !is(i + 2, ':')) i++; // `__unused name`
        m.params.push({ type: of, name: word(i) ?? '' });
        i++;
      } else {
        if (!m.selector && name !== null) { m.selector = name; i++; }
        break;
      }
    }
    return m.selector ? { m, next: i } : null;
  };

  const property = (i: number, cls: ObjcClass): number => {
    const start = tokens[i]!.s;
    const attributes = is(i + 2, '(') ? i + 2 : null;
    const from = attributes === null ? i + 2 : closeOf(attributes) + 1;
    const end = find(from, ';');
    const said = attributes === null ? '' : slice(attributes, from);
    const text = source.slice(tokens[from]?.s ?? start, tokens[end]?.s ?? source.length).replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ' ');
    const plain = text.replace(/\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b(?:\([^;]*\))?/g, ' ').trim();
    const fn = /\(\s*[\^*]\s*(?:_?_?\w+\s+)?(\w+)\s*\)/.exec(plain);
    const name = fn?.[1] ?? /(\w+)\s*$/.exec(plain)?.[1];
    if (name) {
      cls.properties.push({
        name, type: fn ? '' : plain.slice(0, plain.lastIndexOf(name)).trim(), start, end: tokens[end]?.e ?? source.length,
        getter: /\bgetter\s*=\s*(\w+)/.exec(said)?.[1] ?? name, setter: /\bsetter\s*=\s*(\w+\s*:)/.exec(said)?.[1]!.replace(/\s/g, '') ?? `set${name[0]!.toUpperCase()}${name.slice(1)}:`, onClass: /\bclass\b/.test(said),
      });
    }
    put(start, tokens[end]?.e ?? source.length);
    return end + 1;
  };

  const container = (i: number): number => {
    const what = word(i + 1) as ObjcClass['what'];
    const start = tokens[i]!.s;
    const name = word(i + 2);
    let j = i + 3;
    if (name === null || (what === 'protocol' && (is(j, ';') || is(j, ',')))) { // `@protocol Baker, Seller;`
      const end = find(i + 1, ';');
      put(start, tokens[end]?.e ?? source.length);
      return end + 1;
    }
    const cls: ObjcClass = { what, name, category: null, superclass: null, protocols: [], methods: [], properties: [], start, bodyAt: 0, end: source.length };
    const angles = (): string[] => {
      if (!is(j, '<')) return [];
      const from = j;
      for (let depth = 0; j <= last; j++) { if (is(j, '<')) depth++; else if (is(j, '>') && !--depth) break; }
      const names = slice(from + 1, j).split(',').map((s) => /(\w+)\s*$/.exec(s.trim())?.[1] ?? '').filter(Boolean);
      j++;
      return names;
    };
    let listed = angles(); // a class's type parameters, or what a protocol or class takes on
    if (is(j, '(')) { cls.category = slice(j + 1, closeOf(j)); j = closeOf(j) + 1; listed = []; }
    if (is(j, ':') && word(j + 1) !== null) { cls.superclass = word(j + 1); j += 2; listed = []; angles(); if (is(j, '<')) listed = angles(); }
    // `@interface Tray : NSObject <Baker>`: with one list after the superclass, it is the protocols.
    const upTo = source.slice(start, tokens[j]?.s ?? source.length);
    const lists = [...upTo.matchAll(/<([^<>]*(?:<[^<>]*>[^<>]*)*)>/g)].map((m) => m[1]!.split(',').map((s) => /(\w+)\s*$/.exec(s.trim())?.[1] ?? '').filter(Boolean));
    if (is(j, '<')) lists.push(angles());
    cls.protocols = cls.superclass || cls.category !== null || what === 'protocol' ? lists.at(-1) ?? [] : listed;
    out.classes.push(cls);
    cls.bodyAt = tokens[j]?.s ?? source.length;
    if (is(j, '{')) {
      const shut = closeOf(j);
      put(start, tokens[j]!.s, 'struct');
      out.ivarsAt.set(start, cls);
      code(j + 1, shut);
      const after = tokens[shut]?.e ?? source.length;
      if (/\s/.test(source[after] ?? '')) put(after, after + 1, ';');
      j = shut + 1;
    } else put(start, tokens[j]?.s ?? source.length);

    let fresh = true; // at the start of a declaration
    while (j <= last) {
      if (is(j, '@') && word(j + 1) === 'end') { cls.end = tokens[j + 1]!.e; put(tokens[j]!.s, cls.end); return j + 2; }
      if (is(j, '@') && /^(?:interface|implementation|protocol)$/.test(word(j + 1) ?? '') && !is(j + 2, '(')) { cls.end = tokens[j]!.s; return j; } // its `@end` was lost
      if (is(j, '@') && word(j + 1) === 'property') { j = property(j, cls); continue; }
      const found = fresh && (is(j, '-') || is(j, '+')) ? method(j) : null;
      if (!found) {
        fresh = is(j, ';') || is(j, '}') || (is(j, '@') && /^(?:optional|required)$/.test(word(j + 1) ?? ''));
        if (is(j, '@')) { j = at(j); fresh = true; continue; }
        const end = tokens[j]!.k === 'p' && OPEN[tokens[j]!.t] ? closeOf(j) : j;
        if (end > j) fresh = is(end, '}');
        code(j, end + 1);
        j = end + 1;
        continue;
      }
      const { m } = found;
      let k = found.next;
      while (k <= last && !is(k, ';') && !is(k, '{')) k = tokens[k]!.k === 'p' && OPEN[tokens[k]!.t] ? closeOf(k) + 1 : k + 1; // attributes
      if (what === 'implementation' && is(k, ';') && is(k + 1, '{')) k++;
      cls.methods.push(m);
      if (what === 'implementation' && is(k, '{')) {
        const shut = closeOf(k);
        m.bodyAt = tokens[k]!.s;
        m.end = tokens[shut]!.e;
        put(m.start, m.bodyAt, m.bodyAt - m.start > 4 ? 'a a()' : 'a()');
        out.methodAt.set(m.start, { cls, method: m });
        code(k + 1, shut);
        j = shut + 1;
      } else {
        m.end = tokens[k]?.e ?? source.length;
        put(m.start, m.end);
        j = k + 1;
      }
      fresh = true;
    }
    return j;
  };

  for (let i = 0; i <= last; ) {
    if (is(i, '@') && /^(?:interface|implementation|protocol)$/.test(word(i + 1) ?? '') && !is(i + 2, '(')) { i = container(i); continue; }
    const from = i;
    while (i <= last && !(is(i, '@') && /^(?:interface|implementation|protocol)$/.test(word(i + 1) ?? '') && !is(i + 2, '('))) i++;
    code(from, i);
  }

  edits.sort((a, b) => a.s - b.s || b.e - a.e);
  let text = '';
  let done = 0;
  for (const x of edits) {
    if (x.s < done) continue; // inside something already replaced
    text += source.slice(done, x.s) + x.t;
    done = x.e;
  }
  out.text = text + source.slice(done);
  return out;
}
