// Someone new to a codebase asked "where does creating an account happen" and got only one of its two ways: the
// offer of a new map had rewritten the question to name one route, and nothing told the maker to show every way in.
// Whether Claude follows these is checked with real maps, not here.
import { describe, expect, it } from 'vitest';
import { answerPrompt, makerPrompt } from '../src/prompts';
import type { CodeMap, CheckReport } from '@illuminate/core';

it('tells Claude where the numbers the app sets for a shader aren\'t the shader\'s', () => {
  const map = { version: 1, question: 'q', areas: [], nodes: [], edges: [], absences: [], tour: [] } as unknown as CodeMap;
  const slots = [{ file: 'Oven.mm', line: 5, in: 'Oven.bake', extra: ['buffer 2'], unset: ['buffer 1', 'texture 0'] }];
  const p = answerPrompt(map, { nodes: {}, edges: { 'oven-bake': { status: 'confirmed', slots } }, absences: {} } as unknown as CheckReport, [], 'Why is it black?', '', []);
  expect(p).toContain('likely a bug: oven-bake (run in Oven.bake, Oven.mm:5, never set: buffer 1, texture 0, set but not in the shader: buffer 2).');
});

describe('more than one way in', () => {
  it('tells the maker to draw each way something can happen', () => {
    const p = makerPrompt('Where does creating an account happen?', '');
    expect(p).toContain('can happen more than one way');
    expect(p).toContain('draw each way to where they meet');
  });

  it('folds a wrapper into the box it serves, which says what it fills in and cites it', () => {
    const p = makerPrompt('Where does creating an account happen?', '');
    expect(p).not.toContain('A wrapper is not just handing on');
    expect(p).toContain('If one of them fills in or changes what it passes along');
    expect(p).toContain("say that in the box's `explain` and cite its line too");
  });

  it('keeps the question for a new map in their own words, without narrowing it', () => {
    const map = { version: 1, question: 'q', areas: [], nodes: [], edges: [], absences: [], tour: [] } as unknown as CodeMap;
    const report = { nodes: {}, edges: {}, absences: {} } as unknown as CheckReport;
    const p = answerPrompt(map, report, [], 'Where does creating an account happen?', '', []);
    expect(p).toContain('their question in their own words');
    expect(p).toContain("(don't narrow it)");
  });

  it('gives what an answer adds the same rules as the map: names, labels, plumbing, and a small budget', () => {
    const map = { version: 1, question: 'q', areas: [], nodes: [], edges: [], absences: [], tour: [] } as unknown as CodeMap;
    const report = { nodes: {}, edges: {}, absences: {} } as unknown as CheckReport;
    const p = answerPrompt(map, report, [], 'And when it fails?', '', []);
    const drawing = p.slice(p.indexOf('## Drawing on this map'));
    for (const rule of ['at most 30 characters', 'People read an arrow as a sentence', 'Leave plumbing off the map', 'never more than 4', '- `kind`: entry (a way in)']) expect(drawing).toContain(rule);
    expect(drawing).not.toContain('Aim for 6–8 boxes'); // the whole map's size isn't the addition's
    expect(answerPrompt(map, report, [], 'And when it fails?', '', [], [], true)).not.toContain('## Drawing on this map'); // nothing is drawn
  });
});
