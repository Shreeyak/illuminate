// Swift with web-tree-sitter, producing the same FileFacts as the other languages. The fixture is a made-up bakery: a
// package of two modules with tests, and an app beside it that uses them.
import { beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FileFacts } from '../src/contracts/facts';
import { diffSymbols } from '../src/facts/diff';
import { extractTreeSitter, initTreeSitter } from '../src/facts/treesitter';
import { scanRepoFacts } from '../src/scan';

const SWIFT = fileURLToPath(new URL('./fixture-swift', import.meta.url));
const CORE = 'Sources/BakeryCore';
const LOAF = 'Sources/BakeryTypes/Loaf.swift';

beforeAll(async () => { await initTreeSitter(); });

const names = (f: FileFacts) => f.symbols.map((s) => `${s.kind} ${s.name}${s.exported ? '' : ' (private)'}`);
/** What `from` calls, with the file left out when it is the same one. */
const callsFrom = (f: FileFacts, from: string) => f.calls.filter((c) => c.from === (from ? `${f.path}#${from}` : f.path)).map((c) => c.to.replace(`${f.path}#`, '#'));

/** Facts for files given as text, as if they were a repo. */
function factsOf(files: Record<string, string>, path = Object.keys(files)[0]!) {
  return extractTreeSitter(path, files[path]!, { files: () => Object.keys(files), read: (p) => files[p] ?? null });
}
const callsIn = (files: Record<string, string>, path?: string) => factsOf(files, path).facts.calls.map((c) => `${c.from} -> ${c.to}`);

