// The Swift compiler's index as links between symbols. The index is written out by hand here, as the reader prints it;
// a real build is in the server's tests.
import { beforeAll, describe, expect, it } from 'vitest';
import type { FileFacts } from '../src/contracts/facts';
import { compiledCalls, parseSwiftIndex, type SwiftIndex } from '../src/facts/swift-index';
import { extractTreeSitter, initTreeSitter } from '../src/facts/treesitter';

beforeAll(async () => { await initTreeSitter(); });

/** Kinds as the index numbers them. */
const KIND = { struct: 6, class: 7, function: 17, method: 18, constructor: 22 };
type Said = { on: string; /** What on that line it is about (default: `name`). */ at?: string; name: string; usr: string; kind: keyof typeof KIND };
type Compiled = { defines?: Said[]; uses?: Said[]; /** Epoch ms. */ builtAt?: number };

/** What the reader prints for files whose lines are found by their text. Columns are UTF-8 bytes, as the compiler counts. */
function printed(files: Record<string, string>, said: [string, Compiled][], overrides: [string, string][] = []): string {
  const row = (file: string, what: 'D' | 'R', s: Said) => {
    const lines = files[file]!.split('\n');
    const line = lines.findIndex((l) => l.includes(s.on));
    if (line < 0) throw new Error(`no line has ${s.on}`);
    const start = lines[line]!.indexOf(s.on);
    const column = Buffer.byteLength(lines[line]!.slice(0, lines[line]!.indexOf(s.at ?? s.name.replace(/\(.*/, ''), start))) + 1;
    return [what, line + 1, column, KIND[s.kind], s.usr, s.name].join('\t');
  };
  return [
    ...said.flatMap(([file, c]) => [`F\t${c.builtAt ?? 1}\t/repo/${file}`, ...(c.defines ?? []).map((s) => row(file, 'D', s)), ...(c.uses ?? []).map((s) => row(file, 'R', s))]),
    ...overrides.map(([a, b]) => `O\t${a}\t${b}`),
  ].join('\n');
}
function linked(files: Record<string, string>, said: [string, Compiled][], overrides: [string, string][] = []) {
  const host = { files: () => Object.keys(files), read: (p: string) => files[p] ?? null };
  const facts: Record<string, FileFacts> = Object.fromEntries(Object.keys(files).map((p) => [p, extractTreeSitter(p, files[p]!, host).facts]));
  const index: SwiftIndex = parseSwiftIndex(printed(files, said, overrides), '/repo');
  const out = compiledCalls(index, facts, host.read);
  const show = (list: { from: string; to: string }[]) => list.map((c) => `${c.from} -> ${c.to}`);
  return { facts, of: (file: string) => ({ hash: out[file]!.hash, calls: show(out[file]!.calls), maybe: show(out[file]!.maybe), not: out[file]!.not }), files: Object.keys(out) };
}

const SHOP = {
  'a.swift': 'func open(_ things: [String: Any]) {\n    /* 🥐 é */ find("till").ring()\n}\n',
  'b.swift': 'struct Till {\n    func ring() {}\n}\nstruct Bell {\n    func ring() {}\n}\n',
};
const RINGS: Compiled = { defines: [{ on: 'func ring() {}', name: 'ring()', usr: 'till', kind: 'method' }] };

describe('the Swift compiler\'s index', () => {
  it('links a call to the declaration it names, wherever the line has characters of more than one byte', () => {
    const r = linked(SHOP, [['a.swift', { uses: [{ on: 'find("till").ring', at: 'ring', name: 'ring()', usr: 'till', kind: 'method' }] }], ['b.swift', RINGS]]);
    expect(r.of('a.swift')).toMatchObject({ hash: r.facts['a.swift']!.hash, calls: ['a.swift#open -> b.swift#Till.ring'], maybe: [] });
  });

  it('rules out what only shares the name, saying what is really called', () => {
    const files = { ...SHOP, 'b.swift': 'struct Till {\n    func ring() { }\n}\nstruct Bell {\n    func ring() {}\n}\n' };
    const defines: Said[] = [{ on: 'func ring() { }', name: 'ring()', usr: 'till', kind: 'method' }, { on: 'func ring() {}', name: 'ring()', usr: 'bell', kind: 'method' }];
    const uses: Said[] = [{ on: 'find("till").ring', at: 'ring', name: 'ring()', usr: 'till', kind: 'method' }];
    const r = linked(files, [['a.swift', { uses }], ['b.swift', { defines }]]);
    expect(r.of('a.swift').not).toEqual([{ from: 'a.swift#open', to: 'b.swift#Bell.ring', goes: ['b.swift#Till.ring'] }]);
    // The same call, reaching something of the standard library.
    const outside = linked(files, [['a.swift', { uses: [{ ...uses[0]!, usr: 'elsewhere' }] }], ['b.swift', { defines }]]);
    expect(outside.of('a.swift')).toMatchObject({ calls: [], not: [{ to: 'b.swift#Till.ring', goes: [] }, { to: 'b.swift#Bell.ring', goes: [] }] });
  });

  it('rules nothing out where #if left code out of the build, or where the compiler says nothing of that name', () => {
    const files = { 'a.swift': 'func open() {\n    find("till").ring()\n    #if os(Linux)\n    find("bell").ring()\n    #endif\n}\n', 'b.swift': SHOP['b.swift'] };
    const uses: Said[] = [{ on: 'find("till").ring', at: 'ring', name: 'ring()', usr: 'elsewhere', kind: 'method' }];
    expect(linked(files, [['a.swift', { uses }], ['b.swift', RINGS]]).of('a.swift').not).toEqual([]);
    expect(linked(SHOP, [['a.swift', {}], ['b.swift', RINGS]]).of('a.swift').not).toEqual([]);
  });

  it('keeps a call to a protocol as one that may reach each type that implements it', () => {
    const files = {
      'a.swift': 'func open(_ x: any Rings) {\n    x.ring()\n}\n',
      'b.swift': 'protocol Rings {\n    func ring()\n}\nstruct Till: Rings {\n    func ring() {}\n}\n',
    };
    const defines: Said[] = [{ on: 'func ring()', name: 'ring()', usr: 'rings', kind: 'method' }, { on: 'func ring() {}', name: 'ring()', usr: 'till', kind: 'method' }];
    const r = linked(files, [['a.swift', { uses: [{ on: 'x.ring', at: 'ring', name: 'ring()', usr: 'rings', kind: 'method' }] }], ['b.swift', { defines }]], [['till', 'rings']]);
    expect(r.of('a.swift')).toMatchObject({ calls: ['a.swift#open -> b.swift#Rings.ring'], maybe: ['a.swift#open -> b.swift#Till.ring'], not: [] });
  });

  it('links a constructor to the initialiser, and to its type', () => {
    const files = { 'a.swift': 'func open() {\n    _ = Till(1)\n}\n', 'b.swift': 'struct Till {\n    init(_ n: Int) {}\n}\n' };
    const defines: Said[] = [{ on: 'struct Till', name: 'Till', usr: 'type', kind: 'struct' }, { on: 'init(_', name: 'init(_:)', usr: 'init', kind: 'constructor' }];
    const uses: Said[] = [{ on: 'Till(1)', name: 'Till', usr: 'type', kind: 'struct' }, { on: 'Till(1)', at: 'Till', name: 'init(_:)', usr: 'init', kind: 'constructor' }];
    expect(linked(files, [['a.swift', { uses }], ['b.swift', { defines }]]).of('a.swift').calls.sort()).toEqual(['a.swift#open -> b.swift#Till', 'a.swift#open -> b.swift#Till.init']);
  });

  it('puts together a file compiled for two targets: what either calls counts, and only what both rule out is ruled out', () => {
    const elsewhere: Compiled = { uses: [{ on: 'find("till").ring', at: 'ring', name: 'ring()', usr: 'elsewhere', kind: 'method' }] };
    const till: Compiled = { uses: [{ ...elsewhere.uses![0]!, usr: 'till' }] };
    for (const both of [[elsewhere, till], [till, elsewhere]]) {
      const r = linked(SHOP, [...both.map((c): [string, Compiled] => ['a.swift', c]), ['b.swift', RINGS]]);
      expect(r.of('a.swift')).toMatchObject({ calls: ['a.swift#open -> b.swift#Till.ring'], not: [] });
    }
  });

  it('leaves out files that aren\'t in the repo\'s facts', () => {
    const text = 'F\t5\t/repo/gone.swift\nD\t1\t6\t17\tx\topen()\nF\t6\t/repo/b.swift';
    expect(parseSwiftIndex(text, '/repo').files.map((f) => [f.path, f.builtAt])).toEqual([['gone.swift', 5], ['b.swift', 6]]);
    expect(compiledCalls(parseSwiftIndex(text, '/repo'), {}, () => null)).toEqual({});
  });
});
