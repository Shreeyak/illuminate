// What the checker does for a Swift app: change labels, proposals built since, and which boxes open or have variations.
// Uses the bakery fixture of @illuminate/facts (a package of two modules, and an app beside it).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initTreeSitter } from '@illuminate/facts';
import { createBaseReader } from '../src/base';
import { check } from '../src/check';
import { codeOf } from '../src/code';
import { parseMap, type CodeMap } from '../src/format';
import { openable, variantsOf } from '../src/inside';

const APP = fileURLToPath(new URL('../../facts/test/fixture-swift', import.meta.url));
const OVEN = 'Sources/BakeryCore/Oven.swift';
const HEAT = 'Sources/BakeryCore/Oven+Heat.swift';
const KITCHEN = 'Sources/BakeryCore/Kitchen.swift';

beforeAll(async () => { await initTreeSitter(); });
const tmp: string[] = [];
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
function bakery(): string {
  const dir = mkdtempSync(join(tmpdir(), 'illuminate-swift-'));
  tmp.push(dir);
  cpSync(APP, dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'the bakery');
  return dir;
}
const edit = (dir: string, file: string, change: (text: string) => string) => {
  const was = readFileSync(join(dir, file), 'utf8');
  const now = change(was);
  if (was === now) throw new Error(`${file} didn't change`);
  writeFileSync(join(dir, file), now);
};