describe('Swift symbols', () => {
  const facts = () => scanRepoFacts(SWIFT).fileFacts;

  it('names functions, methods, initialisers, computed properties, nested types and members of extensions', () => {
    expect(names(facts()[`${CORE}/Oven.swift`]!)).toEqual([
      'class OvenError', 'property OvenError.cold', 'property OvenError.busy',
      'class Oven', 'property Oven.shared', 'property Oven.timer (private)', 'property Oven.racks (private)', 'property Oven.onDone',
      'method Oven.init', 'method Oven.init(racks:)', 'method Oven.temperature', 'method Oven.sensor (private)', 'method Oven.bake',
      'method Oven.finish (private)', 'function Oven.finish.ring', 'method Oven.add', 'method Oven.add(count:)', 'method Oven.deinit',
      'class Oven.Sensor', 'property Oven.Sensor.channel', 'method Oven.Sensor.read',
      'function log', 'function log(_:level:)',
      'class Pantry', 'property Pantry.flour', 'method Pantry.note', 'method Pantry.subscript', 'method Pantry.take',
    ]);
    expect(names(facts()[LOAF]!)).toEqual(expect.arrayContaining(['type Baking', 'method Baking.bake', 'property Baking.temperature', 'class Baking~2', 'method Baking.coolDown', 'class Loaf.Kind']));
    // An extension in a file of its own has the type's name there.
    expect(names(facts()[`${CORE}/Oven+Heat.swift`]!)).toEqual(expect.arrayContaining(['class Oven', 'method Oven.preheat', 'class Oven.Sensor', 'method Oven.Sensor.calibrate']));
  });

  it('gives spans and parents, and finds the entry point', () => {
    const f = facts()[`${CORE}/Oven.swift`]!;
    const read = f.symbols.find((s) => s.name === 'Oven.Sensor.read')!;
    expect(readFileSync(`${SWIFT}/${f.path}`, 'utf8').slice(read.span.start, read.span.end)).toBe('func read() -> Double { Double(channel) }');
    expect(read.parent).toBe(`${f.path}#Oven.Sensor`);
    expect(facts()['App/BakeryApp.swift']!.entries).toEqual([{ id: 'entry:main:App/BakeryApp.swift', kind: 'main', file: 'App/BakeryApp.swift', symbol: 'App/BakeryApp.swift#BakeryApp', label: 'App/BakeryApp.swift' }]);
    expect(factsOf({ 'Sources/tool/main.swift': 'print("hi")\n' }).facts.entries.map((e) => e.id)).toEqual(['entry:main:Sources/tool/main.swift']);
  });

  it('tells a changed body from a changed signature, and ignores formatting', () => {
    const src = readFileSync(`${SWIFT}/${CORE}/Oven+Heat.swift`, 'utf8');
    const symbols = (text: string) => factsOf({ 'a.swift': text }).facts.symbols;
    const d = diffSymbols(symbols(src), symbols(src.replace('fill(0)', 'fill(9)').replace('preheat(to degrees: Int)', 'preheat(to degrees: Double)').replace('func beep() {}', 'func beep()   {}')));
    expect(d.sig).toEqual(['a.swift#Oven.preheat']);
    expect(d.body).toEqual(['a.swift#Oven', 'a.swift#Oven.reset']);
    expect(d.added).toEqual([]);
  });

  it('keeps every function around code the grammar can\'t read', () => {
    const r = factsOf({ 'a.swift': 'func before() {}\nfunc drain(_ src: Source) async throws {\n  nonisolated(unsafe) let n = 1\n  while let x = try await src.next() { x.use() }\n  if n > 0, let y = await src.next() { y.use() }\n}\nfunc after() { before() }\n' });
    expect(r.parsed).toBe(true);
    expect(r.facts.symbols.map((s) => s.name)).toEqual(['before', 'drain', 'after']);
    expect(factsOf({ 'a.swift': 'func broken( {\n' }).parsed).toBe(false);
  });

  it.each([
    ['a value of type Void', 'func bake() { finish(.success(())); resume(returning: ()) }', ['bake']],
    ['a property wrapper with empty arguments', 'struct Order {\n  @Option() var name: String\n  func send() {}\n}', ['Order', 'Order.name', 'Order.send']],
    ['a macro with a type', 'func rye() { fetch(#Predicate<Loaf> { $0.kind == "rye" }) }', ['rye']],
    ['a macro whose name starts with _', 'func check(at place: SourceLocation = #_sourceLocation) {}', ['check']],
    ['a macro only some versions have', '@available(iOS 18, macOS 15, *)\n#Preview { CounterView() }', []],
    ['who a parameter belongs to', 'func turn(oven: isolated Oven, loaf: sending Loaf) {}', ['turn']],
    ['await in a loop\'s header', 'func wait() async throws {\n  while await oven.busy { rest() }\n  for loaf in try await load() { eat(loaf) }\n}', ['wait']],
    ['a test named in words', '@Suite struct Ovens {\n  @Test func `bakes a loaf, slowly`() {}\n}', ['Ovens', 'Ovens.bakes a loaf, slowly']],
  ])('reads %s', (_, src, expected) => {
    const r = factsOf({ 'a.swift': `func before() {}\n${src}\nfunc after() { before() }\n` });
    expect(r.parsed).toBe(true);
    expect(r.facts.symbols.map((s) => s.name)).toEqual(['before', ...expected, 'after']);
    expect(r.facts.calls).toContainEqual({ from: 'a.swift#after', to: 'a.swift#before', confidence: 'syntactic', count: 1 });
  });

  it('reads SQL in strings, and no table in a message', () => {
    const f = facts()[`${CORE}/Kitchen.swift`]!;
    expect(f.writes).toEqual([{ table: 'orders', symbol: `${f.path}#OrderStore.save`, via: 'sql' }]);
    expect(f.reads).toEqual([{ table: 'orders', symbol: `${f.path}#OrderStore.save`, via: 'sql' }]);
  });
});

