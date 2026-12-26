// The Metal in a repo, as its compiler can be given it: `.metal` files with the folders their `#include`s are in, and
// shaders in strings, each written out as a file of its own with nothing else in it, so that every line and column is
// where it is in the code. Nothing here runs anything (`compiler.ts` does).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { compiledCalls, isCompiled, isMetal, listRepoFiles, shaderTexts, type CompiledCalls, type CompiledFile, type CompilerIndex, type FileFacts } from '@illuminate/facts';

const readText = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

/** A shader in a string. `text`: the file it is in, with everything else blanked. */
export type StringShader = { file: string; start: number; end: number; text: string };

/** Asked whenever a map is opened, so a repo without shaders is read a file at a time, leaving the page its turn. */
export async function hasShaders(root: string): Promise<boolean> {
  const files = listRepoFiles(root).filter(isCompiled);
  if (files.some(isMetal)) return true;
  for (const f of files) if ((await fs.promises.readFile(path.join(root, f), 'utf8').catch(() => '')).includes('<metal_stdlib>')) return true;
  return false;
}

export function shadersIn(root: string): { files: string[]; strings: StringShader[] } {
  const all = listRepoFiles(root).filter(isCompiled);
  return { files: all.filter(isMetal), strings: all.filter((f) => !isMetal(f)).flatMap((file) => shaderTexts(file, readText(path.join(root, file))).map((s) => ({ file, ...s }))) };
}

/** The folders to look for `#include`s in: a build has them in its settings, here they are told from where the files are. */
export function includeDirs(root: string, files: readonly string[]): string[] {
  const byName = new Map<string, string[]>();
  for (const f of listRepoFiles(root)) if (/\.(?:h|hpp|metal)$/i.test(f)) byName.set(path.posix.basename(f), [...byName.get(path.posix.basename(f)) ?? [], f]);
  const near = (a: string, b: string) => { const [x, y] = [a.split('/'), b.split('/')]; let n = 0; while (n < x.length - 1 && x[n] === y[n]) n++; return n; };
  const dirs = new Set<string>();
  const seen = new Set(files);
  for (const from of seen) { // a set grows as it is read
    for (const [, name] of readText(path.join(root, from)).matchAll(/^[ \t]*#[ \t]*(?:include|import)[ \t]*["<]([^">\n]+)[">]/gm)) {
      const beside = path.posix.normalize(path.posix.join(path.posix.dirname(from), name!));
      const same = byName.get(path.posix.basename(name!)) ?? [];
      if (same.includes(beside)) { seen.add(beside); continue; }
      const [to] = same.filter((f) => f === name || f.endsWith(`/${name}`)).sort((a, b) => near(b, from) - near(a, from) || a.length - b.length);
      if (!to) continue;
      dirs.add(to.slice(0, -name!.length) || '.');
      seen.add(to);
    }
  }
  return [...dirs];
}

/** What the compiler said about each shader in a string, put together by the file it is in. Null: it said nothing about it. */
export function callsInStrings(said: readonly { shader: StringShader; index: CompilerIndex['files'][number] | null; clean: boolean }[], facts: Readonly<Record<string, FileFacts>>): CompiledCalls {
  const out: CompiledCalls = {};
  for (const { shader: { file, start, end, text }, index, clean } of said) {
    const whole = facts[file];
    if (!whole) continue;
    // Two shaders in one file can have a function of the same name, so each is worked out by itself.
    const symbols = whole.symbols.filter((s) => s.metal && start <= s.span.start && s.span.end <= end);
    const own = new Set(symbols.map((s) => s.id));
    const mine = <T extends { from: string }>(list: readonly T[] = []) => list.filter((c) => own.has(c.from));
    const one: CompiledFile | undefined = index ? compiledCalls({ files: [{ ...index, path: file }], overrides: new Map() }, { [file]: { ...whole, symbols, calls: mine(whole.calls), maybe: mine(whole.maybe) } }, () => text)[file] : undefined;
    const all = (out[file] ??= { hash: whole.hash, calls: [], maybe: [], not: [] });
    all.calls.push(...one?.calls ?? []);
    all.maybe.push(...one?.maybe ?? []);
    all.not.push(...one?.not ?? []);
    if (!one || !clean) all.partial = true;
  }
  return out;
}