/** A box for a function, citing the first line of the file that has `text`. */
const box = (dir: string, id: string, symbol: string, text: string, extra: Record<string, unknown> = {}) => {
  const file = symbol.slice(0, symbol.indexOf('#'));
  const line = readFileSync(join(dir, file), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
  return { id, area: 'a', name: id, symbol, evidence: [{ file, line, text }], ...extra };
};
const arrow = (dir: string, id: string, from: string, to: string, file: string, text: string) => ({
  id, from, to, kind: 'calls', label: 'calls', evidence: [{ file, line: readFileSync(join(dir, file), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1, text }],
});
const mapOf = (nodes: unknown[], extra: Record<string, unknown> = {}): CodeMap => {
  const r = parseMap({ version: 1, question: 'q', areas: [{ id: 'a', label: 'App' }], nodes, edges: [], absences: [], tour: [], ...extra });
  if (!r.ok) throw new Error(r.problems.join('\n'));
  return r.map;
};
const kinds = (group: Record<string, { change?: { kind: string } }>) => Object.fromEntries(Object.entries(group).map(([id, c]) => [id, c.change?.kind ?? null]));

describe('a map of a change to Swift code', () => {
  it('tells new, changed and untouched functions apart in files that were already there, and new calls between files', () => {
    const dir = bakery();
    edit(dir, KITCHEN, (t) => t.replace('        store.save(order)\n', '        store.save(order)\n        oven2.clean()\n').replace('    func plan(for', '    private let oven2 = Oven.shared\n\n    func plan(for'));
    edit(dir, HEAT, (t) => t.replace('    func reset() {', '    func clean() {\n        fill(0)\n    }\n\n    func reset() {'));
    const nodes = [
      box(dir, 'serve', `${KITCHEN}#Kitchen.serve`, 'public func serve'),
      box(dir, 'clean', `${HEAT}#Oven.clean`, 'func clean()'),
      box(dir, 'fill', `${HEAT}#Oven.fill`, 'func fill('),
      box(dir, 'take', `${OVEN}#Pantry.take`, 'func take('),
    ];
    const edges = [arrow(dir, 'new', 'serve', 'clean', KITCHEN, 'oven2.clean()'), arrow(dir, 'old', 'serve', 'take', KITCHEN, 'pantry.take(500)'), arrow(dir, 'inner', 'clean', 'fill', HEAT, 'fill(0)')];
    const r = check(mapOf(nodes, { edges, since: 'HEAD' }), dir);
    expect(r.summary).toMatchObject({ claims: 7, confirmed: 7 });
    expect(kinds(r.nodes)).toEqual({ serve: 'changed', clean: 'added', fill: null, take: null });
    expect(r.nodes.serve!.change!.diff).toContain('+         oven2.clean()');
    // The old call is there in both versions only if the commit's own files say what `pantry` is.
    expect(kinds(r.edges)).toEqual({ new: 'added', old: null, inner: 'added' });
  });

  it('reads a commit by its own files, not by what is on disk now', () => {
    const dir = bakery();
    // The type moves to a file the commit doesn't have, and its old file goes.
    writeFileSync(join(dir, 'Sources/BakeryCore/Heat.swift'), readFileSync(join(dir, HEAT), 'utf8'));
    rmSync(join(dir, HEAT));
    const nodes = [box(dir, 'finish', `${OVEN}#Oven.finish`, 'private func finish'), box(dir, 'reset', 'Sources/BakeryCore/Heat.swift#Oven.reset', 'func reset()'), box(dir, 'bake', `${OVEN}#Oven.bake`, 'public func bake')];
    const r = check(mapOf(nodes, { since: 'HEAD', edges: [arrow(dir, 'e', 'finish', 'reset', OVEN, 'reset()'), arrow(dir, 'same', 'bake', 'finish', OVEN, 'self?.finish(loaf)')] }), dir);
    expect(kinds(r.nodes)).toEqual({ finish: null, reset: 'added', bake: null });
    expect(kinds(r.edges)).toEqual({ e: 'added', same: null });
  });

  it('keeps overloads apart when a new one is written above the old one', () => {
    const dir = bakery();
    edit(dir, OVEN, (t) => t.replace('    func add(_ rack: Rack)', '    func add(all racks: [Rack]) { for r in racks { add(r) } }\n    func add(_ rack: Rack)'));
    const nodes = [box(dir, 'all', `${OVEN}#Oven.add`, 'func add(all racks'), box(dir, 'one', `${OVEN}#Oven.add(_:)`, 'func add(_ rack'), box(dir, 'count', `${OVEN}#Oven.add(count:)`, 'func add(count')];
    const r = check(mapOf(nodes, { since: 'HEAD' }), dir);
    expect(r.summary.unconfirmed).toBe(0);
    expect(kinds(r.nodes)).toEqual({ all: 'added', one: null, count: null });
  });

  it('reads many files of a commit at once, the same as one at a time', () => {
    const dir = bakery();
    const files = [OVEN, HEAT, KITCHEN, 'nope.swift', 'Package.swift'];
    const [together, apart] = [createBaseReader(dir, 'HEAD')!, createBaseReader(dir, 'HEAD')!];
    together.preload(files);
    writeFileSync(join(dir, OVEN), '// changed\n');
    for (const f of files) expect(together.read(f)).toEqual(apart.read(f));
    expect(together.text(OVEN)).toContain('final class Oven');
    // Reading many at once leaves secrets out too.
    writeFileSync(join(dir, '.env'), 'KEY=not-a-real-key\n');
    git(dir, 'add', '-f', '.env');
    git(dir, 'commit', '-q', '-m', 'a secret');
    const guarded = createBaseReader(dir, 'HEAD')!;
    guarded.preload(['.env', OVEN, KITCHEN]);
    expect(guarded.has('.env')).toBe(true);
    expect(guarded.read('.env')).toEqual({ ok: false, reason: 'secret files are never read' });
    // From a folder inside the repo, paths are that folder's.
    const inner = createBaseReader(join(dir, 'Sources'), 'HEAD')!;
    inner.preload(['BakeryCore/Oven.swift', 'BakeryCore/Kitchen.swift']);
    expect(inner.text('BakeryCore/Kitchen.swift')).toContain('final class Kitchen');
  });
});

describe('a plan for Swift code, reopened after it is built', () => {
  it('goes from pending to done as the functions and calls appear', () => {
    const dir = bakery();
    const add = { kind: 'add' };
    const nodes = [
      box(dir, 'serve', `${KITCHEN}#Kitchen.serve`, 'public func serve'),
      { id: 'till', area: 'a', name: 'Till', symbol: 'Sources/BakeryCore/Till.swift#Till', proposed: add },
      { id: 'charge', area: 'a', name: 'Charge', symbol: 'Sources/BakeryCore/Till.swift#Till.charge', proposed: add },
      { id: 'total', area: 'a', name: 'Total', symbol: `${KITCHEN}#Order.total`, proposed: add },
    ];
    const edges = ['charge', 'total', 'till'].map((to) => ({ id: `e-${to}`, from: 'serve', to, kind: 'calls', label: 'uses', proposed: add }));
    const map = mapOf(nodes, { edges });
    expect(check(map, dir).summary.proposals).toEqual({ pending: 6, done: 0 });
    writeFileSync(join(dir, 'Sources/BakeryCore/Till.swift'), 'actor Till {\n    func charge(_ order: Order) async {}\n}\n');
    edit(dir, KITCHEN, (t) => t.replace('    public var kind: Loaf.Kind\n', '    public var kind: Loaf.Kind\n    var total: Int { minutes * 2 }\n').replace('        store.save(order)\n', '        store.save(order)\n        await Till().charge(order)\n        _ = order.total\n'));
    expect(check(map, dir).summary.proposals).toEqual({ pending: 0, done: 6 });
  });
});

describe('what a Swift box opens into', () => {
  const kitchen = () => mapOf([box(APP, 'serve', `${KITCHEN}#Kitchen.serve`, 'public func serve'), box(APP, 'plan', `${KITCHEN}#Kitchen.plan`, 'func plan(for'), box(APP, 'view', 'App/Orders/CounterView.swift#CounterView.body', 'VStack {')]);

  it('follows calls across files, and counts a type and its initialiser once', () => {
    const dir = bakery();
    const open = openable(kitchen(), APP);
    // `Pantry.take` is called too, but it is a small helper.
    expect(open.serve!.functions).toEqual([`${OVEN}#Oven.bake`, `${KITCHEN}#OrderStore.save`, 'Sources/BakeryTypes/Loaf.swift#Loaf', `${OVEN}#Oven.finish`]);
    writeFileSync(join(dir, 'till.swift'), `func open() { _ = Till(coins: 1) }\nstruct Till {\n  let coins: Int\n  init(coins: Int) {\n    let a = coins\n    let b = a + 1\n    self.coins = b\n  }\n}\n`);
    expect(openable(mapOf([box(dir, 'o', 'till.swift#open', 'func open')]), dir, { min: 1 }).o!.functions).toEqual(['till.swift#Till']);
  });

  it('finds the kinds a switch over an enum picks between', () => {
    expect(variantsOf(kitchen(), APP)).toEqual({ plan: { names: ['rye', 'wheat', 'spelt'], how: 'cases' } });
  });

  it('leaves out a switch over a state, and finds named entries and compared kinds', () => {
    const dir = bakery();
    writeFileSync(join(dir, 'a.swift'), `
func state(_ s: Door) {
  switch s.doorState {
  case .open: a()
  case .shut, .stuck: b()
  }
}
func nested(_ x: X) {
  switch x.kind {
  case .one(let n):
    switch n { case .p: a(); case .q: b() }
  case let .two(n) where n > 1: b()
  case .three: a()
  }
}
func plans() -> [Plan] {
  [Plan(id: "free", price: 0), Plan(id: "team", price: 5), Plan(id: "firm", price: 9)]
}
func field(_ p: Plan) {
  if p.tier == .low { a() } else if p.tier == .mid || p.tier == .top { b() }
}
`);
    edit(dir, 'a.swift', (t) => `${t}func words(_ newState: String, _ tool: String) {
  switch newState {
  case "lost": a()
  case "found": b()
  case "still": a()
  }
}
func tools(_ tool: String) {
  switch tool {
  case "pan": a()
  case "brush", "rub": b()
  }
}
enum BakePhase { case idle, rising, burnt }
func hidden(_ p: BakePhase) {
  if p == .idle { a() } else if p == .rising || p == .burnt { b() }
}
`);
    const nodes = ['state', 'nested', 'plans', 'field', 'words', 'tools', 'hidden'].map((f) => box(dir, f, `a.swift#${f}`, `func ${f}(`));
    expect(variantsOf(mapOf(nodes), dir)).toEqual({
      nested: { names: ['one', 'two', 'three'], how: 'cases' },
      plans: { names: ['free', 'team', 'firm'], how: 'list' },
      field: { names: ['low', 'mid', 'top'], how: 'field' },
      tools: { names: ['pan', 'brush', 'rub'], how: 'cases' },
    });
  });

  it('shows a box its own function', () => {
    const view = codeOf(kitchen(), APP, 'plan')!;
    expect(view.blocks).toHaveLength(1);
    expect(view.blocks[0]).toMatchObject({ name: 'Kitchen.plan', whole: true });
    expect(view.blocks[0]!.lines[0]).toContain('func plan(for kind');
  });
});
