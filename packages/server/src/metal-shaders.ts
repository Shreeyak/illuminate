// The Metal in a repo, as its compiler can be given it: `.metal` files with the folders their `#include`s are in, and
// shaders in strings, each written out as a file of its own with nothing else in it, so that every place in it is where
// it is in the code. Nothing here runs anything (`compiler.ts` does).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isSecretPath } from '@illuminate/core';
import { compiledCalls, initTreeSitter, isCompiled, isMetal, listRepoFiles, shaderTexts, type CompiledCalls, type CompiledFile, type CompilerIndex, type FileFacts } from '@illuminate/facts';

const readText = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

/** A shader in a string. `text`: the file it is in up to its end, with everything else blanked. `filled`: part of it is only worked out as the app runs. */
export type StringShader = { file: string; start: number; end: number; text: string; filled: boolean };

/** Asked whenever a map is opened, so a repo without shaders is read a file at a time, leaving the page its turn. */
export async function hasShaders(root: string): Promise<boolean> {
  const files = listRepoFiles(root).filter(isCompiled);
  if (files.some(isMetal)) return true;
  await initTreeSitter();
  for (const f of files) {
    const source = await fs.promises.readFile(path.join(root, f), 'utf8').catch(() => '');
    if (source.includes('<metal_stdlib>') && shaderTexts(f, source).length) return true;
  }
  return false;
}

export function shadersIn(root: string): { files: string[]; strings: StringShader[] } {
  const all = listRepoFiles(root).filter(isCompiled);
  return { files: all.filter(isMetal), strings: all.filter((f) => !isMetal(f)).flatMap((file) => shaderTexts(file, readText(path.join(root, file))).map((s) => ({ file, ...s }))) };
}

/**
 * Where a shader's `#include`s are. `dirs`: the folders to look in; a build has them in its settings, here they are told
 * from where the files are. `files`: itself and all it includes. `sure`: no other file could be meant by any of them.
 * `outside`: one leads out of the repo or to a secret file, so the compiler isn't to be given it.
 */
export type Includes = { dirs: string[]; files: ReadonlySet<string>; sure: boolean; outside: boolean };
export function includesIn(root: string): (from: string, string?: string) => Includes {
  const real = fs.realpathSync(root);
  const byName = new Map<string, string[]>();
  for (const f of listRepoFiles(root)) byName.set(path.posix.basename(f), [...byName.get(path.posix.basename(f)) ?? [], f]);
  const near = (a: string, b: string) => { const [x, y] = [a.split('/'), b.split('/')]; let n = 0; while (n < x.length - 1 && x[n] === y[n]) n++; return n; };
  const leavesRepo = (file: string) => {
    let to: string;
    try { to = path.relative(real, fs.realpathSync(file)); } catch { return false; } // there is no such file
    return to.startsWith('..') || path.isAbsolute(to) || isSecretPath(to) || isSecretPath(path.relative(root, file));
  };
  return (shader, string) => {
    const dirs = new Set<string>();
    const files = new Set([shader]);
    const found: { name: string; to: string }[] = [];
    let sure = true;
    let outside = leavesRepo(path.join(root, shader));
    for (const from of files) { // a set grows as it is read
      const text = from === shader && string !== undefined ? string : readText(path.join(root, from));
      if (/^[ \t]*#[ \t]*(?:include|import)[ \t]+\w/m.test(text)) sure = false; // a macro says which file
      for (const [, quote, name] of text.matchAll(/^[ \t]*#[ \t]*(?:include|import)[ \t]*(["<])[ \t]*([^">\n]+?)[ \t]*[">]/gm)) {
        const at = path.posix.dirname(from);
        if (leavesRepo(path.resolve(root, at, name!))) outside = true;
        const beside = path.posix.normalize(path.posix.join(at, name!));
        const same = byName.get(path.posix.basename(name!)) ?? [];
        // A string is read from a folder with nothing else in it.
        if (quote === '"' && string === undefined && (same.includes(beside) || fs.existsSync(path.join(root, beside)))) { files.add(beside); continue; }
        const [to, other] = same.filter((f) => f === name || f.endsWith(`/${name}`)).sort((a, b) => near(b, from) - near(a, from) || a.length - b.length);
        if (!to) { found.push({ name: name!, to: '' }); continue; }
        if (other && near(other, from) === near(to, from)) sure = false;
        dirs.add(to.slice(0, -name!.length) || '.');
        files.add(to);
        found.push({ name: name!, to });
      }
    }
    // The compiler takes the first of these folders that has it.
    for (const { name, to } of found) {
      const first = [...dirs].map((d) => path.join(d, name)).find((f) => fs.existsSync(path.join(root, f)));
      if (first && first !== path.normalize(to)) sure = false;
      if ([...dirs].some((d) => leavesRepo(path.resolve(root, d, name)))) outside = true;
    }
    return { dirs: [...dirs], files, sure, outside };
  };
}

/** What was said about one file read twice, with two shaders that include it: a call in either is one it makes. */
export function joined(a: CompiledFile, b: CompiledFile): CompiledFile {
  const key = (c: { from: string; to: string }) => `${c.from}\u0000${c.to}`;
  const calls = new Map([...a.calls, ...b.calls].map((c) => [key(c), c]));
  const maybe = new Map([...a.maybe, ...b.maybe].flatMap((c) => (calls.has(key(c)) ? [] : [[key(c), c]])));
  return { hash: a.hash, calls: [...calls.values()], maybe: [...maybe.values()], not: [], ...((a.partial || b.partial) && { partial: true }) };
}

/** What the compiler said about each shader in a string, put together by the file it is in. `sure`: it read what the app will run. */
export function callsInStrings(said: readonly { shader: StringShader; index: CompilerIndex['files'][number] | null; clean: boolean; sure: boolean }[], facts: Readonly<Record<string, FileFacts>>): CompiledCalls {
  const out: CompiledCalls = {};
  for (const { shader: { file, start, end, text }, index, clean, sure } of said) {
    const whole = facts[file];
    if (!whole) continue;
    // Two shaders in one file can have a function of the same name, so each is worked out by itself.
    const symbols = whole.symbols.filter((s) => s.metal && start <= s.span.start && s.span.end <= end);
    const own = new Set(symbols.map((s) => s.id));
    const mine = <T extends { from: string }>(list: readonly T[] = []) => list.filter((c) => own.has(c.from));
    const one: CompiledFile | undefined = index && sure ? compiledCalls({ files: [{ ...index, path: file }], overrides: new Map() }, { [file]: { ...whole, symbols, calls: mine(whole.calls), maybe: mine(whole.maybe) } }, () => text)[file] : undefined;
    const all = (out[file] ??= { hash: whole.hash, calls: [], maybe: [], not: [] });
    all.calls.push(...one?.calls ?? []);
    all.maybe.push(...one?.maybe ?? []);
    if (sure && (!one || !clean)) all.partial = true;
  }
  return out;
}

/** The errors worth telling, each at its place in the repo. `at`: the file and line of one, null when it isn't in the repo's own code. */
export function shaderErrors(lines: readonly string[], at: (file: string, line: number, column: number) => { file: string; line: number } | null): string[] {
  return lines.flatMap((l) => {
    const [, file, line, column, said] = /^(.*?):(\d+):(\d+): ((?:fatal )?error: .*)$/.exec(l) ?? [];
    if (!file) return /^(?:\w+: )?error: /.test(l) ? [l] : [];
    const place = at(file, Number(line), Number(column));
    return place ? [`${place.file}:${place.line}: ${said}`] : [];
  });
}
