// What the checker does for C, C++ and Objective-C: a function declared in a header and written elsewhere is one thing,
// calls it can't settle are matched by name, and which boxes open or have variations. Uses the C bakery fixture of
// @illuminate/facts (a C and C++ core, and an iOS app that uses it).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initTreeSitter } from '@illuminate/facts';
import { check } from '../src/check';
import { codeOf } from '../src/code';
import { parseMap, type CodeMap } from '../src/format';
import { openable, variantsOf } from '../src/inside';

const APP = fileURLToPath(new URL('../../facts/test/fixture-c', import.meta.url));
const [OVEN, OVEN_H, MAIN, SCALE, SHOP, TILL, TILL_H] = ['core/oven.cc', 'core/oven.h', 'core/main.cc', 'core/scale.c', 'ios/Shop.mm', 'ios/Till.m', 'ios/Till.h'];

beforeAll(async () => { await initTreeSitter(); });
const tmp: string[] = [];
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
function bakery(): string {
  const dir = mkdtempSync(join(tmpdir(), 'illuminate-c-'));
  tmp.push(dir);
  cpSync(APP, dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'the bakery');
  return dir;
}
const edit = (dir: string, file: string, change: (text: string) => string) => {
  const was = readFileSync(join(dir, file), 'utf8');
  const now = change(was);
  if (was === now) throw new Error(`${file} didn't change`);
  writeFileSync(join(dir, file), now);
};
const cite = (dir: string, file: string, text: string) => {
  const line = readFileSync(join(dir, file), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
  if (!line) throw new Error(`${file} has no "${text}"`);
  return { file, line, text };
};
/** A box for a function, citing the first line of its file that has `text`. */
const box = (dir: string, id: string, symbol: string, text: string) => ({ id, area: 'a', name: id, symbol, evidence: [cite(dir, symbol.slice(0, symbol.indexOf('#')), text)] });
const arrow = (dir: string, from: string, to: string, file: string, text: string, kind = 'calls') => ({ id: `${from}-${to}`, from, to, kind, label: 'calls', evidence: [cite(dir, file, text)] });
const mapOf = (nodes: unknown[], extra: Record<string, unknown> = {}): CodeMap => {
  const r = parseMap({ version: 1, question: 'q', areas: [{ id: 'a', label: 'App' }], nodes, edges: [], absences: [], tour: [], ...extra });
  if (!r.ok) throw new Error(r.problems.join('\n'));
  return r.map;
};
const proofs = (map: CodeMap, dir: string) => Object.fromEntries(Object.entries(check(map, dir).edges).map(([id, c]) => [id, c.proof ?? c.reasons]));

describe('a map of C, C++ and Objective-C code', () => {
  it('confirms calls across files and languages, whether a box names the header or the code', () => {
    for (const [baking, till] of [[`${OVEN}#Oven.Bake`, `${TILL}#Till.ring:`], [`${OVEN_H}#Oven.Bake`, `${TILL_H}#Till.ring:`]] as const) {
      const nodes = [
        box(APP, 'sell', `${SHOP}#Shop.sell:grams:`, '- (void)sell:'), box(APP, 'bake', baking, 'Bake(const Loaf& loaf)'),
        box(APP, 'ring', till, '- (void)ring:'), box(APP, 'weigh', `${SCALE}#weigh`, 'int weigh('),
      ];
      const edges = [arrow(APP, 'sell', 'bake', SHOP, '_oven->Bake(each)'), arrow(APP, 'sell', 'ring', SHOP, '[self.till ring:'), arrow(APP, 'bake', 'weigh', OVEN, 'weigh(loaf.grams)')];
      expect(check(mapOf(nodes, { edges }), APP).summary).toMatchObject({ claims: 7, confirmed: 7 });
    }
  });

  it('takes a class in a header for its methods, wherever they are written', () => {
    const nodes = [box(APP, 'oven', `${OVEN_H}#Oven`, 'class BAKERY_API Oven'), box(APP, 'weigh', `${SCALE}#weigh`, 'int weigh('), box(APP, 'main', `${MAIN}#main`, 'int main()')];
    const edges = [arrow(APP, 'oven', 'weigh', OVEN, 'weigh(loaf.grams)'), arrow(APP, 'main', 'oven', MAIN, '#include "oven.h"', 'imports')];
    expect(check(mapOf(nodes, { edges }), APP).summary).toMatchObject({ claims: 5, confirmed: 5 });
  });

  it('confirms by name a call that could be either overload, and one a selector makes', () => {
    const nodes = [
      box(APP, 'bake', `${OVEN}#Oven.Bake`, 'bool Oven::Bake'), box(APP, 'heat', `${OVEN}#Oven.Heat`, 'void Oven::Heat(int'), box(APP, 'programme', `${OVEN_H}#Oven.Heat(string)`, 'void Heat(const std::string'),
      box(APP, 'open', `${SHOP}#Shop.open`, '- (void)open'), box(APP, 'tapped', `${SHOP}#Shop.tapped`, '- (void)tapped'), box(APP, 'read', `${OVEN}#Oven.Sensor.Read`, 'Sensor::Read'),
    ];
    const edges = [
      arrow(APP, 'bake', 'heat', OVEN, 'Heat(220)'), arrow(APP, 'bake', 'programme', OVEN, 'Heat(220)'), arrow(APP, 'open', 'tapped', SHOP, '@selector(tapped)'),
      arrow(APP, 'heat', 'read', OVEN, 'Clamp(degrees); }'),
    ];
    expect(proofs(mapOf(nodes, { edges }), APP)).toEqual({ 'bake-heat': 'name', 'bake-programme': 'name', 'open-tapped': 'name', 'heat-read': [`found no call from ${OVEN}#Oven.Heat to ${OVEN}#Oven.Sensor.Read`] });
  });

  it('knows a setter and a selector of several parts by how they are written', () => {
    const dir = bakery();
    writeFileSync(join(dir, 'ios/Lamp.m'), `@interface Lamp : NSObject
@end
@interface Bulb : NSObject
@end
@implementation Bulb
- (void)setGlow:(int)glow {}
- (void)turn:(int)by times:(int)times {}
@end
@implementation Lamp
- (void)light:(id)bulb {
  [bulb setGlow:1];
  [bulb turn:1
      times:2];
}
@end
`);    const L = 'ios/Lamp.m';
    const nodes = [box(dir, 'light', `${L}#Lamp.light:`, '- (void)light:'), box(dir, 'glow', `${L}#Bulb.setGlow:`, 'setGlow:(int)'), box(dir, 'turn', `${L}#Bulb.turn:times:`, 'turn:(int)')];
    const edges = [arrow(dir, 'light', 'glow', L, '[bulb setGlow:1]'), arrow(dir, 'light', 'turn', L, '[bulb turn:1')];
    expect(proofs(mapOf(nodes, { edges }), dir)).toEqual({ 'light-glow': 'name', 'light-turn': 'name' });
  });
});

describe('an arrow between Swift and Objective-C', () => {
  it('is matched by name, however each language writes it, and offers the compiler', () => {
    const dir = bakery();
    const [COUNTER, BELL] = ['ios/Counter.swift', 'ios/Bell.m'];
    writeFileSync(join(dir, COUNTER), `import UIKit
@objc class Counter: NSObject {
  @objc func greet(guest: String) {}
  func open(shop: Shop) {
    let till = Till()
    shop.sell("rye", grams: 500)
    till.ring(3)
    print("open")
  }
}
`);
    writeFileSync(join(dir, BELL), '#import "Bakery-Swift.h"\n@implementation Bell\n- (void)toll:(Counter *)counter {\n    [counter greetWithGuest:@"Bo"];\n}\n@end\n');
    const nodes = [
      box(dir, 'open', `${COUNTER}#Counter.open`, 'func open('), box(dir, 'greet', `${COUNTER}#Counter.greet`, 'func greet('), box(dir, 'toll', `${BELL}#Bell.toll:`, '- (void)toll:'),
      box(dir, 'sell', `${SHOP}#Shop.sell:grams:`, '- (void)sell:'), box(dir, 'ring', `${TILL_H}#Till.ring:`, '- (void)ring:'), box(dir, 'close', `${TILL}#Till.close:`, '- (BOOL)close:'),
    ];
    const edges = [
      arrow(dir, 'open', 'sell', COUNTER, 'shop.sell("rye"'), arrow(dir, 'open', 'ring', COUNTER, 'till.ring(3)'), arrow(dir, 'toll', 'greet', BELL, '[counter greetWithGuest:'),
      arrow(dir, 'open', 'close', COUNTER, 'till.ring(3)'),
    ];
    const map = mapOf(nodes, { edges });
    expect(proofs(map, dir)).toEqual({ 'open-sell': 'name', 'open-ring': 'name', 'toll-greet': 'name', 'open-close': [`found no call from ${COUNTER}#Counter.open to ${TILL}#Till.close:`] });
    expect(Object.values(check(map, dir).edges).map((c) => !!c.askCompiler)).toEqual([true, true, true, true]);
    const wrongLine = mapOf(nodes, { edges: [arrow(dir, 'open', 'ring', COUNTER, 'print("open")')] });
    expect(proofs(wrongLine, dir)['open-ring']).toEqual([expect.stringContaining('the cited lines don\'t show the call')]);
  });
});

describe('a map of a change to C++ and Objective-C', () => {
  it('marks a box that names the header when the code it declares changed, and nothing else', () => {
    const dir = bakery();
    edit(dir, OVEN, (t) => t.replace('Heat(220);', 'Heat(230);').replace('int Oven::Sensor::Read()', 'void Oven::Cool() { Heat(20); }\n\nint Oven::Sensor::Read()'));
    edit(dir, OVEN_H, (t) => t.replace('  int racks() const', '  void Cool();\n  int racks() const'));
    edit(dir, TILL, (t) => t.replace('times:1]', 'times:2]'));
    const nodes = [
      box(dir, 'bake', `${OVEN_H}#Oven.Bake`, 'bool Bake(const Loaf& loaf) override'), box(dir, 'heat', `${OVEN_H}#Oven.Heat`, 'void Heat(int'), box(dir, 'cool', `${OVEN_H}#Oven.Cool`, 'void Cool()'),
      box(dir, 'ring', `${TILL}#Till.ring:`, '- (void)ring:(int)pence {'), box(dir, 'till', `${TILL_H}#Till`, '@interface Till'), box(dir, 'shop', `${SHOP}#Shop.open`, '- (void)open'),
    ];
    const r = check(mapOf(nodes, { since: 'HEAD' }), dir);
    expect(r.summary.unconfirmed).toBe(0);
    expect(Object.fromEntries(Object.entries(r.nodes).map(([id, c]) => [id, c.change?.kind ?? null]))).toEqual({ bake: 'changed', heat: null, cool: 'added', ring: 'changed', till: 'changed', shop: null });
    expect(r.nodes.bake!.change!.diff).toEqual(expect.arrayContaining(['-   Heat(220);', '+   Heat(230);']));
  });
});

describe('what a C++ or Objective-C box opens into', () => {
  it('follows calls into the files with the code, and shows it', () => {
    const map = mapOf([box(APP, 'main', `${MAIN}#main`, 'int main()'), box(APP, 'sell', `${SHOP}#Shop.sell:grams:`, '- (void)sell:'), box(APP, 'all', `${OVEN_H}#BakeAll`, 'bool BakeAll(')]);
    expect(openable(map, APP, { min: 1 }).sell!.functions).toEqual([`${OVEN}#Oven.Bake`, `${TILL}#Till.ring:times:`]);
    const view = codeOf(map, APP, 'all')!;
    expect(view.blocks.map((b) => [b.file, b.name, b.whole])).toEqual([[OVEN, 'BakeAll', true], [OVEN_H, null, false]]);
  });

  it('counts a type and the initialiser that runs once', () => {
    const dir = bakery();
    writeFileSync(join(dir, 'pan.cc'), 'class Pan {\n public:\n  Pan(int size) {\n    int a = size;\n    int b = a + 1;\n    size_ = b;\n  }\n  int size_;\n};\nvoid open() { Pan pan(1); }\n');
    expect(openable(mapOf([box(dir, 'o', 'pan.cc#open', 'void open')]), dir, { min: 1 }).o!.functions).toEqual(['pan.cc#Pan']);
  });

  it('finds the kinds a switch or comparisons pick between, and leaves out states', () => {
    const dir = bakery();
    writeFileSync(join(dir, 'kinds.cc'), `void plan(Kind kind) {
  switch (kind) {
    case Kind::Rye: a(); break;
    case Kind::Wheat:
    case Kind::Spelt: b(); break;
    default: break;
  }
}
void state(TillState s) {
  switch (s) {
    case TillStateOpen: a(); break;
    case TillStateClosed: b(); break;
    case TillStateStuck: b(); break;
  }
}
void phase(const Bake& b) {
  switch (b.phase) { case kIdle: a(); case kRising: b(); case kBurnt: a(); }
}
void field(const Plan& p) {
  if (p.tier == Tier::Low) { a(); } else if (p.tier == Tier::Mid || p.tier == Tier::Top) { b(); }
}
`);
    const nodes = ['plan', 'state', 'phase', 'field'].map((f) => box(dir, f, `kinds.cc#${f}`, `void ${f}(`));
    expect(variantsOf(mapOf(nodes), dir)).toEqual({ plan: { names: ['Rye', 'Wheat', 'Spelt'], how: 'cases' }, field: { names: ['Low', 'Mid', 'Top'], how: 'field' } });
  });
});
