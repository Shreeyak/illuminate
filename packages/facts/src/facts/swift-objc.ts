// How a function is called from the other language in an app that mixes Swift with Objective-C and C. The compiler
// renames as it goes: `sellLoaf:atPrice:` is `sell(_:atPrice:)` in Swift, and Swift's `bake(loaf:)` is `bakeWithLoaf:`
// in Objective-C. These rules say whether a name in one can be a name in the other; they say no more than that, so what
// they find is a `maybe`. A name given by hand (`NS_SWIFT_NAME(…)`, `@objc(…)`) isn't followed.
import type { Args } from './swift';

/** An Objective-C method, with its parameters' types when they are known (null for a block). */
export type Selector = { name: string; types: readonly (string | null)[] };

const NUMBER = /^(?:NS|CG)?(?:U?Integer|Float)$|^u?int(?:\d+_t)?$|^(?:long|short|size_t|double|float)$/;
const BLOCK = /^(?:Completion)?(?:Handler|Block|Callback)$|^Completion$/;

/** Whether `long` is `short` and more words after it: `sellLoaf` and `sell`, not `seller` and `sell`. */
export const startsWithWords = (long: string, short: string) =>
  long.toLowerCase().startsWith(short.toLowerCase()) && (long.length === short.length || /[\p{Lu}\d_]/u.test(long[short.length]!));

/** Swift leaves out words that repeat the type: `sellLoaf:(Loaf *)` is `sell(_:)`. */
function repeats(words: string, type: string | null | undefined): boolean {
  if (!words) return true;
  if (type === undefined) return false;
  if (type === null) return BLOCK.test(words);
  return type.endsWith(words) || (type === 'id' && words === 'Object') || (NUMBER.test(type) && words === 'Index');
}

function labelled(words: string, label: string | null, type: string | null | undefined): boolean {
  if (label === null) return repeats(words, type);
  return startsWithWords(words, label) && repeats(words.slice(label.length), type);
}

/** Whether a call written in Swift, `name(…)` with these labels, can be this method. `init` for one that makes an object. */
export function isSelector(method: Selector, name: string, args: Args): boolean {
  const pieces = method.name.split(':').slice(0, -1);
  const given = args.labels.length + args.trailing.length;
  if (!pieces.length) return method.name === name && !given;
  const fits = (words: readonly string[]) => words.every((piece, i) => {
    const hidden = i >= args.labels.length; // a closure after the brackets has no label
    if (i > 0) return hidden || labelled(piece, args.labels[i]!, method.types[i]);
    if (!startsWithWords(piece, name)) return false;
    const rest = piece.slice(name.length);
    // `initWithRacks:` is `init(racks:)`, and `bake(loaf:)` is `bakeWithLoaf:`.
    return hidden || labelled(rest, args.labels[0]!, method.types[0]) || (rest.startsWith('With') && args.labels[0] !== null && labelled(rest.slice(4), args.labels[0]!, method.types[0]));
  });
  if (given === pieces.length) return fits(pieces);
  if (given !== pieces.length - 1) return false;
  // The error of a function that throws, and the completion block of one that is waited for, aren't written in Swift.
  const last = pieces.at(-1)!;
  if (given) return /^(?:error|completion|completionHandler)$/.test(last) && fits(pieces.slice(0, -1));
  const type = method.types[0];
  return last.replace(/(?:AndReturnError|With(?:Completion|CompletionHandler))$/, '') === name && (last !== name || type === null || type === 'NSError');
}

/** The selector `+[Till tillWithFloat:]` has as Swift's `Till(float:)`, and any other method's own. */
export function asInit(selector: string, owner: string, onClass: boolean): string {
  const m = onClass ? /^([a-z]\w*?)(With[A-Z].*)$/.exec(selector) : null;
  return m && owner.toLowerCase().endsWith(m[1]!.toLowerCase()) ? `init${m[2]}` : selector;
}

/** Whether a word can be how the other language writes a symbol: `sell` for `Shop.sellLoaf:`, `Till` for `Till.initWithFloat:`. */
export function namesAcross(word: string, symbol: string): boolean {
  const path = symbol.slice(symbol.indexOf('#') + 1).replace(/~\d+$/, '').replace(/\([^)]*\)$/, '').split('.');
  const [name, owner] = [path.at(-1)!.replace(/:.*$/, ''), path.at(-2)];
  if (word.length > 1 && word[0] === name[0] && (startsWithWords(word, name) || startsWithWords(name, word))) return true;
  return !!owner && word === owner && startsWithWords(asInit(name, owner, true), 'init');
}

/** The names in Swift a selector can stand for: `bakeWithLoaf:` is `bake`, `bakeWith` or `bakeWithLoaf`. */
export function swiftNames(selector: string): string[] {
  const first = selector.replace(/:.*$/, '');
  if (startsWithWords(first, 'init')) return ['init'];
  return [...first.matchAll(/(?<=[^\p{Lu}])(?=\p{Lu})|$/gu)].map((m) => first.slice(0, m.index)).filter(Boolean);
}
