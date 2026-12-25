// What an arrow's bubble says about how it was checked: nothing when the code shows the call, that it was matched by
// name when it can't be followed for certain, and why when it couldn't be confirmed.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CheckReport, ClaimCheck, CodeMap } from '@illuminate/core';

vi.stubGlobal('location', new URL('http://127.0.0.1/')); // read as the page loads
const { Selected } = await import('../src/panel');

const map = {
  version: 1, question: 'q', areas: [{ id: 'a', label: 'A' }], absences: [], tour: [],
  nodes: ['serve', 'wipe'].map((id) => ({ id, area: 'a', name: id, evidence: [] })),
  edges: [{ id: 'e', from: 'serve', to: 'wipe', kind: 'calls', label: 'wipes', evidence: [] }],
} as unknown as CodeMap;
const bubble = (check: Partial<ClaimCheck>) => {
  const report = { nodes: {}, edges: { e: { status: 'confirmed', proof: 'fact', evidence: [], reasons: [], ...check } }, absences: {}, tour: {}, screens: {} } as unknown as CheckReport;
  return renderToStaticMarkup(createElement(Selected, { mapId: 'm', map, report, ids: ['e'], onClose: () => undefined }));
};

describe('an arrow\'s bubble', () => {
  it('says when a call was only matched by name', () => {
    expect(bubble({ proof: 'name' })).toContain('Matched by name');
    expect(bubble({ proof: 'fact' })).not.toContain('Matched by name');
    expect(bubble({ status: 'unconfirmed', proof: null, reasons: ['found no call'] })).toContain('Couldn&#x27;t confirm against the code: found no call');
  });
});
