// The code as it was at a commit, read through git: what a map of a change (`since`) is compared with. Read-only, the
// same rules as the working tree (paths stay inside the repo, secrets are never read, big and binary files are
// skipped), and nothing is checked out or written.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { GitRef, isSafeRelativePath } from './format';
import { MAX_FILE_BYTES, isSecretPath, type ReadResult, type RepoReader } from './repo';

const git = (root: string, args: string[]): string | null => {
  try {
    return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).toString();
  } catch {
    return null;
  }
};

/** The full hash `ref` names in the repo at `root`, or null when it names no commit (or this isn't a git repo). */
export function resolveCommit(root: string, ref: string): string | null {
  if (!GitRef.safeParse(ref).success) return null;
  const out = git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])?.trim();
  return out && /^[0-9a-f]{40,64}$/.test(out) ? out : null;
}

/**
 * Where the work on show started from `commit`: the commit itself when it comes before the one checked out (HEAD~1, a
 * tag), and where this branch left it when it is another branch ("main" for a pull request), so what that branch
 * gained since isn't shown as this work's change. The commit itself when git can't tell (a shallow clone).
 */
export function forkPoint(root: string, commit: string): string {
  const out = git(root, ['merge-base', '--end-of-options', commit, 'HEAD'])?.trim();
  return out && /^[0-9a-f]{40,64}$/.test(out) ? out : commit;
}

/** When a commit was made and its first line, for saying what a map is compared with. */
export function commitInfo(root: string, commit: string): { date: string | null; subject: string | null } {
  const out = git(root, ['show', '-s', '--format=%cI%x00%s', '--end-of-options', commit])?.trim();
  if (!out) return { date: null, subject: null };
  const [date, subject] = out.split('\u0000');
  return { date: date || null, subject: subject || null };
}

export type BaseReader = RepoReader & {
  commit: string;
  /** Whether the commit has this file. */
  has(rel: string): boolean;
  /** Every file the commit has. */
  files(): string[];
  /** Reads many files in one go: asking git for each one starts a process a file. */
  preload(rels: readonly string[]): void;
};

/** A reader over the repo as it was at `ref`, or null when `ref` names no commit here. */
export function createBaseReader(root: string, ref: string): BaseReader | null {
  const realRoot = fs.realpathSync(root);
  const commit = resolveCommit(realRoot, ref);
  if (!commit) return null;
  let files: Set<string> | null = null;
  // Run from `root`, git lists and reads paths relative to it, so a repo inside a bigger checkout works the same.
  const all = () => (files ??= new Set((git(realRoot, ['ls-tree', '-r', '--name-only', '-z', commit]) ?? '').split('\u0000').filter(Boolean)));
  const has = (rel: string) => all().has(rel);
  const cache = new Map<string, ReadResult>();
  const textOf = (text: string): ReadResult => {
    if (text.length > MAX_FILE_BYTES) return { ok: false, reason: 'file is too large to check' };
    if (text.slice(0, 8000).includes('\u0000')) return { ok: false, reason: 'binary file' };
    return { ok: true, text };
  };
  const preload = (rels: readonly string[]) => {
    const want = rels.filter((rel) => !cache.has(rel) && isSafeRelativePath(rel) && !isSecretPath(rel) && !rel.includes('\n') && has(rel));
    if (want.length < 2) return;
    let out: Buffer;
    try {
      out = execFileSync('git', ['cat-file', '--batch'], { cwd: realRoot, input: want.map((rel) => `${commit}:./${rel}\n`).join(''), stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024 });
    } catch {
      return; // they are read one by one instead
    }
    // Each reply is a line "<hash> <type> <size>", then that many bytes and a line break; "<name> missing" has no more.
    let at = 0;
    for (const rel of want) {
      const end = out.indexOf(10, at);
      if (end < 0) return;
      const size = /^[0-9a-f]+ blob (\d+)$/.exec(out.toString('utf8', at, end))?.[1];
      at = end + 1;
      if (size === undefined) return;
      cache.set(rel, textOf(out.toString('utf8', at, at + Number(size))));
      at += Number(size) + 1;
    }
  };
  const readUncached = (rel: string): ReadResult => {
    if (!isSafeRelativePath(rel)) return { ok: false, reason: 'path is outside the repo' };
    if (isSecretPath(rel)) return { ok: false, reason: 'secret files are never read' };
    if (!has(rel)) return { ok: false, reason: 'file not found' };
    const text = git(realRoot, ['show', `${commit}:./${rel}`]);
    return text === null ? { ok: false, reason: 'file not found' } : textOf(text);
  };
  const read = (rel: string): ReadResult => {
    let hit = cache.get(rel);
    if (!hit) cache.set(rel, (hit = readUncached(rel)));
    return hit;
  };
  return { root: realRoot, commit, has, files: () => [...all()], preload, read, text: (rel) => { const r = read(rel); return r.ok ? r.text : null; } };
}

/**
 * What changed between two versions of some code, as lines: `+` added, `-` removed, two spaces for a line that stayed
 * (a couple are kept around each change), and `…` where unchanged lines were left out. Null when the texts are too
 * long to compare line by line.
 */
export function lineDiff(before: string, after: string, context = 2, max = 60): string[] | null {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start;
  const m = endB - start;
  if (n * m > 1_000_000) return null;
  // Longest common subsequence of the middle, then walk it back into a list of kept, removed and added lines.
  const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[start + i] === b[start + j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const ops: [' ' | '+' | '-', string][] = a.slice(0, start).map((l) => [' ', l]);
  for (let i = 0, j = 0; i < n || j < m; ) {
    if (i < n && j < m && a[start + i] === b[start + j]) { ops.push([' ', a[start + i]!]); i++; j++; }
    else if (i < n && (j === m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) { ops.push(['-', a[start + i]!]); i++; }
    else { ops.push(['+', b[start + j]!]); j++; }
  }
  for (const l of a.slice(endA)) ops.push([' ', l]);
  const keep = ops.map(() => false);
  ops.forEach(([op], i) => {
    if (op === ' ') return;
    for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = true;
  });
  const out: string[] = [];
  let skipped = false;
  for (const [i, [op, line]] of ops.entries()) {
    if (!keep[i]) { skipped = true; continue; }
    if (skipped && out.length) out.push('…');
    skipped = false;
    if (out.length >= max) { out.push('…'); break; }
    out.push(`${op === ' ' ? '  ' : `${op} `}${line}`);
  }
  return out;
}
