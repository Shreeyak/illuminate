// C, C++ and Objective-C with web-tree-sitter, producing the same FileFacts as the other languages. The fixture is a
// made-up bakery: a C and C++ core with headers, and an iOS app in Objective-C and Objective-C++ that uses it.
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FileFacts } from '../src/contracts/facts';
import { diffSymbols } from '../src/facts/diff';
import { extractTreeSitter, initTreeSitter } from '../src/facts/treesitter';
import { scanRepoFacts } from '../src/scan';

const BAKERY = fileURLToPath(new URL('./fixture-c', import.meta.url));
let bakery: Record<string, FileFacts>;
beforeAll(async () => { await initTreeSitter(); bakery = scanRepoFacts(BAKERY).fileFacts; });

const names = (f: FileFacts) => f.symbols.map((s) => `${s.kind} ${s.name}${s.exported ? '' : ' (private)'}`);
/** What `from` calls, with the file left out when it is the same one. */
const callsFrom = (f: FileFacts, from: string) => f.calls.filter((c) => c.from === `${f.path}#${from}`).map((c) => `${c.to.replace(`${f.path}#`, '#')}${c.confidence === 'dispatch' ? ' (dispatch)' : ''}`);
const maybeFrom = (f: FileFacts, from: string) => (f.maybe ?? []).filter((c) => c.from === `${f.path}#${from}`).map((c) => c.to.replace(`${f.path}#`, '#'));

/** Facts for files given as text, as if they were a repo. */
function factsOf(files: Record<string, string>, path = Object.keys(files)[0]!) {
  return extractTreeSitter(path, files[path]!, { files: () => Object.keys(files), read: (p) => files[p] ?? null });
}

describe('C, C++ and Objective-C symbols', () => {
  it('names functions, methods, constructors, nested classes and overloads, without namespaces', () => {
    expect(names(bakery['core/oven.cc']!)).toEqual([
      'function Clamp (private)', 'method Oven.Oven', 'method Oven.Bake', 'method Oven.Heat', 'method Oven.Heat(string)',
      'method Oven.Make', 'method Oven.Sensor.Read', 'function BakeAll',
    ]);
    expect(names(bakery['core/oven.h']!)).toEqual([
      'class Loaf', 'class Baker', 'method Baker.~Baker', 'method Baker.Bake', 'class Oven', 'method Oven.Oven', 'method Oven.Bake',
      'method Oven.Heat', 'method Oven.Heat(string)', 'method Oven.racks', 'method Oven.Make', 'class Oven.Sensor', 'method Oven.Sensor.Read',
      'function Count', 'function BakeAll',
    ]);
  });

  it('names Objective-C methods by their selectors, and tells a category from the class', () => {
    expect(names(bakery['ios/Till.m']!)).toEqual([
      'function total (private)', 'property Till.state', 'class Till', 'method Till.tillWithFloat:', 'method Till.ring:',
      'method Till.ring:times:', 'method Till.record:', 'method Till.isLoud', 'method Till.close:',
    ]);
    expect(names(bakery['ios/Till.h']!)).toEqual(expect.arrayContaining(['type TillState', 'type TillDelegate', 'method TillDelegate.tillDidRing:', 'property Till.delegate']));
    const two = factsOf({ 'a.m': '@implementation Pan\n- (void)wash {}\n+ (void)wash {}\n@end\n@implementation Pan (Heat)\n- (void)warm {}\n@end\n' }).facts;
    expect(names(two)).toEqual(['class Pan', 'method Pan.wash', 'method Pan.wash(class)', 'class Pan(Heat)', 'method Pan.warm']);
  });

  it('gives spans, parents and the way in', () => {
    const f = bakery['core/oven.cc']!;
    const read = f.symbols.find((s) => s.name === 'Oven.Sensor.Read')!;
    expect(readFileSync(`${BAKERY}/${f.path}`, 'utf8').slice(read.span.start, read.span.end)).toBe('int Oven::Sensor::Read() const { return 180; }');
    expect(bakery['core/oven.h']!.symbols.find((s) => s.name === 'Oven.racks')!.parent).toBe('core/oven.h#Oven');
    expect(bakery['core/main.cc']!.entries).toEqual([{ id: 'entry:main:core/main.cc', kind: 'main', file: 'core/main.cc', symbol: 'core/main.cc#main', label: 'core/main.cc' }]);
  });

  it('tells a declaration in a header which symbol is its code', () => {
    const body = (file: string) => Object.fromEntries(bakery[file]!.symbols.flatMap((s) => (s.body ? [[s.name, s.body]] : [])));
    expect(body('core/oven.h')).toEqual({
      'Oven.Oven': 'core/oven.cc#Oven.Oven', 'Oven.Bake': 'core/oven.cc#Oven.Bake', 'Oven.Heat': 'core/oven.cc#Oven.Heat', 'Oven.Heat(string)': 'core/oven.cc#Oven.Heat(string)',
      'Oven.Make': 'core/oven.cc#Oven.Make', 'Oven.Sensor.Read': 'core/oven.cc#Oven.Sensor.Read', BakeAll: 'core/oven.cc#BakeAll',
    });
    expect(body('core/scale.h')).toEqual({ weigh: 'core/scale.c#weigh', watch_scale: 'core/scale.c#watch_scale' });
    expect(body('ios/Shop.h')).toEqual({ Shop: 'ios/Shop.mm#Shop', 'Shop.open': 'ios/Shop.mm#Shop.open', 'Shop.sell:grams:': 'ios/Shop.mm#Shop.sell:grams:', 'UIButton.bakery_flash': 'ios/Shop.mm#UIButton.bakery_flash' });
  });

  it('tells a changed body from a changed signature, and ignores formatting', () => {
    const src = readFileSync(`${BAKERY}/core/oven.cc`, 'utf8');
    const symbols = (text: string) => factsOf({ 'a.cc': text }).facts.symbols;
    const d = diffSymbols(symbols(src), symbols(src.replace('return 180', 'return 190').replace('Heat(int degrees)', 'Heat(long degrees)').replace('racks_(racks) {}', 'racks_(racks)   {}')));
    expect(d.sig).toEqual(['a.cc#Oven.Heat']);
    expect(d.body).toEqual(['a.cc#Oven.Sensor.Read']);
  });
});

describe('calls in C and C++', () => {
  it('follows them through headers to the code, across C and C++', () => {
    const main = bakery['core/main.cc']!;
    expect(main.imports.map((i) => i.to)).toEqual(['vendor:vector', 'core/oven.h']);
    // `racks` and `weigh` are called in a lambda, which is part of `main`.
    expect(callsFrom(main, 'main')).toEqual(['core/oven.cc#Oven.Make', 'core/oven.cc#BakeAll', 'core/oven.h#Oven.racks', 'core/scale.c#weigh']);
    expect(callsFrom(bakery['core/oven.cc']!, 'Oven.Make')).toEqual(['core/oven.h#Oven', '#Oven.Oven']);
    expect(callsFrom(bakery['core/scale.c']!, 'weigh')).toEqual(['#calibrate']);
  });

  it('doesn\'t guess between overloads that take as many arguments, and says what it could be', () => {
    const f = bakery['core/oven.cc']!;
    expect(callsFrom(f, 'Oven.Bake')).toEqual(['core/scale.c#weigh', '#Oven.Sensor.Read']);
    expect(maybeFrom(f, 'Oven.Bake')).toEqual(['#Oven.Heat', '#Oven.Heat(string)']);
  });

  it('leads a virtual call to the declaration, and to the one class that has it', () => {
    expect(callsFrom(bakery['core/oven.cc']!, 'BakeAll')).toEqual(['core/oven.h#Baker.Bake', '#Oven.Bake (dispatch)', 'core/oven.h#Count']);
    const two = { 'a.cc': 'struct B { virtual void go() = 0; };\nstruct X : B { void go() override {} };\nstruct Y : B { void go() override {} };\nvoid run(B* b) { b->go(); }\n' };
    const f = factsOf(two).facts;
    expect(callsFrom(f, 'run')).toEqual(['#B.go']);
    expect(maybeFrom(f, 'run')).toEqual(['#X.go', '#Y.go']);
  });

  it('gives a function handed over by name no call, only a maybe', () => {
    const f = bakery['core/scale.c']!;
    expect(callsFrom(f, 'watch_scale')).toEqual(['#weigh', 'core/scale.h#Reading']);
    expect(maybeFrom(f, 'watch_scale')).toEqual(['#print_reading']);
  });

  it('keeps functions only their own file can call apart', () => {
    const files = { 'a.c': 'static int tidy(void) { return 1; }\nint a(void) { return tidy(); }\n', 'b.c': 'static int tidy(void) { return 2; }\nint b(void) { return tidy(); }\n', 'c.c': 'int c(void) { return tidy(); }\n' };
    expect(callsFrom(factsOf(files, 'a.c').facts, 'a')).toEqual(['#tidy']);
    expect(callsFrom(factsOf(files, 'b.c').facts, 'b')).toEqual(['#tidy']);
    expect(factsOf(files, 'c.c').facts.calls).toEqual([]);
  });

  it('works out what a value is from its type, `auto`, smart pointers, containers and fields', () => {
    const files = {
      'main.cc': `#include "pan.h"
void a() { auto p = std::make_unique<Pan>(3); p->wash(); }
void b(std::vector<std::shared_ptr<Pan>>& pans) { for (auto& p : pans) p->wash(); pans[0]->wash(); }
void c(const Shelf& s) { s.pan().wash(); s.best->wash(); }
void d() { if (auto* p = dynamic_cast<Pan*>(find())) p->wash(); }
void e(Mystery m) { m.wash(); }
template <typename T> void f(T t) { t.wash(); }
`,
      'pan.h': '#pragma once\nclass Pan {\n public:\n  explicit Pan(int size);\n  void wash() {}\n};\nstruct Shelf {\n  Pan& pan() const;\n  Pan* best;\n};\n',
      'other.h': 'struct Rag { void wash() {} };\n',
    };
    const f = factsOf(files).facts;
    expect(callsFrom(f, 'a')).toEqual(['pan.h#Pan', 'pan.h#Pan.Pan', 'pan.h#Pan.wash']);
    expect(callsFrom(f, 'b')).toEqual(['pan.h#Pan.wash']);
    expect(callsFrom(f, 'c')).toEqual(['pan.h#Pan.wash', 'pan.h#Shelf.pan']);
    expect(callsFrom(f, 'd')).toEqual(['pan.h#Pan.wash']);
    // A type from elsewhere has its own; a template's can be anything it sees, and it doesn't see `Rag`.
    expect([callsFrom(f, 'e'), maybeFrom(f, 'e')]).toEqual([[], []]);
    expect([callsFrom(f, 'f'), maybeFrom(f, 'f')]).toEqual([[], ['pan.h#Pan.wash']]);
  });

  it('finds the file an include means: beside it, else the nearest that ends that way, and never for a C library\'s', () => {
    const files = {
      'app/src/main.c': '#include "scale.h"\n#include <string.h>\n#include "core/util.h"\nint main(void) { return go(); }\n',
      'app/src/scale.h': 'int go(void);\n', 'lib/scale.h': 'int go(void);\n', 'app/include/core/util.h': '', 'lib/string.h': '',
    };
    expect(factsOf(files).facts.imports.map((i) => i.to)).toEqual(['app/src/scale.h', 'vendor:string', 'app/include/core/util.h']);
  });

  it('leaves a call to code written once per platform at its declaration', () => {
    const files = { 'a.c': '#include "clock.h"\nint a(void) { return tick(); }\n', 'clock.h': 'int tick(void);\n', 'mac.c': '#include "clock.h"\nint tick(void) { return 1; }\n', 'win.c': '#include "clock.h"\nint tick(void) { return 2; }\n' };
    const f = factsOf(files).facts;
    expect(callsFrom(f, 'a')).toEqual(['clock.h#tick']);
    expect(maybeFrom(f, 'a')).toEqual(['mac.c#tick', 'win.c#tick']);
  });
});

describe('calls in Objective-C', () => {
  it('follows messages by the type they are sent to, and across to C and C++', () => {
    const shop = bakery['ios/Shop.mm']!;
    expect(shop.imports.map((i) => i.to)).toEqual(['ios/Shop.h', 'core/oven.h']);
    expect(callsFrom(shop, 'Shop.open')).toEqual(['core/oven.cc#Oven.Make', 'ios/Till.m#Till.tillWithFloat:']);
    expect(callsFrom(shop, 'Shop.sell:grams:')).toEqual(['core/oven.h#Loaf', 'core/oven.cc#BakeAll', 'ios/Till.m#Till.ring:', 'core/oven.cc#Oven.Bake', '#Queue.Add']);
    expect(callsFrom(shop, 'Shop.tapped')).toEqual(['#UIButton.bakery_flash', '#Shop.sell:grams:']);
    // A selector is handed over, not called.
    expect(maybeFrom(shop, 'Shop.open')).toEqual(['#Shop.tapped']);
  });

  it('follows self, properties with their own getters, blocks and a delegate', () => {
    const till = bakery['ios/Till.m']!;
    expect(callsFrom(till, 'Till.ring:')).toEqual(['#Till.ring:times:']);
    expect(callsFrom(till, 'Till.ring:times:')).toEqual(['#Till.record:', '#total', 'ios/Till.h#TillDelegate.tillDidRing:', 'ios/Shop.mm#Shop.tillDidRing: (dispatch)', '#Till.isLoud']);
  });

  it('makes an object, and says a category on an SDK\'s class could be what an unknown one has', () => {
    const files = {
      'a.m': '#import "Pan.h"\n@implementation Cook\n- (void)go:(UILabel *)label {\n  Pan *pan = [[Pan alloc] initWithSize:3];\n  [pan wash];\n  [label glow];\n  [[self find] wash];\n}\n@end\n',
      'Pan.h': '@interface Pan : NSObject\n- (instancetype)initWithSize:(int)size;\n- (void)wash;\n@end\n@interface UIView (Glow)\n- (void)glow;\n@end\n',
      'Pan.m': '#import "Pan.h"\n@implementation Pan\n- (instancetype)initWithSize:(int)size { return [super init]; }\n- (void)wash {}\n@end\n@implementation UIView (Glow)\n- (void)glow {}\n@end\n',
    };
    const f = factsOf(files).facts;
    expect(callsFrom(f, 'Cook.go:')).toEqual(['Pan.m#Pan.initWithSize:', 'Pan.m#Pan', 'Pan.m#Pan.wash']);
    expect(maybeFrom(f, 'Cook.go:')).toEqual(['Pan.m#UIView.glow']);
  });
});

describe('what the grammar can\'t read by itself', () => {
  it('reads all of the fixture', () => {
    for (const path of Object.keys(bakery)) {
      if (/\.(?:c|cc|h|m|mm)$/.test(path)) expect([path, factsOf({ [path]: readFileSync(`${BAKERY}/${path}`, 'utf8') }).parsed]).toEqual([path, true]);
    }
  });

  it('reads past macros on classes and functions, and ones that open a namespace', () => {
    const files = {
      'a.cc': '#include "a.h"\nint main() { return shop::price(2) + shop::Pan().wash(); }\n',
      'a.h': '#define SHOP_BEGIN namespace shop {\n#define SHOP_END }\nSHOP_BEGIN\nclass SHOP_API Pan {\n public:\n  int wash();\n};\nSHOP_PUBLIC(int) price(int n);\nSHOP_END\n',
      'b.cc': '#include "a.h"\nSHOP_BEGIN\nint Pan::wash() { return 1; }\nint price(int n) { return n; }\nSHOP_END\n',
    };
    expect(callsFrom(factsOf(files).facts, 'main')).toEqual(['b.cc#price', 'b.cc#Pan.wash', 'a.h#Pan']);
    // The end of a namespace, said in a comment, isn't a namespace.
    expect(names(factsOf({ 'a.cc': 'namespace a {\n}  // namespace\n\nvoid Pan::wash() {}\n' }).facts)).toEqual(['method Pan.wash']);
  });

  it('reads the first side of an #if whose sides are halves of one thing, and doesn\'t settle what the sides disagree on', () => {
    const half = factsOf({ 'a.c': 'int go(void) {\n#ifdef FAST\n  if (one()) {\n#else\n  if (two()) {\n#endif\n    return 1;\n  }\n  return 0;\n}\nint after(void) { return go(); }\n' });
    expect(half.parsed).toBe(true);
    expect(callsFrom(half.facts, 'after')).toEqual(['#go']);
    const f = factsOf({ 'a.cc': 'struct One { void go() {} };\nstruct Two { void go() {} };\n#if FAST\nusing Pick = One;\n#else\nusing Pick = Two;\n#endif\nvoid run(Pick p) { p.go(); }\n' }).facts;
    expect(callsFrom(f, 'run')).toEqual([]);
    expect(maybeFrom(f, 'run')).toEqual(['#One.go', '#Two.go']);
  });

  it('takes a C name that is a word of C++ as a name, and a type named in a function as that function\'s', () => {
    const f = factsOf({ 'a.c': 'int weigh(int class) { int new = class + 1; return new; }\nint go(void) { return weigh(1); }\n' });
    expect([f.parsed, callsFrom(f.facts, 'go')]).toEqual([true, ['#weigh']]);
    const files = { 'a.cc': '#include "b.h"\nvoid run() { info(); }\n', 'b.h': 'struct Card {};\nvoid info() {}\ninline void other() { using info = Card; info x; }\n' };
    expect(callsFrom(factsOf(files).facts, 'run')).toEqual(['b.h#info']);
  });

  it('leaves a file alone that is too big or nested too deep to be written by hand', () => {
    expect(factsOf({ 'data.c': `int table[] = {${'1,'.repeat(1_100_000)}};\nint go(void) { return 1; }\n` }).facts.symbols).toEqual([]);
    expect(() => factsOf({ 'deep.c': `int x = ${'('.repeat(20_000)}1${')'.repeat(20_000)};\n` })).not.toThrow();
  });
});