describe('Swift modules', () => {
  it('imports of a module of this repo are its files; others are packages', () => {
    const { fileFacts, imports } = scanRepoFacts(SWIFT);
    expect(fileFacts[`${CORE}/Oven.swift`]!.imports.map((i) => i.to)).toEqual([LOAF, 'vendor:OSLog']);
    expect(imports).toContainEqual({ from: 'App/BakeryApp.swift', to: `${CORE}/Kitchen.swift` });
    expect(imports.some((i) => i.to.includes('/Old/'))).toBe(false); // the manifest leaves it out
  });

  it('sees only what a module makes public, unless a test asks for all of it', () => {
    const files = {
      'Package.swift': 'let package = Package(name: "P", targets: [.target(name: "A"), .target(name: "B", dependencies: [.target(name: "A")]), .testTarget(name: "BTests")])',
      'Sources/B/b.swift': 'import A\nfunc use() { shown(); hidden(); Open().go() }\n',
      'Sources/A/a.swift': 'public func shown() {}\nfunc hidden() {}\npublic struct Open { public init() {}\n public func go() {} }\n',
      'Tests/BTests/t.swift': '@testable import A\nfunc check() { hidden() }\n',
      'Sources/C/c.swift': 'func alone() { shown() }\n', // its own module: it imports nothing
    };
    expect(callsIn(files, 'Sources/B/b.swift')).toEqual(['shown', 'Open.go', 'Open', 'Open.init'].map((n) => `Sources/B/b.swift#use -> Sources/A/a.swift#${n}`));
    expect(callsIn(files, 'Tests/BTests/t.swift')).toEqual(['Tests/BTests/t.swift#check -> Sources/A/a.swift#hidden']);
    expect(callsIn(files, 'Sources/C/c.swift')).toEqual([]);
  });

  it('takes modules from an XcodeGen spec, and from the folders of an Xcode project', () => {
    const spec = {
      'phone/a.swift': 'func a() { shared(); padOnly() }\n', 'pad/b.swift': 'func padOnly() {}\n', 'common/c.swift': 'func shared() {}\n',
      'project.yml': 'targets:\n  Phone:\n    sources: [phone, common]\n  Pad:\n    sources:\n      - path: pad\n      - path: common\n',
    };
    expect(callsIn(spec)).toEqual(['phone/a.swift#a -> common/c.swift#shared']);
    const target = (name: string) => `isa = PBXNativeTarget;\n\t\t\tname = ${name};\n`;
    const xcode = {
      'ios/Shop/a.swift': 'func a() { b(); widget() }\n', 'ios/Views/b.swift': 'func b() {}\n', 'ios/Widget/w.swift': 'func widget() {}\n',
      'ios/Shop.xcodeproj/project.pbxproj': target('Widget'),
    };
    expect(callsIn(xcode)).toEqual(['ios/Shop/a.swift#a -> ios/Views/b.swift#b']);
  });
});

