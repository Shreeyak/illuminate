// What the checker does for Metal: a shader is a function like any other, wherever it is written, and an arrow from the
// app's code to one it names in a string is matched by name. Uses the Metal bakery fixture of @illuminate/facts.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initTreeSitter } from '@illuminate/facts';
import { check } from '../src/check';
import { codeOf } from '../src/code';
import { parseMap, type CodeMap } from '../src/format';

const APP = fileURLToPath(new URL('../../facts/test/fixture-metal', import.meta.url));
const [DOUGH, KERNELS, SHADERS, PREVIEW] = ['core/Dough.mm', 'core/dough_kernels.h', 'gpu/crust.metal', 'app/Preview.swift'];

beforeAll(async () => { await initTreeSitter(); });
const tmp: string[] = [];
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const cite = (dir: string, file: string, text: string) => ({ file, line: readFileSync(join(dir, file), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1, text });
/** A box for a function, citing the first line of its file that has `text`. */
const box = (id: string, symbol: string, text: string) => ({ id, area: 'a', name: id, symbol, evidence: [cite(APP, symbol.slice(0, symbol.indexOf('#')), text)] });
const arrow = (from: string, to: string, file: string, text: string) => ({ id: `${from}-${to}`, from, to, kind: 'calls', label: 'runs', evidence: [cite(APP, file, text)] });
const mapOf = (nodes: unknown[], edges: unknown[]): CodeMap => {
  const r = parseMap({ version: 1, question: 'q', areas: [{ id: 'a', label: 'App' }], nodes, edges, absences: [], tour: [] });
  if (!r.ok) throw new Error(r.problems.join('\n'));
  return r.map;
};
const boxes = () => [
  box('start', `${DOUGH}#Dough.Dough`, 'explicit Dough('), box('knead', `${KERNELS}#knead`, 'kernel void knead('), box('fold', `${KERNELS}#fold`, 'inline float fold('),
  box('crust', `${SHADERS}#bake_crust`, 'kernel void bake_crust('), box('warmth', `${SHADERS}#warmth`, 'static float warmth('),
  box('preview', `${PREVIEW}#Preview.bake`, 'func bake('), box('show', `${PREVIEW}#show`, 'fragment float4 show('), box('draw', `${PREVIEW}#Preview.pipeline`, 'func pipeline('),
];

describe('a map of code that uses Metal', () => {
  it('confirms a shader\'s calls like any other, and what names a shader by that name', () => {
    const report = check(mapOf(boxes(), [
      arrow('knead', 'fold', KERNELS, 'fold(flour[at]'), arrow('crust', 'warmth', SHADERS, 'warmth(options, flour'),
      arrow('start', 'knead', DOUGH, 'Pipeline(library, "knead")'), arrow('preview', 'crust', PREVIEW, 'name: "bake_crust"'), arrow('draw', 'show', PREVIEW, 'name: "show")'),
    ]), APP);
    expect(Object.values(report.nodes).flatMap((n) => n.reasons)).toEqual([]);
    expect(Object.fromEntries(Object.entries(report.edges).map(([id, e]) => [id, e.proof ?? e.reasons]))).toEqual({
      'knead-fold': 'fact', 'crust-warmth': 'fact', 'start-knead': 'name', 'preview-crust': 'name', 'draw-show': 'name',
    });
    for (const id of ['start-knead', 'preview-crust', 'draw-show']) expect(report.edges[id]).toMatchObject({ status: 'confirmed', shader: true });
    // Where the dough is kneaded, nothing sets the recipe. That is said of the arrow, which is still right.
    expect(report.edges['start-knead']!.slots).toEqual([{ file: DOUGH, line: 17, extra: [], unset: ['buffer 2'] }]);
    expect(report.edges['draw-show']!.slots).toBeUndefined();
    // No compiler looks inside a string for a name, so there is nothing to offer.
    expect(report.edges['start-knead']!.askCompiler).toBeUndefined();
  });

  it('asks for the line that names the shader, and confirms no arrow without one', () => {
    const { edges } = check(mapOf(boxes(), [arrow('start', 'knead', DOUGH, 'newLibraryWithSource'), arrow('start', 'crust', DOUGH, '"rise"'), arrow('start', 'fold', DOUGH, '"knead"')]), APP);
    expect(edges['start-knead']!.reasons.join()).toContain('its name in quotes');
    expect(edges['start-crust']!.reasons.join()).toContain('found no call');
    expect(edges['start-fold']!.reasons.join()).toContain('found no call');
  });

  it('shows the shader itself, not the whole string it is in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'illuminate-metal-'));
    tmp.push(dir);
    cpSync(APP, dir, { recursive: true });
    const map = mapOf(boxes(), []);
    const block = codeOf(map, dir, 'knead')!.blocks[0]!;
    expect(block).toMatchObject({ file: KERNELS, name: 'knead', whole: true });
    expect(block.lines[0]).toMatch(/^kernel void knead\(/);
    expect(block.lines.at(-1)).toBe('}');
    writeFileSync(join(dir, KERNELS), readFileSync(join(dir, KERNELS), 'utf8').replaceAll('knead', 'press'));
    expect(check(map, dir).nodes['knead']!.status).toBe('unconfirmed');
  });
});
