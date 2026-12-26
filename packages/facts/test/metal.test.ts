// Metal, in `.metal` files, in the headers they include, and in strings in C++ and Swift; and the app's code that names a
// shader. The fixture is a made-up bakery that bakes on the GPU.
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FileFacts } from '../src/contracts/facts';
import { extractTreeSitter, initTreeSitter } from '../src/facts/treesitter';
import { scanRepoFacts } from '../src/scan';

const BAKERY = fileURLToPath(new URL('./fixture-metal', import.meta.url));
let bakery: Record<string, FileFacts>;
beforeAll(async () => { await initTreeSitter(); bakery = scanRepoFacts(BAKERY).fileFacts; });

const names = (f: FileFacts) => f.symbols.map((s) => `${s.kind} ${s.name}`);
const short = (f: FileFacts, list: readonly { from: string; to: string }[]) => list.map((c) => `${c.from.replace(`${f.path}#`, '')} → ${c.to.replace(`${f.path}#`, '')}`);
/** Facts for files given as text, as if they were a repo. */
function factsOf(files: Record<string, string>, path = Object.keys(files)[0]!) {
  return extractTreeSitter(path, files[path]!, { files: () => Object.keys(files), read: (p) => files[p] ?? null });
}

describe('Metal files', () => {
  it('reads shaders and their helpers as functions, whatever a shader returns', () => {
    expect(names(bakery['gpu/crust.metal']!)).toEqual([
      'class LoafVertex', 'function warmth', 'function bake_crust', 'function loaf_vertex', 'function glaze', 'function cool_down',
    ]);
    expect(names(bakery['gpu/crust.h']!)).toEqual(['class CrustOptions', 'function brown', 'function brown(float)', 'function average']);
    const { parsed } = extractTreeSitter('gpu/crust.metal', readFileSync(`${BAKERY}/gpu/crust.metal`, 'utf8'));
    expect(parsed).toBe(true);
  });

  it('covers a shader from its first word to its last bracket', () => {
    const source = readFileSync(`${BAKERY}/gpu/crust.metal`, 'utf8');
    const glaze = bakery['gpu/crust.metal']!.symbols.find((s) => s.name === 'glaze')!;
    expect(source.slice(glaze.span.start, glaze.span.end)).toMatch(/^fragment float4 glaze\([\s\S]*uv, 1\);\n}$/);
  });

  it('follows calls between shaders and into the headers they include', () => {
    const f = bakery['gpu/crust.metal']!;
    expect(f.imports).toEqual([{ to: 'gpu/crust.h', typeOnly: false }]);
    expect(short(f, f.calls.filter((c) => c.to.includes('brown') || c.to.includes('warmth') || c.to.includes('average')))).toEqual([
      'warmth → gpu/crust.h#brown', 'bake_crust → gpu/crust.h#average', 'bake_crust → warmth', 'glaze → gpu/crust.h#brown(float)', 'cool_down → gpu/crust.h#brown(float)',
    ]);
  });

  it('takes no longer over words that never become a shader than over any other text', () => {
    const files = { 'a.metal': 'kernel a<b\n'.repeat(20_000), 'b.metal': 'kernel device '.repeat(20_000), 'c.swift': `import Metal\nlet name = "bake"\nlet source = """\n${'kernel device T<'.repeat(20_000)}\n"""\n` };
    for (const path of Object.keys(files)) {
      const started = Date.now();
      factsOf(files, path);
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  });

  it('leaves names that only look like Metal\'s words alone', () => {
    const { facts } = factsOf({ 'a.cc': 'struct vertex { int x; };\nvertex shift(vertex v) { return v; }\nint device = 3;\nint kernel(int thread) { return thread * device; }\nint run() { return kernel(device); }\n' });
    expect(names(facts)).toEqual(['class vertex', 'function shift', 'function kernel', 'function run']);
    expect(short(facts, facts.calls)).toEqual(['run → kernel']);
  });
});

describe('Metal in a string', () => {
  it('is read as code of the file that holds it, on its own lines', () => {
    const f = bakery['core/dough_kernels.h']!;
    expect(names(f)).toEqual(['function recipeCount', 'class Recipe', 'function fold', 'function knead', 'function rise']);
    const source = readFileSync(`${BAKERY}/${f.path}`, 'utf8');
    const rise = f.symbols.find((s) => s.name === 'rise')!;
    expect(source.slice(rise.span.start, rise.span.end)).toBe('kernel void rise(device float *dough [[buffer(0)]], uint at [[thread_position_in_grid]]) {\n    dough[at] *= 2.0f;\n}');
    expect(short(f, f.calls)).toEqual(['knead → fold']);
  });

  it('is read in Swift too, and never mixed up with the code around it', () => {
    const f = bakery['app/Preview.swift']!;
    expect(names(f)).toEqual(expect.arrayContaining(['method Preview.middle', 'class Corner', 'function middle', 'function show_vertex', 'function show']));
    expect(short(f, f.calls)).toContain('show_vertex → middle');
    expect(f.symbols.find((s) => s.name === 'show')!.parent).toBeNull();
  });

  it('is linked apart from the app: a shader and the app can use one name for two functions', () => {
    const f = bakery['core/Dough.mm']!;
    expect(short(f, f.calls)).toContain('Dough.Knead → fold');
    expect(short(f, [...f.calls, ...f.maybe ?? []]).filter((c) => c.endsWith('dough_kernels.h#fold'))).toEqual([]);
  });

  it('gives a name both have to the file\'s own code', () => {
    const { facts } = factsOf({ 'Oven.mm': 'float bake(float t) { return t; }\nstatic const char *kSource = R"(\n#include <metal_stdlib>\nfloat bake(float t) { return t * 2; }\nkernel void heat(device float *t [[buffer(0)]]) { t[0] = bake(t[0]); }\n)";\n' });
    expect(names(facts)).toEqual(['function bake', 'function bake~2', 'function heat']);
    expect(short(facts, facts.calls)).toEqual(['heat → bake~2']);
  });

  it('is read from a string of many lines in quotes', () => {
    const { facts } = factsOf({ 'Oven.m': '#import <Metal/Metal.h>\nstatic NSString *const kSource = @"#include <metal_stdlib>\\n"\n  "float brown(float t) { return t; } // slowly\\n"\n  "kernel void heat(device float *t [[buffer(0)]]) {\\n"\n  "  t[0] = brown(t[0]);\\n"\n  "}\\n";\n' });
    expect(names(facts)).toEqual(['function brown', 'function heat']);
    expect(short(facts, facts.calls)).toEqual(['heat → brown']);
  });

  it('is only what is Metal: other text in a string stays text', () => {
    const { facts } = factsOf({ 'gl.cc': 'const char *kSource = R"(\nvoid main() { gl_FragColor = vec4(1); }\n)";\nconst char *kKernel = R"(\nkernel void heat(global float *t) { t[0] = 1; }\n)";\n' });
    expect(facts.symbols).toEqual([]);
  });
});

describe('the app\'s code that names a shader', () => {
  const shaders = (f: FileFacts) => short(f, (f.maybe ?? []).filter((m) => m.shader));
  it('could be what runs it, through whatever function the name is handed to', () => {
    expect(shaders(bakery['app/Preview.swift']!)).toEqual(['Preview.pipeline → show_vertex', 'Preview.pipeline → show', 'Preview.bake → gpu/crust.metal#bake_crust']);
    // Two shaders are called `knead`: each file means the one it includes.
    expect(shaders(bakery['core/Dough.mm']!)).toEqual(['Dough.Dough → core/dough_kernels.h#knead', 'Dough.Dough → core/dough_kernels.h#rise']);
    expect(shaders(bakery['old/Compare.mm']!)).toEqual(['oldKnead → old/kernels.h#knead']);
  });

  it('is never a certain call, and only for the whole name of something the app can run', () => {
    for (const f of Object.values(bakery)) if (!f.path.startsWith('gpu/')) expect(f.calls.filter((c) => /knead|rise|show|bake_crust/.test(c.to))).toEqual([]);
    const gpu = '#include <metal_stdlib>\nfloat brown(float t) { return t; }\nkernel void heat(device float *t [[buffer(0)]]) { t[0] = brown(t[0]); }\n';
    const { facts } = factsOf({ 'Oven.swift': 'import Metal\nfunc run(_ l: MTLLibrary) { l.makeFunction(name: "heat"); print("brown", "heat it", "reheat") }\n', 'gpu/oven.metal': gpu });
    expect(short(facts, facts.maybe ?? [])).toEqual(['run → gpu/oven.metal#heat']);
  });
});