describe('Swift calls', () => {
  const facts = () => scanRepoFacts(SWIFT).fileFacts;

  it('links a method by the type it is called on, across files and modules', () => {
    expect(callsFrom(facts()[`${CORE}/Kitchen.swift`]!, 'Kitchen.serve')).toEqual([
      `${CORE}/Oven.swift#Pantry.take`,
      `${LOAF}#Baking.bake`, `${CORE}/Oven.swift#Oven.bake`, // the protocol, and the one type in the app that conforms
      `${LOAF}#Loaf.sliced`, `${LOAF}#Slice.butter`, // the type a call returns, and what a loop goes over
      '#OrderStore.save', // `let store = OrderStore.make()`
      `${LOAF}#Baking.rest`, `${LOAF}#Baking.rest()`, // the oven has none of its own, so the default runs
      '#Kitchen.plan',
    ]);
    const oven = facts()[`${CORE}/Oven.swift`]!;
    expect(callsFrom(oven, 'Oven.bake')).toEqual([
      '#Oven.temperature', // reading a computed property runs it
      ...['Oven.preheat', 'OvenTimer.start'].map((n) => `${CORE}/Oven+Heat.swift#${n}`), '#Oven.finish',
      ...['OvenTimer.next', 'OvenTimer.Tick.log', 'Rack.turn', 'Rack.wipe'].map((n) => `${CORE}/Oven+Heat.swift#${n}`), '#log',
    ]);
    expect(callsFrom(oven, 'Oven.finish')).toEqual(['#Oven.finish.ring', `${CORE}/Oven+Heat.swift#Oven.reset`]);
    expect(oven.calls.find((c) => c.to.endsWith('#Rack.wipe'))?.count).toBe(2); // `racks.first?.wipe()`, `racks.forEach { $0.wipe() }`
    expect(facts()[`${CORE}/Kitchen.swift`]!.calls.filter((c) => c.confidence === 'dispatch').map((c) => c.to)).toEqual([`${CORE}/Oven.swift#Oven.bake`, `${LOAF}#Baking.rest()`]);
  });

  it('picks an overload by its argument labels', () => {
    expect(callsFrom(facts()[`${CORE}/Oven.swift`]!, 'Oven.init(racks:)')).toEqual(['#Oven.init', `${CORE}/Oven+Heat.swift#Oven.fill`]);
    expect(callsFrom(facts()[`${CORE}/Oven+Heat.swift`]!, 'Oven.fill')).toEqual([`${CORE}/Oven.swift#Oven.add`, '#Rack']);
  });

  it('links SwiftUI views to their parts and their model', () => {
    const all = facts();
    expect(callsFrom(all['App/BakeryApp.swift']!, 'BakeryApp.body')).toEqual(['App/Orders/CounterView.swift#CounterView', 'App/Orders/CounterView.swift#CounterModel.open']);
    expect(callsFrom(all['App/Orders/CounterView.swift']!, 'CounterView.body')).toEqual(['#CounterView.header', '#CounterModel.waiting', '#CounterModel.close', 'App/BakeryApp.swift#Color.toasted']);
  });

  it('leaves a call alone when it can\'t tell, or when several declarations fit', () => {
    expect(callsFrom(facts()[`${CORE}/Kitchen.swift`]!, 'Kitchen.unsure')).toEqual([]);
    const twice = { 'a.swift': 'func a(x: Unknown) { run(1); x.stop(); Timer().stop(); [1].map { $0 } }\n', 'b.swift': 'func run(_ n: Int) {}\nstruct Clock { func stop() {} }\n', 'c.swift': 'func run(_ s: String) {}\n' };
    expect(callsIn(twice)).toEqual([]);
    // A parameter or a local of the same name is what is meant, and an SDK type is never this repo's.
    expect(callsIn({ 'a.swift': 'func go() {}\nfunc a(go: () -> Void) { go() }\nfunc b() { let go = { 1 }\n go() }\n' })).toEqual([]);
    expect(callsIn({ 'a.swift': 'struct Clock { func stop() {} }\nfunc a() { let clock = Foreign.Clock()\n clock.stop() }\n' })).toEqual([]);
    // A test may be running a stand-in, so its call stops at the protocol; the app's own goes on to the one that conforms.
    const one = { 'a.swift': 'protocol P { func go() }\nstruct A: P { func go() {} }\nfunc a(p: any P) { p.go() }\n', 'Tests/T.swift': 'struct Fake: P { func go() {} }\nfunc t(p: any P) { p.go() }\n' };
    expect(callsIn(one)).toEqual(['a.swift#a -> a.swift#P.go', 'a.swift#a -> a.swift#A.go']);
    const inTest = { ...one, 'Package.swift': 'let package = Package(name: "X", targets: [.target(name: "X", path: "", exclude: ["Tests"]), .testTarget(name: "T", path: "Tests")])', 'Tests/T.swift': `@testable import X\n${one['Tests/T.swift']}` };
    expect(callsIn(inTest, 'Tests/T.swift')).toEqual(['Tests/T.swift#t -> a.swift#P.go']);
    // Two types in the app conform: which one runs isn't known, so only the protocol is linked.
    const two = 'protocol P { func go() }\nstruct A: P { func go() {} }\nstruct B: P { func go() {} }\nfunc a(p: any P) { p.go() }\n';
    expect(callsIn({ 'a.swift': two })).toEqual(['a.swift#a -> a.swift#P.go']);
  });

  it('keeps what a call it can\'t link could reach, apart from the links', () => {
    const maybe = (src: string) => (factsOf({ 'a.swift': src }).facts.maybe ?? []).map((m) => `${m.from} -> ${m.to}`.replace(/a\.swift#/g, ''));
    const clocks = 'struct Clock { func stop(at: Int) {}\n static func make() {} }\nstruct Bell { func stop() {}\n private(set) var stop2 = 1 }\n';
    // What it is called on isn't known: whatever has the name and takes the arguments.
    expect(maybe(`${clocks}func a() { lookup("timer").stop(); lookup("timer").stop(at: 1); .make() }`)).toEqual(['a -> Bell.stop', 'a -> Clock.stop', 'a -> Clock.make']);
    // Overloads told apart by type alone: all of them, for an initialiser beside the type it is sure of.
    expect(maybe('func run(_ n: Int) {}\nfunc run(_ s: String) {}\nfunc a() { run(x) }')).toEqual(['a -> run', 'a -> run(_:)']);
    const inits = 'struct Loaf { init(_ n: Int) {}\n init(_ s: String) {} }\nfunc a() { Loaf(x) }';
    expect(callsIn({ 'a.swift': inits })).toEqual(['a.swift#a -> a.swift#Loaf']);
    expect(maybe(inits)).toEqual(['a -> Loaf.init', 'a -> Loaf.init(_:)']);
    // Two types conform, so either may run.
    expect(maybe('protocol P { func go() }\nstruct A: P { func go() {} }\nstruct B: P { func go() {} }\nfunc a(p: any P) { p.go() }')).toEqual(['a -> A.go', 'a -> B.go']);
    // An SDK type may conform to an SDK protocol this repo extends.
    expect(maybe('extension View { func boxed() {} }\nstruct Tray { func boxed() {} }\nfunc a() { Text("rye").boxed() }')).toEqual(['a -> View.boxed']);
    // Known to go elsewhere, or could be anything: nothing.
    for (const call of ['Timer().stop()', 'let stop = { }\n stop()', '_ = put(.init())', 'lookup("x").stop(after: 1)', 'Clock().stop()']) expect(maybe(`${clocks}func a() { ${call} }`)).toEqual([]);
  });

  it('matches defaults, variadics, trailing closures and generics', () => {
    const src = `
struct S<Item> {
  func a(_ x: Int, y: Int = 1, then: () -> Void = {}) {}
  func b(_ xs: Int..., sep: String) {}
  func c(on: Int, first: () -> Void, second: () -> Void) {}
  func d<T: P>(_ t: T) { t.go(); d(t) }
  func e(item: Item) { item.go() }
}
protocol P { func go() }
func use(s: S<Int>) { s.a(1); s.a(1) { }; s.a(1, y: 2); s.a(); s.b(1, 2, sep: ""); s.c(on: 1) { } second: { }; s.c(on: 1) { } }
func made() { S<Int>().a(1); let s: S = .init(); s.a(1) }
`;
    const calls = factsOf({ 'a.swift': src }).facts.calls;
    const count = (from: string, to: string) => calls.find((c) => c.from === `a.swift#${from}` && c.to === `a.swift#${to}`)?.count ?? 0;
    expect([count('use', 'S.a'), count('use', 'S.b'), count('use', 'S.c')]).toEqual([3, 1, 1]);
    expect(count('S.d', 'P.go')).toBe(1);
    expect(calls.some((c) => c.from === 'a.swift#S.e')).toBe(false);
    expect([count('made', 'S'), count('made', 'S.a')]).toEqual([2, 2]);
  });

  it('links `.init(…)` where the type it makes is written out, and nowhere else', () => {
    const src = (body: string) => ({ 'a.swift': `struct Tray { init(size: Int) {}\n static func make() -> Self { .init(size: 1) }\n}\nstruct Rack { init(size: Int) {} }\n${body}\n` });
    const makes = (body: string) => callsIn(src(body)).filter((c) => !c.startsWith('a.swift#Tray')).map((c) => c.replace(/a\.swift#/g, ''));
    expect(callsIn(src(''))).toEqual(['a.swift#Tray.make -> a.swift#Tray', 'a.swift#Tray.make -> a.swift#Tray.init']);
    for (const body of ['let a: Tray = .init(size: 1)', 'var a: Tray { .init(size: 1) }', 'var a: Tray { get { return .init(size: 1) } }', 'func a(t: Tray? = .init(size: 1)) {}', 'func a() { let t: Tray = .init(size: 1) }', 'func a() -> Tray { if x { return .init(size: 1) }\n return y }']) {
      expect(makes(body)).toEqual(['a -> Tray', 'a -> Tray.init']);
    }
    // A closure's `return` isn't the function's, and what a method returns isn't what it is called on.
    for (const body of ['func a() -> Tray { run { return .init(size: 1) }\n return y }', 'func a() -> Tray { .init(size: 1).flipped() }', 'func a() { put(.init(size: 1)) }']) expect(makes(body)).toEqual([]);
  });

  it('reads a call with a closure after it as one call wherever it is', () => {
    const src = 'struct Loaf {}\nfunc load(_ n: Int, then: (Loaf) -> Void) -> Loaf { }\nfunc a() { let loaf = load(1) { l in rest() } }\nfunc b() { load(1) { l in rest() } }\nfunc rest() {}\n';
    expect(callsIn({ 'a.swift': src })).toEqual(['a', 'b'].flatMap((f) => [`a.swift#${f} -> a.swift#load`, `a.swift#${f} -> a.swift#rest`]));
  });

  it('links a type\'s own members when another platform has the type in a file of its own', () => {
    const view = (os: string) => `#if os(${os})\nstruct Menu {\n  func show() { header(); _ = Menu() }\n  private func header() {}\n}\n#endif\n`;
    const files = { 'Menu.swift': view('iOS'), 'Menu-tv.swift': view('tvOS'), 'other.swift': 'func open() { Menu().show() }\n' };
    for (const f of ['Menu.swift', 'Menu-tv.swift']) expect(callsIn(files, f)).toEqual([`${f}#Menu.show -> ${f}#Menu.header`, `${f}#Menu.show -> ${f}#Menu`]);
    expect(callsIn(files, 'other.swift')).toEqual([]); // which of the two can't be told
  });

  it('gives a trailing closure only to a function that can take one', () => {
    const src = 'struct Tray {\n  func first(like loaf: Loaf) {}\n  func each(_ run: Step) {}\n}\nstruct Loaf {}\ntypealias Step = () -> Void\nfunc a(t: Tray) { t.first { true }; t.each { } }\nfunc b(t: Tray) { t.first(like: x) }\n';
    expect(callsIn({ 'a.swift': src })).toEqual(['a.swift#a -> a.swift#Tray.each', 'a.swift#b -> a.swift#Tray.first']);
  });

  it('leaves out an argument whose default is nil, so the overload that fits is the one linked', () => {
    const src = 'struct Oven {\n  init(name: String, timer: Timer? = nil) {}\n  init(copy: Oven) {}\n  func bake(_ loaf: Loaf, then: (() -> Void)? = nil) {}\n}\nfunc open() { Oven(name: "big").bake(rye) }\n';
    expect(callsIn({ 'a.swift': src })).toEqual(['Oven.bake', 'Oven', 'Oven.init'].map((n) => `a.swift#open -> a.swift#${n}`));
  });
});

describe('the Swift grammar', () => {
  it('is the released file, unchanged', () => {
    const file = readFileSync(fileURLToPath(new URL('../grammars/tree-sitter-swift.wasm', import.meta.url)));
    expect(createHash('sha256').update(file).digest('hex')).toBe('0258a7ef17303a8079ffe0748b3583d59656b5c3e8653fca7b6451b3e6689eb2');
  });

  it('extracts an 8,000-line file (2,000 functions) quickly', () => {
    const src = `struct Big {\n${Array.from({ length: 2000 }, (_, i) => `  func f${i}(_ x: Int) -> Int {\n    return f${(i + 1) % 2000}(${i}) + x\n  }\n`).join('\n')}}\n`;
    const t0 = performance.now();
    const f = factsOf({ 'big.swift': src }).facts;
    const ms = performance.now() - t0;
    expect(f.symbols).toHaveLength(2001);
    expect(f.calls).toHaveLength(2000);
    expect(ms).toBeLessThan(process.env.ILLUMINATE_PERF_STRICT ? 500 : 3000);
  });
});
