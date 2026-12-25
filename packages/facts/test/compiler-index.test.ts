// The compiler's index as links between symbols. The index is written out by hand here, as the reader prints it; a real
// build is in the server's tests.
import { beforeAll, describe, expect, it } from 'vitest';
import type { FileFacts } from '../src/contracts/facts';
import { compiledCalls, parseCompilerIndex, type CompilerIndex } from '../src/facts/compiler-index';
import { extractTreeSitter, initTreeSitter } from '../src/facts/treesitter';

beforeAll(async () => { await initTreeSitter(); });

/** Kinds as the index numbers them. */
const KIND = { struct: 6, class: 7, function: 12, method: 16, constructor: 22 };
type Said = { on: string; /** What on that line it is about (default: `name`). */ at?: string; name: string; usr: string; kind: keyof typeof KIND };
type Compiled = { defines?: Said[]; /** Without its code. */ declares?: Said[]; uses?: Said[]; /** Epoch ms. */ builtAt?: number };

/** What the reader prints for files whose lines are found by their text. Columns are UTF-8 bytes, as the compiler counts. */
function printed(files: Record<string, string>, said: [string, Compiled][], overrides: [string, string][] = []): string {
  const row = (file: string, what: 'D' | 'C' | 'R', s: Said) => {
    const lines = files[file]!.split('\n');
    const line = lines.findIndex((l) => l.includes(s.on));
    if (line < 0) throw new Error(`no line has ${s.on}`);
    const start = lines[line]!.indexOf(s.on);
    const column = Buffer.byteLength(lines[line]!.slice(0, lines[line]!.indexOf(s.at ?? s.name.replace(/\(.*/, ''), start))) + 1;
    return [what, line + 1, column, KIND[s.kind], s.usr, s.name].join('\t');
  };
  return [
    ...said.flatMap(([file, c], i) => [`F\t${c.builtAt ?? 1}\trecord${i}\t/repo/${file}`, ...(c.defines ?? []).map((s) => row(file, 'D', s)), ...(c.declares ?? []).map((s) => row(file, 'C', s)), ...(c.uses ?? []).map((s) => row(file, 'R', s))]),
    ...overrides.map(([a, b]) => `O\t${a}\t${b}`),
  ].join('\n');
}
function linked(files: Record<string, string>, said: [string, Compiled][], overrides: [string, string][] = []) {
  const host = { files: () => Object.keys(files), read: (p: string) => files[p] ?? null };
  const facts: Record<string, FileFacts> = Object.fromEntries(Object.keys(files).map((p) => [p, extractTreeSitter(p, files[p]!, host).facts]));
  const index: CompilerIndex = parseCompilerIndex(printed(files, said, overrides), '/repo');
  const out = compiledCalls(index, facts, host.read);
  const show = (list: { from: string; to: string }[]) => list.map((c) => `${c.from} -> ${c.to}`);
  return { facts, of: (file: string) => ({ hash: out[file]!.hash, calls: show(out[file]!.calls), maybe: show(out[file]!.maybe), not: out[file]!.not }), files: Object.keys(out) };
}

const SHOP = {
  'a.swift': 'func open(_ things: [String: Any]) {\n    /* 🥐 é */ find("till").ring()\n}\n',
  'b.swift': 'struct Till {\n    func ring() {}\n}\nstruct Bell {\n    func ring() {}\n}\n',
};
const RINGS: Compiled = { defines: [{ on: 'func ring() {}', name: 'ring()', usr: 'till', kind: 'method' }] };

describe('the index of Swift', () => {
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
    const text = 'F\t5\tr1\t/repo/gone.swift\nD\t1\t6\t17\tx\topen()\nF\t6\tr2\t/repo/b.swift';
    expect(parseCompilerIndex(text, '/repo').files.map((f) => [f.path, f.builtAt])).toEqual([['gone.swift', 5], ['b.swift', 6]]);
    expect(compiledCalls(parseCompilerIndex(text, '/repo'), {}, () => null)).toEqual({});
  });
});

