// What the checker does for Metal: a shader is a function like any other, wherever it is written, and an arrow from the
// app's code to one it names in a string is matched by name. Uses the Metal bakery fixture of @illuminate/facts.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

const BAKE = '#include <metal_stdlib>\nkernel void bake(device float *o [[buffer(0)]]) { o[0] = 1; }\n';
/** A repo of a few files, and a map of it: boxes as [id, symbol, text], arrows as [from, to, file, text]. */
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'illuminate-metal-'));
  tmp.push(dir);
  for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); }
  return dir;
}
const small = (dir: string, nodes: [string, string, string][], edges: [string, string, string, string][]) => mapOf(
  nodes.map(([id, symbol, text]) => ({ id, area: 'a', name: id, symbol, evidence: [cite(dir, symbol.slice(0, symbol.indexOf('#')), text)] })),
  edges.map(([from, to, file, text]) => ({ id: `${from}-${to}`, from, to, kind: 'calls', label: 'runs', evidence: [cite(dir, file, text)] })),
);
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });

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
    expect(report.edges['start-knead']!.slots).toEqual([{ file: DOUGH, line: 17, in: 'Dough.Knead', extra: [], unset: ['buffer 2'] }]);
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

  it('takes no line that has the shader\'s name without quotes', () => {
    const app = 'import Metal\n// bake runs on the GPU\nfunc start() { run(library.makeFunction(name: "bake")) }\nfunc again() { let bake = library.makeFunction(name: "bake")\n    run(bake) }\n';
    const dir = repo({ 'App.swift': app, 'gpu/a.metal': BAKE });
    const from = (id: string, cited: string) => check(small(dir, [[id, `App.swift#${id}`, `func ${id}(`], ['bake', 'gpu/a.metal#bake', 'kernel void bake(']], [[id, 'bake', 'App.swift', cited]]), dir).edges[`${id}-bake`]!;
    expect(from('start', 'name: "bake"').status).toBe('confirmed');
    expect(from('start', '// bake runs').reasons.join()).toContain('its name in quotes');
    expect(from('again', 'run(bake)').reasons.join()).toContain('its name in quotes');
  });

  it('offers the Metal compiler for a call from a shader into a header the app reads too', () => {
    const heat = 'inline float brown(float a) { return a; }\ninline float brown(int a) { return 1; }\n';
    const dir = repo({ 'gpu/heat.h': heat, 'gpu/a.metal': '#include <metal_stdlib>\n#include "heat.h"\nkernel void bake(device float *o [[buffer(0)]], uint i [[thread_position_in_grid]]) {\n  o[i] = brown(int(i));\n}\n' });
    const map = small(dir, [['bake', 'gpu/a.metal#bake', 'kernel void bake('], ['brown', 'gpu/heat.h#brown(int)', 'brown(int a)']], [['bake', 'brown', 'gpu/a.metal', 'brown(int(i))']]);
    expect(check(map, dir).edges['bake-brown']).toMatchObject({ status: 'confirmed', proof: 'name', askCompiler: 'metal' });
  });

  it('knows on a map of a change that an arrow leads to another shader, though the line that names it is the same', () => {
    const dir = repo({ 'App.swift': 'import Metal\nfunc start() { run(library.makeFunction(name: "bake")) }\n', 'gpu/a.metal': BAKE });
    git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'one');
    const old = { ...small(dir, [['start', 'App.swift#start', 'func start('], ['was', 'gpu/a.metal#bake', 'kernel void bake(']], [['start', 'was', 'App.swift', '"bake"']]) };
    mkdirSync(join(dir, 'gpu/new'));
    renameSync(join(dir, 'gpu/a.metal'), join(dir, 'gpu/new/a.metal'));
    const now = small(dir, [['start', 'App.swift#start', 'func start('], ['bake', 'gpu/new/a.metal#bake', 'kernel void bake(']], [['start', 'bake', 'App.swift', '"bake"']]);
    const { edges } = check({ ...now, since: 'HEAD', nodes: [...now.nodes, { ...old.nodes[1]!, removed: true }], edges: [...now.edges, { ...old.edges[0]!, removed: true }] }, dir);
    expect(edges['start-was']).toMatchObject({ status: 'confirmed', change: { kind: 'removed' } });
    expect(edges['start-bake']).toMatchObject({ status: 'confirmed', change: { kind: 'added' } });
  });

  it('says nothing of the numbers on an arrow that has gone', () => {
    const app = (name: string) => `struct Oven {\n  void Bake(id<MTLCommandBuffer> c) {\n    id<MTLComputePipelineState> p = Pipeline("${name}");\n    id<MTLComputeCommandEncoder> e = [c computeCommandEncoder];\n    [e setComputePipelineState:p];\n    [e setBuffer:b offset:0 atIndex:1];\n    [e dispatchThreads:n threadsPerThreadgroup:n];\n    [e endEncoding];\n  }\n};\n`;
    const dir = repo({ 'oven.mm': app('bake'), 'gpu/a.metal': BAKE });
    git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'one');
    const map = small(dir, [['oven', 'oven.mm#Oven.Bake', 'void Bake('], ['bake', 'gpu/a.metal#bake', 'kernel void bake(']], [['oven', 'bake', 'oven.mm', '"bake"']]);
    expect(check(map, dir).edges['oven-bake']!.slots).toEqual([{ file: 'oven.mm', line: 5, in: 'Oven.Bake', extra: ['buffer 1'], unset: ['buffer 0'] }]);
    writeFileSync(join(dir, 'oven.mm'), app('toast'));
    const gone = check({ ...map, since: 'HEAD', edges: [{ ...map.edges[0]!, removed: true }] }, dir).edges['oven-bake']!;
    expect(gone).toMatchObject({ status: 'confirmed', change: { kind: 'removed' } });
    expect(gone.slots).toBeUndefined();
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
