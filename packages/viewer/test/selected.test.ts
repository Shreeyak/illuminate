// What an arrow's bubble says about how it was checked: nothing when the code shows the call, that it was matched by
// name when it can't be followed for certain, and why when it couldn't be confirmed.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CheckReport, ClaimCheck, CodeMap } from '@illuminate/core';
import type { CompilerState } from '../src/types';

vi.stubGlobal('location', new URL('http://127.0.0.1/')); // read as the page loads
const { Selected } = await import('../src/panel');
const { CompilerCard } = await import('../src/compiler-card');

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

  it('says why a build left a call matched by name, once there was one', () => {
    expect(bubble({ proof: 'name', askCompiler: true })).not.toContain('The last build');
    expect(bubble({ proof: 'name' })).toContain('goes through a protocol');
    expect(bubble({ proof: 'name', change: { kind: 'removed' } })).not.toContain('The last build');
  });

  it('says that a shader is matched by its name in a string, which no build settles', () => {
    expect(bubble({ proof: 'name', shader: true })).toContain('this shader&#x27;s name in quotes');
    expect(bubble({ proof: 'name', shader: true })).not.toContain('The last build');
  });

  it('says where the app and the shader number their buffers differently', () => {
    const said = bubble({ proof: 'name', shader: true, slots: [{ file: 'core/Dough.mm', line: 22, in: 'Dough.Knead', extra: ['buffer 5'], unset: ['buffer 2', 'texture 0'] }] });
    expect(said).toContain('where <code>Dough.Knead</code> runs this one (line 22 of <code>core/Dough.mm</code>)');
    expect(said).toContain('has buffer 2, texture 0, which is never set there; buffer 5 is set there, and the shader doesn&#x27;t have it.');
    expect(bubble({ proof: 'name', shader: true })).not.toContain('by number');
  });

  it('says when it is the compiler that confirmed it', () => {
    expect(bubble({ proof: 'compiler' })).toContain('Confirmed by the compiler');
    expect(bubble({ proof: 'name' })).not.toContain('Confirmed by the compiler');
  });
});

describe('asking the compiler', () => {
  const builds = [{ path: '', label: 'The Swift package', command: 'swift build --build-tests' }, { path: 'Shop.xcodeproj', scheme: 'Shop', label: 'Shop (Shop.xcodeproj)', command: 'xcodebuild build -project Shop.xcodeproj -scheme Shop' }];
  const idle: CompilerState = { building: null, last: null, lastShaders: null, builds };
  const card = (compiler: CompilerState | null, { ask = true, asking = false } = {}) =>
    renderToStaticMarkup(createElement(CompilerCard, { check: { status: 'confirmed', proof: 'name', evidence: [], reasons: [], ...(ask && { askCompiler: true as const }) }, compiler, asking }));

  it('is offered only for a call it could settle, where something can be built', () => {
    expect(card(idle)).toContain('Check with the compiler');
    expect(card(idle, { ask: false })).toBe('');
    expect(card(null)).toBe('');
    expect(card({ ...idle, builds: [] })).toBe('');
  });

  it('says what would run before it runs, and only then has a button that builds', () => {
    expect(card(idle)).not.toContain('Build it');
    const asking = card(idle, { asking: true });
    expect(asking).toContain('Build it');
    expect(asking).toContain('swift build --build-tests');
    expect(asking).toContain('build scripts');
    expect(asking).toContain('Shop (Shop.xcodeproj)'); // the other thing it could build
  });

  it('has the Metal compiler for a call between shaders, and the project\'s own build for any other', () => {
    const shaders = { path: '*.metal', label: 'The Metal shaders', command: 'metal -fsyntax-only', metal: true as const };
    const offer = (ask: true | 'metal') => renderToStaticMarkup(createElement(CompilerCard, { check: { status: 'confirmed', proof: 'name', evidence: [], reasons: [], askCompiler: ask }, compiler: { ...idle, builds: [...builds, shaders] }, asking: true }));
    expect(offer('metal')).toContain('metal -fsyntax-only');
    expect(offer('metal')).toContain('Nothing of the project runs');
    expect(offer('metal')).not.toContain('swift build');
    expect(offer(true)).toContain('swift build');
    expect(offer(true)).not.toContain('The Metal shaders');
  });

  it('tells how the last build went only to the calls that build was for', () => {
    const shaders = { path: '*.metal', label: 'The Metal shaders', command: 'metal -fsyntax-only', metal: true as const };
    const offer = (ask: true | 'metal', now: Partial<CompilerState>) => renderToStaticMarkup(createElement(CompilerCard, { check: { status: 'confirmed', proof: 'name', evidence: [], reasons: [], askCompiler: ask }, compiler: { ...idle, builds: [...builds, shaders], ...now } }));
    const [app, metal] = [{ last: { at: 1, error: 'error: no such module' } }, { lastShaders: { at: 1, error: 'error: no such shader' } }];
    expect(offer(true, app)).toContain('no such module');
    expect(offer('metal', app)).not.toContain('last');
    expect(offer('metal', metal)).toContain('no such shader');
    expect(offer(true, metal)).not.toContain('last');
  });

  it('says how the build is going, and why the last one stopped', () => {
    const building = card({ ...idle, building: { label: 'x', text: 'Compiling Oven (3 of 9)', startedAt: Date.now() } });
    expect(building).toContain('Compiling Oven (3 of 9)');
    expect(building).toContain('Stop');
    expect(building).not.toContain('Check with the compiler');
    const failed = card({ ...idle, last: { at: 1, covered: 3, total: 9, error: 'error: no such module' } });
    expect(failed).toContain('got through 3 of 9 files');
    expect(failed).toContain('error: no such module');
    expect(card({ ...idle, last: { at: 1 } })).toContain('says nothing about this call');
  });
});