describe('the index of C, C++ and Objective-C', () => {
  const OVEN = {
    'oven.h': 'struct Oven {\n  Oven(int racks);\n  void heat(int n);\n  void heat(char c);\n};\n',
    'oven.cc': '#include "oven.h"\nOven::Oven(int racks) {}\nvoid Oven::heat(int n) {}\nvoid Oven::heat(char c) {}\n',
  };
  const type: Said = { on: 'struct Oven', at: 'Oven', name: 'Oven', usr: 'c:@S@Oven', kind: 'struct' };
  const make: Said = { on: 'Oven(int racks)', name: 'Oven', usr: 'c:@S@Oven@F@Oven#I#', kind: 'constructor' };
  const byNumber: Said = { on: 'heat(int n)', name: 'heat', usr: 'int', kind: 'method' };
  const byLetter: Said = { on: 'heat(char c)', name: 'heat', usr: 'char', kind: 'method' };
  const header: [string, Compiled] = ['oven.h', { defines: [type], declares: [make, byNumber, byLetter] }];
  const code: [string, Compiled] = ['oven.cc', { defines: [{ ...make, on: 'Oven::Oven(', at: 'Oven(' }, byNumber, byLetter] }];
  const heats = (on: string, usr = 'char'): Said => ({ on, at: 'heat', name: 'heat', usr, kind: 'method' });

  it('leads to a function\'s code, or to its declaration when its code wasn\'t compiled', () => {
    const files = { ...OVEN, 'a.cc': '#include "oven.h"\nvoid bake(Oven& o) { o.heat(\'c\'); }\n' };
    const uses = [heats('o.heat')];
    expect(linked(files, [['a.cc', { uses }], header, code]).of('a.cc').calls).toEqual(['a.cc#bake -> oven.cc#Oven.heat(char)']);
    const { 'oven.cc': _, ...without } = files;
    expect(linked(without, [['a.cc', { uses }], header]).of('a.cc').calls).toEqual(['a.cc#bake -> oven.h#Oven.heat(char)']);
  });

  it('links a constructor to its type, which isn\'t written there', () => {
    const files = { ...OVEN, 'a.cc': '#include "oven.h"\nvoid bake() { Oven mine(3); }\n' };
    const uses: Said[] = [{ on: 'Oven mine', at: 'Oven', name: 'Oven', usr: type.usr, kind: 'struct' }, { ...make, on: 'mine(3)', at: 'mine' }];
    expect(linked(files, [['a.cc', { uses }], header, code]).of('a.cc').calls.sort()).toEqual(['a.cc#bake -> oven.cc#Oven.Oven', 'a.cc#bake -> oven.h#Oven']);
  });

  it('rules an overload out only where it says something at every place the name is written', () => {
    const not = (body: string, uses = [heats('o.heat(k)')]) =>
      linked({ ...OVEN, 'a.cc': `#include "oven.h"\nvoid bake(Oven& o, char k) {\n  o.heat(k);\n${body}}\n` }, [['a.cc', { uses }], header, code]).of('a.cc').not.map((n) => n.to);
    expect(not('')).toEqual(['oven.cc#Oven.heat']);
    // Left out of this build, or only worked out where a template is used: the index has nothing there.
    for (const directive of ['#if HOT', '#ifdef HOT', '#ifndef COLD', '# if HOT']) expect(not(`${directive}\n  o.heat(3);\n#endif\n`)).toEqual([]);
    // An `#if` around something else doesn't matter.
    expect(not('#ifdef HOT\n  o.stop();\n#endif\n')).toEqual(['oven.cc#Oven.heat']);
  });

  it('never rules out a constructor, which can run wherever its type is named', () => {
    const files = { ...OVEN, 'a.cc': '#include "oven.h"\nauto bake() { return std::make_shared<Oven>(3); }\n' };
    const uses: Said[] = [{ on: 'Oven>(3)', at: 'Oven', name: 'Oven', usr: type.usr, kind: 'struct' }];
    const r = linked(files, [['a.cc', { uses }], header, code]);
    expect(r.facts['a.cc']!.calls.map((c) => c.to)).toContain('oven.cc#Oven.Oven');
    expect(r.of('a.cc').not).toEqual([]);
  });

  it('rules nothing out by a name that leads to a function of this repo it can\'t place, or into a template made for some type', () => {
    const files = { ...OVEN, 'a.cc': '#include "oven.h"\nvoid bake(Oven& o, char k) {\n  o.heat(k);\n}\n' };
    const not = (usr: string, more: Compiled = {}) => linked(files, [['a.cc', { uses: [heats('o.heat(k)', usr)], ...more }], header, code]).of('a.cc').not;
    expect(not('elsewhere')).not.toEqual([]);
    expect(not('c:@S@Pot>#I@F@heat#')).toEqual([]);
    expect(not('hidden', { defines: [{ on: 'o.heat(k)', at: 'k)', name: 'heat', usr: 'hidden', kind: 'method' }] })).toEqual([]);
  });

  it('takes no notice of a message clang only guessed at, unlike one from Swift', () => {
    const files = { 'a.m': '@implementation Till\n- (void)ring {}\n@end\nvoid open(id thing) { [thing ring]; }\n' };
    const row = (file: string, what: string) => `F\t1\tr\t/repo/${file}\nD\t2\t9\t16\tring\tring\n${what}\t4\t30\t16\tring\tring`;
    const host = { files: () => ['a.m'], read: () => files['a.m'] };
    const facts = { 'a.m': extractTreeSitter('a.m', files['a.m'], host).facts };
    const calls = (what: string) => compiledCalls(parseCompilerIndex(row('a.m', what), '/repo'), facts, host.read)['a.m']!.calls;
    expect([calls('R').length, calls('G').length]).toEqual([1, 0]);
    expect(parseCompilerIndex(row('b.swift', 'G'), '/repo').files[0]!.references.length).toBe(1);
  });

  it('makes no call of a function that is only handed over by name', () => {
    const files = { 'a.c': 'void ring(int n) {}\nvoid open(void) { every(ring); }\nvoid shut(void) { every(ring); ring(1); }\n' };
    const text = ['F\t1\tr\t/repo/a.c', 'D\t1\t6\t12\tring\tring', 'D\t2\t6\t12\topen\topen', 'U\t2\t25\t12\tring\tring', 'D\t3\t6\t12\tshut\tshut', 'U\t3\t25\t12\tring\tring', 'R\t3\t32\t12\tring\tring'].join('\n');
    const facts = { 'a.c': extractTreeSitter('a.c', files['a.c'], { files: () => ['a.c'], read: () => files['a.c'] }).facts };
    expect(compiledCalls(parseCompilerIndex(text, '/repo'), facts, () => files['a.c'])['a.c']).toMatchObject({ calls: [{ from: 'a.c#shut', to: 'a.c#ring' }], maybe: [{ from: 'a.c#open', to: 'a.c#ring' }], not: [] });
  });

  it('settles on no overload where a template\'s call could reach each, all of which clang names', () => {
    const files = { ...OVEN, 'a.cc': '#include "oven.h"\ntemplate <class T> void bake(Oven& o, T t) {\n  o.heat(t);\n}\n' };
    const r = linked(files, [['a.cc', { uses: [heats('o.heat(t)', 'int'), heats('o.heat(t)', 'char')] }], header, code]).of('a.cc');
    expect(r).toMatchObject({ calls: [], maybe: ['a.cc#bake -> oven.cc#Oven.heat', 'a.cc#bake -> oven.cc#Oven.heat(char)'], not: [] });
  });

  it('settles on no function by a call in a template that can also reach one beside the type it is made for', () => {
    // `bake(loaf)` calls `shop::ring`, and clang names only the `ring` that is there when it reads the template.
    const said = (bake: string, usr = 'c:@FT@>1#Tbake#t0.0#v#') => {
      const files = { 'a.cc': `void ring(int n) {}\n${bake}\nnamespace shop { struct Loaf {}; void ring(Loaf l) {} }\n` };
      const defines: Said[] = [{ on: 'ring(int n)', name: 'ring', usr: 'int', kind: 'function' }, { on: bake, at: 'bake', name: 'bake', usr, kind: 'function' }, { on: 'ring(Loaf l)', name: 'ring', usr: 'loaf', kind: 'function' }];
      const r = linked(files, [['a.cc', { defines, uses: [{ on: bake, at: 'ring', name: 'ring', usr: 'int', kind: 'function' }] }]]).of('a.cc');
      return [r.calls, r.maybe, r.not.map((n) => n.to)];
    };
    const open = [[], ['a.cc#bake -> a.cc#ring'], []];
    expect(said('template <class T> void bake(T t) { ring(t); }')).toEqual(open);
    expect(said('void bake() { auto each = [](auto t) { ring(t); }; }', 'c:@F@bake#')).toEqual(open);
    // With its whole name, or outside a template, it is the one clang names.
    expect(said('template <class T> void bake(T t) { ::ring(t); }').slice(0, 2)).toEqual([['a.cc#bake -> a.cc#ring'], []]);
    expect(said('void bake(int t) { ring(t); }', 'c:@F@bake#I#')).toEqual([['a.cc#bake -> a.cc#ring'], [], ['a.cc#ring(Loaf)']]);
  });

  it('doesn\'t take the type a template is made for by default for the only one', () => {
    const files = { 'a.cc': 'struct Till {\n  static void ring(int n) {} // till\n};\nstruct Bell {\n  static void ring(int n) {} // bell\n};\ntemplate <class T = Till> void open() { T::ring(1); }\n' };
    const ring = (on: string, usr: string): Said => ({ on, at: 'ring', name: 'ring', usr, kind: 'method' });
    const defines: Said[] = [ring('ring(int n) {} // till', 'till'), ring('ring(int n) {} // bell', 'bell'), { on: 'void open', at: 'open', name: 'open', usr: 'c:@FT@>1#Topen#v#', kind: 'function' }];
    const r = linked(files, [['a.cc', { defines, uses: [ring('T::ring(1)', 'till')] }]]);
    expect(r.facts['a.cc']!.maybe!.map((m) => m.to)).toContain('a.cc#Bell.ring');
    expect(r.of('a.cc')).toMatchObject({ calls: [], maybe: ['a.cc#open -> a.cc#Till.ring'], not: [] });
  });

  it('rules out no class that may follow a template by a call of a virtual method, since clang doesn\'t say that it does', () => {
    const files = { 'a.cc': 'struct Sink {\n  virtual void empty() {}\n};\ntemplate <class M> struct Safe : Sink {};\ntemplate <class M> struct File : Safe<M> {\n  void empty() override {} // file\n};\nstruct Null : Safe<int> {\n  void empty() override {} // null\n};\nstruct Bin {\n  void empty() {} // bin\n};\nvoid flush(Sink& s) { s.empty(); }\n' };
    const empty = (on: string, usr: string): Said => ({ on, at: 'empty', name: 'empty', usr, kind: 'method' });
    const defines = [empty('virtual void empty', 'c:@S@Sink@F@empty#'),empty('empty() override {} // file', 'c:@ST>1#T@File@F@empty#'), empty('empty() override {} // null', 'c:@S@Null@F@empty#'), empty('empty() {} // bin', 'c:@S@Bin@F@empty#')];
    const text = printed(files, [['a.cc', { defines, uses: [empty('s.empty(); }', 'c:@S@Sink@F@empty#')] }]], [['c:@S@Null@F@empty#', 'c:@S@Safe>#I@F@empty#']]);
    const host = { files: () => ['a.cc'], read: () => files['a.cc'] };
    const own = extractTreeSitter('a.cc', files['a.cc'], host).facts;
    const facts = { 'a.cc': { ...own, maybe: ['File', 'Null', 'Bin'].map((c) => ({ from: 'a.cc#flush', to: `a.cc#${c}.empty` })) } };
    const not = (row: string) => compiledCalls(parseCompilerIndex(row, '/repo'), facts, host.read)['a.cc']!.not.map((n) => n.to);
    expect(not(text)).toEqual(['a.cc#File.empty', 'a.cc#Null.empty', 'a.cc#Bin.empty']);
    expect(not(text.replace(/^R/m, 'V'))).toEqual(['a.cc#Bin.empty']);
  });

  it('keeps an Objective-C message open to every class with that method', () => {
    const files = { 'a.m': 'void open(void) { [find() ring]; }\n', 'b.m': '@implementation LoudTill\n- (void)ring {}\n@end\n' };
    // A subclass can have it in a category, and then the index doesn't tie it to the method it runs instead of.
    const defines: Said[] = [{ on: '- (void)ring {}', at: 'ring', name: 'ring', usr: 'c:objc(cs)LoudTill(im)ring', kind: 'method' }];
    const r = linked(files, [['a.m', { uses: [{ on: '[find() ring]', at: 'ring]', name: 'ring', usr: 'c:objc(cs)Till(im)ring', kind: 'method' }] }], ['b.m', { defines }]]);
    expect(r.facts['a.m']!.maybe).toEqual([{ from: 'a.m#open', to: 'b.m#LoudTill.ring' }]);
    expect(r.of('a.m').not).toEqual([]);
    // So can a follower of a protocol written in Swift.
    const swift = linked(files, [['a.m', { uses: [{ on: '[find() ring]', at: 'ring]', name: 'ring', usr: 'c:@M@Bakery@objc(pl)Rings(im)ring', kind: 'method' }] }], ['b.m', { defines }]]);
    expect(swift.of('a.m').not).toEqual([]);
  });

  it('keeps apart functions of one name in two programs', () => {
    const files = { 'a.c': 'void usage(void) {}\nint main(void) { usage(); }\n', 'b.c': 'void usage(void) {}\nint main(void) { usage(); }\n' };
    const of: Compiled = { defines: [{ on: 'void usage', at: 'usage', name: 'usage', usr: 'usage', kind: 'function' }], uses: [{ on: 'usage(); }', name: 'usage', usr: 'usage', kind: 'function' }] };
    const r = linked(files, [['a.c', of], ['b.c', of]]);
    expect([r.of('a.c').calls, r.of('b.c').calls]).toEqual([['a.c#main -> a.c#usage'], ['b.c#main -> b.c#usage']]);
  });

  it('reads a header once, however many files include it, as new as the last of them', () => {
    const text = 'F\t5\tr1\t/repo/oven.h\nD\t1\t8\t6\tx\tOven\nF\t9\tr1\t/repo/oven.h\nF\t2\tr1\t/repo/oven.h\nF\t3\tr2\t/repo/oven.h';
    expect(parseCompilerIndex(text, '/repo').files.map((f) => [f.builtAt, f.definitions.length])).toEqual([[9, 1], [3, 0]]);
  });
});
