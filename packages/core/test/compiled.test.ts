// What the checker does with what the compiler said: it settles a call the code alone can't, both ways, only for
// source that is still what was compiled. What it said is written by hand here; a real build is in the server's tests.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashText, initTreeSitter, type CompiledCalls } from '@illuminate/facts';
import { check } from '../src/check';
import { compilerDir, readCompiled, saveCompiled, withEarlier } from '../src/compiled';
import { parseMap } from '../src/format';

const HOME = process.env.HOME;
const tmp: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'illuminate-compiled-')); tmp.push(d); return d; };
beforeAll(async () => { await initTreeSitter(); });
// The results are kept in the home folder, so each test gets one of its own.
beforeEach(() => {
  process.env.HOME = temp();
  if (homedir() !== process.env.HOME) throw new Error('the home folder is still the real one');
});
afterAll(() => { process.env.HOME = HOME; for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const OPEN = 'func open(_ things: [String: Any]) {\n    find("till").ring()\n}\n';
const RING = 'struct Till {\n    func ring() {}\n}\n';
const FROM = 'open.swift#open';
const TO = 'till.swift#Till.ring';
const CALL = { from: FROM, to: TO };

function shop(open = OPEN): string {
  const dir = temp();
  writeFileSync(join(dir, 'open.swift'), open);
  writeFileSync(join(dir, 'till.swift'), RING);
  writeFileSync(join(dir, 'bell.swift'), 'struct Bell {\n    func ring() {}\n}\n');
  return dir;
}
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });
const commit = (dir: string) => { git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'the shop'); };

/** What the compiler says now about the three files: that `open` calls the till, unless told otherwise. */
function compiled(dir: string, said: Partial<CompiledCalls[string]> = { calls: [CALL] }) {
  const of = (file: string) => ({ hash: hashText(readFileSync(join(dir, file), 'utf8')), calls: [], maybe: [], not: [] });
  saveCompiled(dir, { 'open.swift': { ...of('open.swift'), ...said }, 'till.swift': of('till.swift'), 'bell.swift': of('bell.swift') });
}
function arrow(dir: string, { cite = 'find("till").ring()', edge = {}, ...extra }: { cite?: string; edge?: Record<string, unknown>; since?: string } = {}) {
  const line = readFileSync(join(dir, 'open.swift'), 'utf8').split('\n').findIndex((l) => l.includes(cite)) + 1;
  const r = parseMap({
    version: 1, question: 'q', areas: [{ id: 'a', label: 'Shop' }], absences: [], tour: [], ...extra,
    nodes: [
      { id: 'open', area: 'a', name: 'Opens', symbol: FROM, evidence: [{ file: 'open.swift', line: 1, text: 'func open(' }] },
      { id: 'ring', area: 'a', name: 'Rings', symbol: TO, evidence: [{ file: 'till.swift', line: 2, text: 'func ring()' }] },
    ],
    edges: [{ id: 'e', from: 'open', to: 'ring', kind: 'calls', label: 'rings', evidence: [{ file: 'open.swift', line: line || 2, text: cite }], ...edge }],
  });
  if (!r.ok) throw new Error(r.problems.join('\n'));
  return check(r.map, dir).edges.e!;
}

describe('a call only the compiler can follow', () => {
  it('is matched by name until a build, which it says could settle it, then confirmed by the compiler', () => {
    const dir = shop();
    expect(arrow(dir)).toMatchObject({ status: 'confirmed', proof: 'name', askCompiler: true });
    compiled(dir);
    const settled = arrow(dir);
    expect(settled).toMatchObject({ status: 'confirmed', proof: 'compiler' });
    expect(settled.askCompiler).toBeUndefined();
  });

  it('isn\'t confirmed when the compiler says it reaches something else, and says what', () => {
    const dir = shop();
    compiled(dir, { not: [{ from: FROM, to: TO, goes: ['bell.swift#Bell.ring'] }] });
    expect(arrow(dir)).toMatchObject({ status: 'unconfirmed', proof: null, reasons: [`the compiler says ${FROM} calls bell.swift#Bell.ring by that name, not ${TO}`] });
    compiled(dir, { not: [{ from: FROM, to: TO, goes: [] }] });
    expect(arrow(dir).reasons).toEqual([`the compiler says ${FROM} calls something outside this repo by that name, not ${TO}`]);
  });

  it('goes back to what the code alone shows once a file the compiler\'s word depends on has changed', () => {
    for (const file of ['open.swift', 'till.swift']) {
      const dir = shop();
      compiled(dir);
      writeFileSync(join(dir, file), `${readFileSync(join(dir, file), 'utf8')}// more\n`);
      expect(arrow(dir)).toMatchObject({ status: 'confirmed', proof: 'name', askCompiler: true });
    }
    for (const file of ['open.swift', 'till.swift', 'bell.swift']) {
      const dir = shop();
      compiled(dir, { not: [{ from: FROM, to: TO, goes: ['bell.swift#Bell.ring'] }] });
      writeFileSync(join(dir, file), `${readFileSync(join(dir, file), 'utf8')}// more\n`);
      expect(arrow(dir)).toMatchObject({ status: 'confirmed', proof: 'name' });
    }
  });

  it('stays matched by name, with nothing more to ask, when the compiler can\'t tell either (a protocol)', () => {
    const dir = shop();
    compiled(dir, { maybe: [CALL] });
    const c = arrow(dir);
    expect(c).toMatchObject({ status: 'confirmed', proof: 'name' });
    expect(c.askCompiler).toBeUndefined();
  });

  it('still needs its cited line to be there', () => {
    const dir = shop();
    compiled(dir);
    expect(arrow(dir, { cite: 'no such line' })).toMatchObject({ status: 'unconfirmed' });
  });

  it('settles a proposal, which a name alone doesn\'t', () => {
    const dir = shop();
    const edge = { evidence: [], proposed: { kind: 'add' } };
    expect(arrow(dir, { edge })).toMatchObject({ status: 'proposed', proposal: { state: 'pending' } });
    compiled(dir);
    expect(arrow(dir, { edge })).toMatchObject({ status: 'confirmed', proposal: { state: 'done' } });
  });
});

