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
    const files = { 'a.metal': 'kernel a<b\n'.repeat(5_000), 'b.metal': 'kernel device '.repeat(20_000), 'c.swift': `import Metal\nlet name = "bake"\nlet source = """\n${'kernel device T<'.repeat(20_000)}\n"""\n` };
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

describe('the numbers the app and a shader give buffers and textures', () => {
  const METAL = 'kernel void bake(device float *trays [[buffer(0)]], constant float &heat [[buffer(1)]], texture2d<float> flour [[texture(0)]], uint at [[thread_position_in_grid]]) {}\nkernel void cool(device float *trays [[buffer(0)]]) {}\nkernel void spare(device float *trays [[buffer(0)]], device float *extra [[buffer(1), function_constant(big)]]) {}\nkernel void loose(device float *trays) {}\nkernel void either(device float *trays [[buffer(0)]],\n#if BIG\n  device float *big [[buffer(1)]],\n#endif\n  uint at [[thread_position_in_grid]]) {}\nkernel void maybe(device float *trays [[buffer(0)]], device float *extra [[function_constant(big)]]) {}\nvertex float4 corner(constant float2 *at [[buffer(0)]]) { return 0; }\nfragment float4 glaze(Corner in [[stage_in]], texture2d<float> photo [[texture(1)]]) { return 0; }\n';
  /** What an Objective-C++ class says that makes `p` and then runs `body`. */
  const objc = (body: string, make = 'p = pipeline(library, "bake");') =>
    factsOf({ 'Oven.mm': `struct Oven {\n  void make() { ${make} }\n  void run(id<MTLCommandBuffer> c) {\n${body}\n  }\n  void dispatch(id<MTLComputeCommandEncoder> e) { [e dispatchThreads:n threadsPerThreadgroup:n]; }\n  void dispatchAll(id<MTLComputeCommandEncoder> e) { more(e); [e dispatchThreads:n threadsPerThreadgroup:n]; }\n  void more(id<MTLComputeCommandEncoder> e) { [e setBuffer:b offset:0 atIndex:1]; }\n  id<MTLComputePipelineState> p, q;\n};\n`, 'oven.metal': METAL }).facts.slots?.map((s) => ({ ...s, shader: s.shader.split('#')[1] })) ?? [];
  const begin = 'id<MTLComputeCommandEncoder> e = [c computeCommandEncoder];\n[e setComputePipelineState:p];\n';
  const set = (...slots: string[]) => slots.map((s) => { const [kind, n] = s.split(' '); return `[e set${kind}:x ${kind === 'Buffer' ? 'offset:0 ' : ''}atIndex:${n}];`; }).join('\n');
  const run = '\n[e dispatchThreads:n threadsPerThreadgroup:n];\n[e endEncoding];';

  it('says nothing when they agree, and which differ when they don\'t', () => {
    expect(objc(begin + set('Buffer 0', 'Buffer 1', 'Texture 0') + run)).toEqual([]);
    expect(objc(begin + set('Buffer 0', 'Buffer 2') + run)).toEqual([{ shader: 'bake', line: 5, extra: ['buffer 2'], unset: ['buffer 1', 'texture 0'] }]);
    expect(objc(begin + `// ${set('Buffer 1')}\n` + set('Buffer 0', 'Texture 0') + run)).toMatchObject([{ unset: ['buffer 1'] }]);
  });

  it('counts what an earlier pipeline of the same encoder was given as still set', () => {
    const two = begin + set('Buffer 0', 'Buffer 1', 'Texture 0') + '\n[e dispatchThreads:n threadsPerThreadgroup:n];\n[e setComputePipelineState:q];' + run;
    expect(objc(two, 'p = pipeline(library, "bake"); q = pipeline(library, "cool");')).toEqual([]);
  });

  it('counts what is set early for a later pipeline as that one\'s, whatever is known of it', () => {
    const early = begin + set('Buffer 0', 'Buffer 1') + '\n[e dispatchThreads:n threadsPerThreadgroup:n];\n[e setComputePipelineState:q];\n' + set('Texture 0') + run;
    expect(objc(early, 'p = pipeline(library, "cool"); q = pipeline(library, "bake");')).toEqual([]);
    expect(objc(early, 'p = pipeline(library, "cool"); q = pipeline(library, "toast");')).toEqual([]);
    expect(objc(early, 'p = pipeline(library, "cool"); q = pipeline(library, "cool");')).toMatchObject([{ extra: ['buffer 1'] }, { extra: ['texture 0'] }]);
  });

  it('says nothing where the code leaves a doubt', () => {
    const less = set('Buffer 0');
    const doubts: Record<string, string[]> = {
      'which number is worked out': [begin + less + '\nfor (int i = 0; i < 2; i++) [e setBuffer:x offset:0 atIndex:i];' + run],
      'several are set at once': [begin + less + '\n[e setBuffers:all offsets:none withRange:NSMakeRange(1, 2)];' + run],
      'a function sets more': [begin + less + '\nmore(e);' + run],
      'code elsewhere is given it': [begin + less + '\nelsewhere(e);' + run],
      'nothing runs': [begin + less + '\n[e endEncoding];'],
      'which pipeline is chosen as it runs': [begin.replace(':p]', ':big ? p : q]') + less + run],
      'one of two pipelines': ['id<MTLComputeCommandEncoder> e = [c computeCommandEncoder];\nif (big) [e setComputePipelineState:q];\nelse [e setComputePipelineState:p];\n' + less + run],
      'a variable that holds either': [begin + less + run, 'p = pipeline(library, "bake"); p = pipeline(library, "cool");'],
      'a shader that numbers by itself': [begin + set('Buffer 3') + run, 'p = pipeline(library, "loose");'],
      'no shader of that name': [begin + less + run, 'p = pipeline(library, "toast");'],
    };
    Object.assign(doubts, {
      'a method of the app\'s own sets more': [begin + less + '\n[e bindCommon];' + run],
      'one that is written like Metal\'s': [begin + less + '\n[e setValue:x atIndex:1];' + run],
      'a function hands it on': [begin + less + '\ndispatchAll(e);\n[e endEncoding];'],
      'an encoder that any function here can reach': [begin.replace('id<MTLComputeCommandEncoder> e', 'e') + less + '\nbindCommon();' + run],
      'an encoder from the app\'s own code': [begin.replace('[c computeCommandEncoder]', '[self sharedComputeCommandEncoder:c]') + less + run],
      'it depends on how it is built': [begin + less + '\n#if BIG\n' + set('Buffer 1', 'Texture 0') + '\n#endif' + run],
      'a pipeline filled in by a function': [begin + less + run, 'p = pipeline(library, "bake"); remake(&p);'],
      'a shader whose own list depends on how it is built': [begin + set('Buffer 0') + run, 'p = pipeline(library, "either");'],
      'a shader with an optional buffer that has no number': [begin + set('Buffer 0', 'Buffer 1') + run, 'p = pipeline(library, "maybe");'],
    });
    for (const [why, [body, make]] of Object.entries(doubts)) expect(objc(body!, make), why).toEqual([]);
    // Not needed in every version of the shader.
    expect(objc(begin + less + run, 'p = pipeline(library, "spare");')).toEqual([]);
    // A function here that sets nothing is no doubt.
    expect(objc(begin + less + '\ndispatch(e);\n[e endEncoding];')).toHaveLength(1);
    // What is in a parameter depends on who calls, whatever a variable of that name holds.
    expect(factsOf({ 'Oven.mm': `void make() { p = pipeline(library, "bake"); }\nvoid run(id<MTLCommandBuffer> c, id<MTLComputePipelineState> p) {\n${begin}${less}${run}\n}\n`, 'oven.metal': METAL }).facts.slots).toBeUndefined();
  });

  it('knows a vertex shader\'s numbers from a fragment shader\'s, in Swift, through the function that makes the pipeline', () => {
    const source = (...set: string[]) => `import Metal
final class Preview {
    let pipeline: MTLRenderPipelineState
    init(device: MTLDevice) { self.pipeline = Self.make(device: device) }
    static func make(device: MTLDevice) -> MTLRenderPipelineState {
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "corner")
        descriptor.fragmentFunction = library.makeFunction(name: "glaze")
        return try! device.makeRenderPipelineState(descriptor: descriptor)
    }
    func texture() { let descriptor = MTLTextureDescriptor() }
    func draw(in commands: MTLCommandBuffer) {
        guard let encoder = commands.makeRenderCommandEncoder(descriptor: pass) else { return }
        encoder.setRenderPipelineState(pipeline)
        ${set.join('\n        ')}
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.endEncoding()
    }
}
`;
    const slots = (...set: string[]) => factsOf({ 'Preview.swift': source(...set), 'oven.metal': METAL }).facts.slots;
    const corners = 'encoder.setVertexBytes(&at, length: MemoryLayout<SIMD2<Float>>.stride, index: 0)';
    expect(slots(corners, 'encoder.setFragmentTexture(photo, index: 1)')).toBeUndefined();
    expect(slots(corners, 'encoder.setFragmentTexture(photo, index: 0)')).toEqual([{ shader: 'oven.metal#glaze', line: 14, extra: ['texture 0'], unset: ['texture 1'] }]);
    expect(slots('encoder.setFragmentBytes(&at, length: 8, index: 0)', 'encoder.setFragmentTexture(photo, index: 1)')).toEqual([
      { shader: 'oven.metal#corner', line: 14, extra: [], unset: ['buffer 0'] }, { shader: 'oven.metal#glaze', line: 14, extra: ['buffer 0'], unset: [] },
    ]);
  });

  it('takes no longer over brackets and quotes that never close', () => {
    const files = { 'a.mm': `void f() {\nid<E> e = [c computeCommandEncoder]; [e setComputePipelineState:p];\np = make("bake"); ${'[e setBuffer:( '.repeat(3_000)}\n${'a = (" '.repeat(3_000)}`, 'oven.metal': METAL };
    const started = Date.now();
    factsOf(files);
    expect(Date.now() - started).toBeLessThan(5_000);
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
