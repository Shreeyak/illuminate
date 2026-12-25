// Which boxes of a map have an inside worth drawing as a map of its own: decided by the code, never by a model. A box's
// function (the one it names, or the one its first cited line is in) is followed through the calls the code facts
// know of, a couple of calls deep, counting the other functions in the repo it reaches that aren't on the map already
// (small helpers don't count). Enough of them, or a long function of its own (its steps are inside it), and the box can
// open ("Go inside"). An area opens on what its boxes reach together. It is not a claim about the code, so it isn't
// part of `check()`.
import { DEFAULT_IGNORE, listRepoFiles, treeSitterLang, type SymbolFact } from '@illuminate/facts';
import { checkEvidence, DEFAULT_LINE_WINDOW, sidesOf, type Side } from './check';
import type { CodeMap, MapNode } from './format';

/** What a box that can open reaches: how many functions, and the first few of them (`file#name`). */
export type Inside = { reach: number; functions: string[]; lines: number };

export type OpenableOptions = {
  /** How many functions not already on the map it must reach (default 3). */
  min?: number;
  /** How many calls deep to follow (default 2). */
  depth?: number;
  /** A function counts only if it is at least this many lines long (default 5): small helpers aren't steps. */
  lines?: number;
  /** A box whose own function is at least this long can open whatever it calls (default 40): its steps are inside it. */
  long?: number;
};

const fileOf = (symbol: string) => symbol.slice(0, symbol.indexOf('#'));
/** `outer.inner` belongs to `outer`, as the checker reads it. */
const within = (id: string, symbol: string) => id === symbol || id.startsWith(`${symbol}.`);
const isFunction = (s: SymbolFact) => s.kind !== 'property' && s.kind !== 'type';

/** The function a box is about: the one it names, or the innermost one around its first cited line that's found. */
function functionOf(side: Side, node: MapNode): string | null {
  if (node.symbol) return side.facts.bodyOf(node.symbol);
  for (const e of node.evidence) {
    const c = checkEvidence(side.repo, e, DEFAULT_LINE_WINDOW);
    const text = side.repo.text(e.file);
    const facts = side.facts.get(e.file);
    if (!c.ok || c.foundAt === null || text === null || !facts) continue;
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
    const lineOf = (offset: number) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };
    const line = c.foundAt;
    const around = facts.symbols
      .filter(isFunction)
      .map((s) => ({ id: s.id, from: lineOf(s.span.start), to: lineOf(Math.max(s.span.start, s.span.end - 1)) }))
      .filter((s) => s.from <= line && line <= s.to)
      .sort((a, b) => a.to - a.from - (b.to - b.from))[0];
    if (around) return around.id;
  }
  return null;
}

const nameOf = (id: string) => id.slice(id.indexOf('#') + 1).replace(/~\d+$/, '').replace(/\([^)]*\)$/, '');
/** The type an initialiser makes one of: Swift's `Oven.init`, Objective-C's `Oven.initWithRacks:`, C++'s `Oven.Oven`. */
function madeBy(id: string): string | null {
  const [, type, own] = /^(.+)\.([^.]+)$/.exec(nameOf(id)) ?? [];
  return type && own && (/^init(?:$|[A-Z:])/.test(own) || own === type.slice(type.lastIndexOf('.') + 1)) ? type : null;
}

type Reach = { fn: string; reached: string[]; lines: number };

/**
 * For each box with a function: the functions its code reaches, a couple of calls deep, that no box on the map shows
 * (small helpers left out), and how long its own function is. Journeys and maps of a change have none; nor do proposals
 * or removed boxes, which have no code of their own to follow.
 */