describe('a C++ call, when a box names a function where a header declares it', () => {
  const FILES = {
    'oven.h': 'struct Oven {\n  void heat(int degrees);\n  void heat(char letter);\n  void bake(char letter);\n};\n',
    'oven.cc': '#include "oven.h"\nvoid Oven::heat(int degrees) {}\nvoid Oven::heat(char letter) {}\nvoid Oven::bake(char letter) { heat(letter); }\n',
  };
  const [BAKE, NUMBER, LETTER] = ['oven.cc#Oven.bake', 'oven.cc#Oven.heat', 'oven.cc#Oven.heat(char)'];

  it('is settled like one to the function\'s code', () => {
    const dir = temp();
    for (const [file, text] of Object.entries(FILES)) writeFileSync(join(dir, file), text);
    const at = (file: 'oven.h' | 'oven.cc', text: string) => ({ file, line: FILES[file].split('\n').findIndex((l) => l.includes(text)) + 1, text });
    const box = (id: string, symbol: string, text: string) => ({ id, area: 'a', name: id, symbol: `oven.h#${symbol}`, evidence: [at('oven.h', text)] });
    const edge = (to: string) => ({ id: to, from: 'bake', to, kind: 'calls', label: 'heats', evidence: [at('oven.cc', 'heat(letter)')] });
    const r = parseMap({
      version: 1, question: 'q', areas: [{ id: 'a', label: 'Oven' }], absences: [], tour: [],
      nodes: [box('bake', 'Oven.bake', 'void bake'), box('number', 'Oven.heat', 'heat(int'), box('letter', 'Oven.heat(char)', 'heat(char')], edges: [edge('number'), edge('letter')],
    });
    if (!r.ok) throw new Error(r.problems.join('\n'));
    const named = { status: 'confirmed', proof: 'name', askCompiler: true };
    expect(check(r.map, dir).edges).toMatchObject({ number: named, letter: named });
    const of = (file: keyof typeof FILES) => ({ hash: hashText(FILES[file]), calls: [], maybe: [], not: [] });
    saveCompiled(dir, { 'oven.h': of('oven.h'), 'oven.cc': { ...of('oven.cc'), calls: [{ from: BAKE, to: LETTER }], not: [{ from: BAKE, to: NUMBER, goes: [LETTER] }] } });
    expect(check(r.map, dir).edges).toMatchObject({ number: { status: 'unconfirmed', reasons: [`the compiler says oven.h#Oven.bake calls ${LETTER} by that name, not oven.h#Oven.heat`] }, letter: { status: 'confirmed', proof: 'compiler' } });
  });
});

describe('a map of a change, when the compiler has been through the code as it is now', () => {
  it('doesn\'t call an old call new because only the new code was compiled', () => {
    const dir = shop();
    commit(dir);
    writeFileSync(join(dir, 'open.swift'), `// Opens the shop.\n${OPEN}`);
    compiled(dir);
    expect(arrow(dir, { since: 'HEAD' })).toMatchObject({ status: 'confirmed', proof: 'compiler' });
    expect(arrow(dir, { since: 'HEAD' }).change).toBeUndefined();
  });

  it('finds a call that is new, and one that has gone', () => {
    const without = OPEN.replace('    find("till").ring()\n', '');
    const added = shop(without);
    commit(added);
    writeFileSync(join(added, 'open.swift'), OPEN);
    compiled(added);
    expect(arrow(added, { since: 'HEAD' })).toMatchObject({ status: 'confirmed', change: { kind: 'added' } });

    const gone = shop();
    commit(gone);
    writeFileSync(join(gone, 'open.swift'), without);
    compiled(gone, {});
    const edge = { removed: true };
    expect(arrow(gone, { since: 'HEAD', edge })).toMatchObject({ status: 'confirmed', change: { kind: 'removed' } });
    // Compiled before the change instead: the same, and nothing to ask a build about code that isn't there.
    writeFileSync(join(gone, 'open.swift'), OPEN);
    compiled(gone);
    writeFileSync(join(gone, 'open.swift'), without);
    const was = arrow(gone, { since: 'HEAD', edge });
    expect(was).toMatchObject({ status: 'confirmed', change: { kind: 'removed' } });
    expect(was.askCompiler).toBeUndefined();
  });
});

