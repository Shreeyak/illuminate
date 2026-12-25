// A C, C++ and Objective-C project, on the server side: what Claude is told before it reads anything, and when a name it
// gives is off.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { check, parseMap } from '@illuminate/core';
import { headStart, symbolIndexOf } from '../src/hints';
import { evidenceRepairPrompt } from '../src/prompts';
import { cleanup, copyBakery } from './helpers';

afterAll(cleanup);

describe('the head start for a C, C++ or Objective-C project', () => {
  it('lists each function once, by the file with its code, and leaves tests out', async () => {
    const dir = copyBakery('c');
    mkdirSync(join(dir, 'BakeryTests'));
    writeFileSync(join(dir, 'core/oven_test.cc'), 'void checkOven() {}\n');
    writeFileSync(join(dir, 'BakeryTests/Shelf.m'), '@implementation Shelf\n- (void)checkShelf {}\n@end\n');
    const { text } = await headStart(dir);
    expect(text).toContain('core/oven.cc: Clamp, Oven.Oven, Oven.Bake, Oven.Heat, Oven.Heat(string), Oven.Make, Oven.Sensor.Read, BakeAll');
    expect(text).toContain('core/oven.h: Loaf, Baker, Baker.~Baker, Baker.Bake, Oven, Oven.racks, Oven.Sensor, Count\n');
    expect(text).toContain('ios/Till.m: total, Till, Till.tillWithFloat:, Till.ring:, Till.ring:times:');
    expect(text).toContain('main core/main.cc → core/main.cc#main');
    // They are listed only as files that aren't committed yet.
    expect(text.slice(0, text.indexOf('  - ios/Till.m:'))).not.toMatch(/checkOven|checkShelf/);
  });
});

describe('a name written the way C++ or Objective-C writes it', () => {
  it('is sent back with the name the checker knows', async () => {
    const dir = copyBakery('c');
    const { scan } = await headStart(dir);
    const box = (id: string, symbol: string, line: number, text: string) => ({ id, area: 'a', name: id, symbol, evidence: [{ file: symbol.slice(0, symbol.indexOf('#')), line, text }] });
    const r = parseMap({
      version: 1, question: 'q', areas: [{ id: 'a', label: 'App' }], edges: [], absences: [], tour: [],
      nodes: [box('bake', 'core/oven.cc#bakery::Oven::Bake', 11, 'bool Oven::Bake'), box('ring', 'ios/Till.m#-[Till ring:times:]', 26, '- (void)ring:(int)pence times:'), box('sell', 'ios/Shop.mm#Shop.sell', 30, '- (void)sell:')],
    });
    if (!r.ok) throw new Error(r.problems.join('\n'));
    const said = evidenceRepairPrompt(check(r.map, dir), symbolIndexOf(scan));
    expect(said).toContain("(in that file it's core/oven.cc#Oven.Bake)");
    expect(said).toContain("(in that file it's ios/Till.m#Till.ring:times:)");
    expect(said).toContain("(in that file it's ios/Shop.mm#Shop.sell:grams:)");
  });
});
