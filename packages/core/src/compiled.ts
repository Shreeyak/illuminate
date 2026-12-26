// What the compiler said about this repo's calls, kept from the last build the person asked illuminate for (the
// server's `compiler.ts` makes it). The checker only reads it, and only for source that is still what was compiled: a
// file that changed since goes back to what its code alone shows. It is kept outside the repo, with illuminate's other
// caches, so it can't arrive with somebody else's commit.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hashText, type CompiledCalls, type FileFacts } from '@illuminate/facts';

const VERSION = 1;
export type SavedCompile = {
  version: typeof VERSION;
  root: string;
  /** When it was saved (ISO). */
  builtAt: string;
  files: CompiledCalls;
  /**
   * What the Metal compiler said, kept apart: a file can hold shaders in a string, which the app's own build says nothing
   * about. It rules nothing out (`not` is empty): it reads shaders without what the project's build defines for them.
   */
  shaders?: CompiledCalls;
};

/** Where builds for this repo go, and what was read from them. */
export const compilerDir = (root: string) =>
  path.join(os.homedir(), '.cache', 'illuminate', 'builds', crypto.createHash('sha256').update(fs.realpathSync(root)).digest('hex').slice(0, 16));
const fileFor = (root: string) => path.join(compilerDir(root), 'calls.json');

const cache = new Map<string, { stamp: string; saved: SavedCompile | null }>();

export function readCompiled(root: string): SavedCompile | null {
  let stamp: string;
  const file = fileFor(root);
  try {
    const { mtimeMs, size } = fs.statSync(file);
    stamp = `${mtimeMs}:${size}`;
  } catch {
    return null;
  }
  const hit = cache.get(file);
  if (hit?.stamp === stamp) return hit.saved;
  let saved: SavedCompile | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as SavedCompile;
    if (raw.version === VERSION && raw.root === fs.realpathSync(root)) saved = raw;
  } catch { /* broken or half-written: as if there were none */ }
  cache.set(file, { stamp, saved });
  return saved;
}

export function saveCompiled(root: string, files: CompiledCalls, shaders?: CompiledCalls): void {
  const file = fileFor(root);
  const saved: SavedCompile = { version: VERSION, root: fs.realpathSync(root), builtAt: new Date().toISOString(), files, ...(shaders && { shaders }) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`; // another illuminate can be saving too
  fs.writeFileSync(tmp, JSON.stringify(saved));
  fs.renameSync(tmp, file);
}

const fileOf = (id: string) => (id.includes('#') ? id.slice(0, id.indexOf('#')) : id);
const keyOf = (c: { from: string; to: string }) => `${c.from}\u0000${c.to}`;

/**
 * What a new build found, with what earlier ones said where it still holds: about files this build didn't cover, or
 * got only part of the way with. It holds while the file, and every file its calls lead to, is as it was then.
 */
export function withEarlier(found: CompiledCalls, earlier: CompiledCalls, hashNow: (file: string) => string | undefined): CompiledCalls {
  const out = { ...found };
  const same = (file: string) => !!earlier[file] && earlier[file]!.hash === hashNow(file);
  for (const [file, was] of Object.entries(earlier)) {
    if (out[file] && !(out[file]!.partial && !was.partial)) continue;
    const leadsTo = [...was.calls, ...was.maybe, ...was.not].map((c) => c.to).concat(was.not.flatMap((n) => n.goes));
    if (same(file) && leadsTo.every((id) => same(fileOf(id)))) out[file] = was;
  }
  return out;
}

/** One version of the code, with what the compilers said about the files that are still as they compiled them. */
export function compiledFor(root: string, text: (file: string) => string | null) {
  let saved: SavedCompile | null | undefined;
  const load = () => (saved === undefined ? (saved = readCompiled(root)) : saved);
  const now = new Map<string, string>();
  const hashOf = (file: string) => now.get(file) ?? now.set(file, hashText(text(file) ?? '')).get(file)!;
  const app = saidBy(() => load()?.files, hashOf);
  const metal = saidBy(() => load()?.shaders, hashOf);
  return {
    /** Where a link the code alone suggested really goes, when a compiler says it is wrong. */
    ruledOut: (from: string, to: string) => app.ruledOut(from, to) ?? metal.ruledOut(from, to),
    /** Whether a build could say more about a call between these two files. `inMetal`: from one shader to another. */
    couldTell: (from: string, to: string, inMetal: boolean) => (inMetal ? metal : app).couldTell(from, to),
    /** The facts of a file with the compilers' calls added (confidence `typed`), and the ones they say are wrong left out. */
    merge: (own: FileFacts) => metal.merge(app.merge(own)),
  };
}
export type Compiled = ReturnType<typeof compiledFor>;

/** What one compiler said. */
function saidBy(files: () => CompiledCalls | undefined, hashOf: (file: string) => string) {
  const fresh = (file: string): boolean => { const entry = files()?.[file]; return !!entry && entry.hash === hashOf(file); };
  const ruledOut = (from: string, to: string): string[] | null => {
    const file = fileOf(from);
    if (!fresh(file) || !fresh(fileOf(to)) || files()![file]!.partial) return null;
    const goes = files()![file]!.not.find((n) => n.from === from && n.to === to)?.goes;
    return goes?.every((id) => fresh(fileOf(id))) ? goes : null;
  };
  return {
    ruledOut,
    /** None that finished compiled both files as they are now. */
    couldTell: (from: string, to: string) => ![from, to].every((f) => fresh(f) && !files()![f]!.partial),
    merge(own: FileFacts): FileFacts {
      if (!fresh(own.path)) return own;
      const said = files()![own.path]!;
      const still = (list: { from: string; to: string }[]) => list.filter((c) => fresh(fileOf(c.to)));
      const right = (c: { from: string; to: string }) => !ruledOut(c.from, c.to);
      const calls = own.calls.filter(right);
      const has = new Set(calls.map(keyOf));
      calls.push(...still(said.calls).filter((c) => !has.has(keyOf(c))).map((c) => ({ ...c, confidence: 'typed' as const, count: 1 })));
      const certain = new Set(calls.map(keyOf));
      const maybe = new Map([...(own.maybe ?? []).filter(right), ...still(said.maybe)].filter((c) => !certain.has(keyOf(c))).map((c) => [keyOf(c), c]));
      const { maybe: _, ...rest } = own;
      return { ...rest, calls, ...(maybe.size ? { maybe: [...maybe.values()] } : {}) };
    },
  };
}