function reachOf(map: CodeMap, root: string, options: OpenableOptions): Map<string, Reach> {
  const out = new Map<string, Reach>();
  const depth = options.depth ?? 2;
  if (map.view === 'journey' || map.since) return out;
  const { now } = sidesOf({}, root);
  const onMap = map.nodes.flatMap((n) => (n.symbol ? now.facts.partsOf(n.symbol) : []));
  const minLines = options.lines ?? 5;
  /** How many lines a function of the repo is, or null when the facts know no such function. */
  const size = new Map<string, number | null>();
  const linesOf = (id: string): number | null => {
    if (!size.has(id)) {
      const file = fileOf(id);
      const sym = now.facts.get(file)?.symbols.find((s) => s.id === id && isFunction(s));
      const text = sym ? now.repo.text(file) : null;
      size.set(id, sym && text !== null ? text.slice(sym.span.start, sym.span.end).split('\n').length : null);
    }
    return size.get(id)!;
  };
  const known = (id: string) => linesOf(id) !== null;
  /** The repo functions a function calls. */
  const callees = (fn: string): string[] => now.facts.callsFrom(fn).filter((c) => c.to.includes('#')).map((c) => c.to);

  for (const node of map.nodes) {
    if (node.proposed || node.removed) continue;
    const fn = functionOf(now, node);
    if (!fn) continue;
    const reached: string[] = [];
    const seen = new Set<string>([fn]);
    let frontier = [fn];
    for (let d = 0; d < depth && frontier.length; d++) {
      const next: string[] = [];
      for (const f of frontier) {
        for (const to of callees(f)) {
          if (seen.has(to) || within(to, fn) || !known(to)) continue;
          seen.add(to);
          next.push(to);
          // What another box already shows isn't inside this one, and isn't followed further.
          if (onMap.some((s) => within(to, s))) continue;
          if (linesOf(to)! >= minLines) reached.push(to);
        }
      }
      frontier = next.filter((to) => !onMap.some((s) => within(to, s)));
    }
    // Making an object reaches its type and the initialiser that runs: one thing, not two.
    const names = new Set(reached.map(nameOf));
    out.set(node.id, { fn, reached: reached.filter((id) => !names.has(madeBy(id) ?? '')), lines: linesOf(fn) ?? 0 });
  }
  return out;
}

/** The boxes of a map that can open, by id. */
export function openable(map: CodeMap, root: string, options: OpenableOptions = {}): Record<string, Inside> {
  const min = options.min ?? 3;
  const out: Record<string, Inside> = {};
  for (const [id, r] of reachOf(map, root, options)) {
    if (r.reached.length >= min || r.lines >= (options.long ?? 40)) out[id] = { reach: r.reached.length, functions: r.reached.slice(0, 12), lines: r.lines };
  }
  return out;
}

/**
 * The areas of a map that can open, by id: an area of two or more boxes whose code, taken together, reaches enough that
 * no box shows (the same count as for one box). An area is a bigger thing to open than a box, so its boxes' own code
 * counts too: `functions` lists what they reach, `lines` how long their functions are together.
 */
export function openableAreas(map: CodeMap, root: string, options: OpenableOptions = {}): Record<string, Inside> {
  const min = options.min ?? 3;
  const reach = reachOf(map, root, options);
  const out: Record<string, Inside> = {};
  for (const area of map.areas) {
    const boxes = map.nodes.filter((n) => n.area === area.id && reach.has(n.id));
    if (boxes.length < 2) continue;
    const reached = [...new Set(boxes.flatMap((n) => reach.get(n.id)!.reached))];
    const lines = boxes.reduce((sum, n) => sum + reach.get(n.id)!.lines, 0);
    if (reached.length >= min || boxes.some((n) => reach.get(n.id)!.lines >= (options.long ?? 40))) out[area.id] = { reach: reached.length, functions: reached.slice(0, 12), lines };
  }
  return out;
}

/**
 * Boxes whose code picks between several like things (agents, kinds of message, plans): what a box can show as its
 * kinds, beside what it opens into. `names` are what the code calls them; `how` says where they were found.
 */
export type VariantCandidates = { names: string[]; how: 'functions' | 'cases' | 'list' | 'field' };

const MIN_VARIANTS = 3;
const MAX_VARIANTS = 12;
/** A field whose values are states a thing goes through (loading, ready), not kinds of it. */
const STATE_FIELDS = new Set(['state', 'status', 'phase', 'stage', 'step', 'loading']);
const wordsOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_\-.]+/).map((w) => w.toLowerCase()).filter(Boolean);
const shortName = (id: string) => id.slice(id.indexOf('#') + 1).split('.').pop()!.replace(/~\d+$/, '').replace(/\(.*\)$|:.*$/, '');
const distinct = (xs: Iterable<string>) => [...new Set(xs)];
const lastWord = (name: string) => wordsOf(name).at(-1) ?? '';

/**
 * The same signs in Swift, where a kind is mostly an enum's case: `case .rye, .wheat(let n):` under a `switch` (or a string's),
 * `kind == .rye`, and entries that name themselves with a label (`Plan(id: "growth", …)`). A `switch` over a state is
 * left out like a comparison with one; Swift names it for what it is a state of (`doorState`), so its last word counts.
 */