describe('a build that failed', () => {
  it('confirms the calls it shows, but rules nothing out, and can still be asked again', () => {
    const dir = shop();
    compiled(dir, { calls: [CALL], partial: true });
    expect(arrow(dir)).toMatchObject({ status: 'confirmed', proof: 'compiler' });
    compiled(dir, { not: [{ from: FROM, to: TO, goes: ['bell.swift#Bell.ring'] }], partial: true });
    expect(arrow(dir)).toMatchObject({ status: 'confirmed', proof: 'name', askCompiler: true });
  });

  it('doesn\'t replace what an earlier one that finished said, unless code that it depends on changed', () => {
    const file = (hash: string, more = {}) => ({ hash, calls: [], maybe: [], not: [], ...more });
    const earlier = { 'open.swift': file('1', { calls: [CALL] }), 'till.swift': file('2') };
    const found = { 'open.swift': file('1', { partial: true }), 'bell.swift': file('3', { partial: true }) };
    const now = (till: string) => (f: string) => ({ 'open.swift': '1', 'till.swift': till, 'bell.swift': '3' })[f];
    expect(withEarlier(found, earlier, now('2'))).toEqual({ ...earlier, 'bell.swift': found['bell.swift'] });
    expect(withEarlier(found, earlier, now('changed'))).toEqual(found);
    // One that finished has the last word.
    const whole = { 'open.swift': file('1') };
    expect(withEarlier(whole, earlier, now('2'))['open.swift']).toEqual(file('1'));
    expect(withEarlier({}, { 'open.swift': file('1', { not: [{ from: FROM, to: TO, goes: ['bell.swift#Bell.ring'] }] }), 'till.swift': file('2') }, now('2'))).toEqual({ 'till.swift': file('2') });
  });
});

describe('a call from one shader to another', () => {
  const FILE = 'oven.swift';
  const SHADER = 'let source = """\n#include <metal_stdlib>\nfloat heat(float x) { return x; }\nfloat heat(int x) { return 1; }\nkernel void bake(uint at [[thread_position_in_grid]]) { heat(int(at)); }\n"""\n';
  const [BAKE, HEAT] = [`${FILE}#bake`, `${FILE}#heat(int)`];
  const bakes = (dir: string) => {
    const box = (id: string, symbol: string, line: number, text: string) => ({ id, area: 'a', name: id, symbol, evidence: [{ file: FILE, line, text }] });
    const r = parseMap({
      version: 1, question: 'q', areas: [{ id: 'a', label: 'Shop' }], absences: [], tour: [],
      nodes: [box('bake', BAKE, 5, 'kernel void bake('), box('heat', HEAT, 4, 'float heat(int x)')],
      edges: [{ id: 'e', from: 'bake', to: 'heat', kind: 'calls', label: 'heats', evidence: [{ file: FILE, line: 5, text: 'heat(int(at))' }] }],
    });
    if (!r.ok) throw new Error(r.problems.join('\n'));
    return check(r.map, dir).edges.e!;
  };

  it('is for the Metal compiler to settle, not the app\'s own build', () => {
    const dir = temp();
    writeFileSync(join(dir, FILE), SHADER);
    const named = { status: 'confirmed', proof: 'name', askCompiler: 'metal' };
    expect(bakes(dir)).toMatchObject(named);
    const nothing = { hash: hashText(SHADER), calls: [], maybe: [], not: [] };
    saveCompiled(dir, { [FILE]: nothing });
    expect(bakes(dir)).toMatchObject(named);
    saveCompiled(dir, { [FILE]: nothing }, { [FILE]: { ...nothing, calls: [{ from: BAKE, to: HEAT }] } });
    expect(bakes(dir)).toMatchObject({ status: 'confirmed', proof: 'compiler' });
    saveCompiled(dir, {}, { [FILE]: { ...nothing, not: [{ from: BAKE, to: HEAT, goes: [`${FILE}#heat`] }] } });
    expect(bakes(dir)).toMatchObject({ status: 'unconfirmed', reasons: [expect.stringContaining('the compiler says')] });
  });
});

describe('what the compiler said, kept', () => {
  it('is outside the repo, and is for that repo only', () => {
    const dir = shop();
    compiled(dir);
    expect(compilerDir(dir).startsWith(join(process.env.HOME!, '.cache/illuminate/builds/'))).toBe(true);
    expect(readCompiled(dir)?.files['open.swift']?.calls).toEqual([CALL]);
    expect(readCompiled(shop())).toBeNull();
  });

  it('counts for nothing when it is broken', () => {
    const dir = shop();
    compiled(dir);
    writeFileSync(join(compilerDir(dir), 'calls.json'), '{"version":1,');
    expect(readCompiled(dir)).toBeNull();
    expect(arrow(dir)).toMatchObject({ proof: 'name' });
  });
});