function swiftKinds(body: string): { cases: string[]; list: string[]; fields: Map<string, string[]> } {
  const code = body.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  // Each case belongs to the switch at its own indentation, or the nearest one above that is no deeper.
  const cases: string[] = [];
  const open: { indent: number; state: boolean; names: string[] }[] = [];
  const close = (s: { state: boolean; names: string[] }) => { if (!s.state && distinct(s.names).length > distinct(cases).length) cases.splice(0, cases.length, ...s.names); };
  for (const line of code.split('\n')) {
    const indent = line.search(/\S/);
    if (indent < 0) continue;
    const on = /\bswitch\s+(.+?)\s*\{/.exec(line)?.[1];
    if (on) {
      while (open.length && open.at(-1)!.indent >= indent) close(open.pop()!);
      open.push({ indent, state: STATE_FIELDS.has(lastWord(on.replace(/[^\w.].*$/, ''))), names: [] });
    }
    const of = /^\s*(?:switch\s.*\{\s*)?case\s+(?:let\s+)?([."]\w.*?):(?:\s|$)/.exec(line.replace(/\([^)]*\)/g, ''))?.[1];
    if (!of) continue;
    while (open.length > 1 && open.at(-1)!.indent > indent) close(open.pop()!);
    open.at(-1)?.names.push(...[...of.matchAll(/(?:^|,\s*(?:let\s+)?)(?:\.(\w+)|"([^"\n]{1,40})")/g)].map((m) => (m[1] ?? m[2])!));
  }
  open.forEach(close);
  const fields = new Map<string, string[]>();
  for (const m of code.matchAll(/(\w+)\s*[!=]=\s*\.(\w+)/g)) if (!STATE_FIELDS.has(lastWord(m[1]!))) fields.set(m[1]!, [...(fields.get(m[1]!) ?? []), m[2]!]);
  return { cases, list: [...code.matchAll(/\(\s*(?:id|name|key|kind|type|mode|view)\s*:\s*"([^"\n\\]{1,40})"/g)].map((m) => m[1]!), fields };
}

/**
 * And in C, C++ and Objective-C: `case Kind::Rye:` or `case LoafKindRye:` under a `switch`, and values compared with one.
 * A state is told by what is compared or by its enum's name, which is written before the case or at the start of it.
 */
function cKinds(body: string): { cases: string[]; list: string[]; fields: Map<string, string[]> } {
  const code = body.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const isState = (names: readonly string[], on: string) => {
    const words = names.map((n) => wordsOf(n.replace(/.*::/, '')));
    const common = (words[0] ?? []).filter((w, i) => words.every((x) => x[i] === w));
    const types = names.map((n) => lastWord(n.split('::').at(-2) ?? ''));
    return STATE_FIELDS.has(lastWord(on)) || STATE_FIELDS.has(common.at(-1) ?? '') || types.some((t) => STATE_FIELDS.has(t));
  };
  const short = (names: readonly string[]) => names.map((n) => n.replace(/.*::/, ''));
  let cases: string[] = [];
  const all = [...code.matchAll(/\bswitch\s*\(([^{]*)\)\s*\{/g)];
  all.forEach((m, i) => {
    const names = [...code.slice(m.index, all[i + 1]?.index).matchAll(/\bcase\s+((?:\w+\s*::\s*)*[A-Za-z_]\w*)\s*:(?!:)/g)].map((c) => c[1]!.replace(/\s/g, ''));
    if (distinct(names).length > cases.length && !isState(names, m[1]!.replace(/\W+$/, ''))) cases = distinct(short(names));
  });
  const fields = new Map<string, string[]>();
  for (const m of code.matchAll(/(\w+)(?:\(\))?\s*[!=]=\s*((?:\w+::)+\w+|k?[A-Z]\w*[a-z]\w*)\b(?!\s*\()/g)) fields.set(m[1]!, [...(fields.get(m[1]!) ?? []), m[2]!]);
  for (const [on, names] of fields) if (isState(names, on)) fields.delete(on); else fields.set(on, short(names));
  return { cases, list: [], fields };
}

/**
 * For each box: whether the code under it picks between several like things, and their names. Code only, like
 * `openable`, and it only suggests: measured on saved maps, it found every box that really stands for several kinds,
 * and about as many that merely branch on a type (drawing each kind of box, reading kinds of message), so Claude decides
 * whether they are what the box is about, and the checker confirms whatever it draws. Four places they show up, the
 * first found wins:
 * - `cases`: a `switch` with 3+ named cases in the box's function (a tool per case, a command per case).
 * - `functions`: 3+ functions it calls whose names share a first or last word (checkNode, checkEdge, checkAbsence).
 * - `list`: 3+ entries in a list or table that each name themselves (`{ id: 'growth', … }`), which is how agents and
 *   plans are often set up.
 * - `field`: 3+ values compared against one field (`x.kind === 'a'`), unless the field is a state (status, phase).
 * Journeys have none, nor do proposals or removed boxes.
 */
export function variantsOf(map: CodeMap, root: string, options: OpenableOptions = {}): Record<string, VariantCandidates> {
  const out: Record<string, VariantCandidates> = {};
  if (map.view === 'journey') return out;
  const { now } = sidesOf({}, root);
  const onMap = map.nodes.flatMap((n) => (n.symbol ? now.facts.partsOf(n.symbol) : []));
  const minLines = options.lines ?? 5;
  const bodyOf = (id: string): string | null => {
    const file = fileOf(id);
    const sym = now.facts.get(file)?.symbols.find((s) => s.id === id && isFunction(s));
    const text = sym ? now.repo.text(file) : null;
    return sym && text !== null ? text.slice(sym.span.start, sym.span.end) : null;
  };
  const callees = (fn: string): string[] => distinct(now.facts.callsFrom(fn).filter((c) => c.to.includes('#')).map((c) => c.to));

  const isClass = (id: string) => now.facts.get(fileOf(id))?.symbols.find((s) => s.id === id)?.kind === 'class';

  let swiftStates: Set<string>[] | null = null;
  /**
   * Whether these are cases of a Swift enum that is a state by its name (`DoorState`, `BakePhase`), whatever the variable
   * compared is called.
   */
  const isSwiftState = (names: string[]) => {
    swiftStates ??= listRepoFiles(root, DEFAULT_IGNORE).filter((f) => f.endsWith('.swift')).flatMap((f) => {
      if (!/\benum\s+\w*(?:State|Status|Phase|Stage|Step)\b/.test(now.repo.text(f) ?? '')) return [];
      const symbols = now.facts.get(f)?.symbols ?? [];
      return symbols.filter((s) => s.kind === 'class' && STATE_FIELDS.has(lastWord(shortName(s.id))))
        .map((s) => new Set(symbols.filter((c) => c.parent === s.id).map((c) => shortName(c.id))));
    });
    return swiftStates.some((s) => names.every((n) => s.has(n)));
  };

  for (const node of map.nodes) {
    if (node.proposed || node.removed) continue;
    const fn = functionOf(now, node);
    const body = fn ? bodyOf(fn) : null;
    if (!fn || body === null) continue;
    const swift = fileOf(fn).endsWith('.swift') ? swiftKinds(body) : null;
    const own = swift ?? (treeSitterLang(fileOf(fn)) === 'c' ? cKinds(body) : null);
    const found = (names: string[], how: VariantCandidates['how']) => {
      const n = distinct(names);
      if (n.length < MIN_VARIANTS || out[node.id]) return;
      if (swift && (how === 'cases' || how === 'field') && isSwiftState(n)) return;
      out[node.id] = { names: n.slice(0, MAX_VARIANTS), how };
    };

    found(own ? own.cases : [...body.matchAll(/\bcase\s+(['"`])([^'"`\n]{1,40})\1\s*:/g)].map((m) => m[2]!), 'cases');

    // Functions it calls (not on the map, not tiny) that share a word, by their first or last word.
    const called = callees(fn).filter((c) => !within(c, fn) && !onMap.some((s) => within(c, s)) && (bodyOf(c)?.split('\n').length ?? 0) >= minLines);
    const byWord = new Map<string, string[]>();
    for (const c of called) {
      if (own && (swift ? /^[A-Z]/.test(shortName(c)) : madeBy(c) || isClass(c))) continue; // making a type, not calling a function
      const w = wordsOf(shortName(c));
      if (w.length < 2) continue;
      for (const k of [`first:${w[0]}`, `last:${w.at(-1)}`]) byWord.set(k, [...(byWord.get(k) ?? []), shortName(c)]);
    }
    const sibling = [...byWord.values()].sort((a, b) => b.length - a.length)[0];
    if (sibling) found(sibling, 'functions');

    found([...body.matchAll(/\{\s*(?:id|name|key|kind|type|mode|view)\s*:\s*(['"`])([^'"`\n$]{1,40})\1/g)].map((m) => m[2]!), 'list');

    if (own) found(own.list, 'list');

    const byField = new Map<string, string[]>(own?.fields);
    for (const m of body.matchAll(/([\w$]+)\s*[!=]==?\s*(['"`])([^'"`\n$]{1,40})\2/g)) {
      if (STATE_FIELDS.has(m[1]!.toLowerCase())) continue;
      byField.set(m[1]!, [...(byField.get(m[1]!) ?? []), m[3]!]);
    }
    const field = [...byField.values()].map(distinct).sort((a, b) => b.length - a.length)[0];
    if (field) found(field, 'field');
  }
  return out;
}
