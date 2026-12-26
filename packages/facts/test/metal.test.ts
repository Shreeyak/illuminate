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
    const graph = factsOf({ 'g.h': 'class vertex { public: int x; };\nclass Graph {\n public:\n  vertex const& source(int e) const { return v; }\n  vertex next(int e) const { return source(e); }\n  vertex v;\n};\nvertex const *first(const Graph &g) { return &g.source(1); }\n' });
    expect(graph.parsed).toBe(true);
    expect(short(graph.facts, graph.facts.calls)).toEqual(['Graph.next → Graph.source', 'first → Graph.source']);
  });

  it('finds a shader by its name whatever is written before it', () => {
    const files = {
      'App.swift': 'import Metal\nfunc go(l: MTLLibrary) { for n in ["bake", "cook", "fry", "hit", "see"] { l.makeFunction(name: n) } }\n',
      'a.metal': '[[kernel, max_total_threads_per_threadgroup(64)]] void bake(device float *t [[buffer(0)]]) {}\n[[max_total_threads_per_threadgroup(64)]] kernel void cook(device float *t [[buffer(0)]]) {}\n[[early_fragment_tests]] fragment float4 fry(float4 p [[stage_in]]) { return p; }\nintersection(triangle, triangle_data) bool hit(float3 o [[origin]]) { return true; }\n[[visible]] float see(float t) { return t; }\n',
    };
    expect(factsOf(files).facts.maybe!.map((m) => m.to)).toEqual(['bake', 'cook', 'fry', 'hit', 'see'].map((n) => `a.metal#${n}`));
    expect(names(factsOf(files, 'a.metal').facts)).toEqual(['function bake', 'function cook', 'function fry', 'function hit', 'function see']);
  });

  it('knows a header that asks which Metal reads it from one that asks whether it is Metal', () => {
    const header = (test: string) => factsOf({ 'heat.h': `#include <metal_stdlib>\n${test}\ninline float warm(float x) { return x; }\n#endif\nkernel void bake(device float *t [[buffer(0)]]) {}\n` }).facts.symbols.some((s) => s.metal);
    expect(['#if __METAL_VERSION__ >= 300'].map(header)).toEqual([true]);
    expect(['#ifdef __METAL_VERSION__', '#if defined(__METAL_VERSION__)', '#if __METAL_VERSION__'].map(header)).toEqual([false, false, false]);
  });

  it('never leads the app\'s own code into a header that is Metal', () => {
    const files = { 'App.swift': 'func go() -> Float { return warm(1) }\n', 'gpu/heat.h': '#include <metal_stdlib>\ninline float warm(float x) { return x; }\n' };
    expect(factsOf(files).facts.maybe).toBeUndefined();
  });

  it('leaves OpenCL alone, which shares some of the words', () => {
    const { facts } = factsOf({ 'cl.cpp': 'const char *source = R"(\nfloat warm(float a) { return a; }\nkernel void heat(global float *t, constant float *w) { t[0] = warm(w[0]); }\n)";\nvoid go() { clCreateKernel(p, "heat", 0); }\n' });
    expect(names(facts)).toEqual(['function go']);
    expect(facts.maybe).toBeUndefined();
  });
});

describe('shaders put together from strings', () => {
  const read = (path: string, source: string) => { const { facts } = factsOf({ [path]: source }); return { shaders: facts.symbols.filter((s) => s.metal).map((s) => source.slice(s.span.start, s.span.end)), calls: short(facts, facts.calls) }; };

  it('reads what an escape stands for', () => {
    const { shaders, calls } = read('Oven.m', '#import <Metal/Metal.h>\nNSString *k = @"float brown(float t) {\\r\\n"\n"\\treturn t;\\r\\n}\\n"\n"kernel void bake(device float *t [[buffer(0)]]) {\\n"\n"\\tbrown(t[0]);\\n}\\n";\n');
    expect(shaders.map((s) => s.slice(0, 12))).toEqual(['float brown(', 'kernel void ']);
    expect(calls).toEqual(['bake → brown']);
  });

  it('keeps a macro that goes on in the next line in one piece', () => {
    const { calls } = read('Oven.cc', '// metal\nconst char *k = "#define TWICE(x) \\\\\\n  warm(x)\\nfloat warm(float x) { return x; }\\n"\n"kernel void bake(device float *t [[buffer(0)]]) {}\\n";\n');
    expect(calls).toEqual([]);
  });

  it('puts strings of different kinds together', () => {
    const c = 'const char *k = "#include <metal_stdlib>\\n" R"(\nfloat brown(float t) { return t; }\n)" R"(\nkernel void bake(device float *t [[buffer(0)]]) { t[0] = brown(t[0]); }\n)";\n';
    expect(read('Oven.cc', c)).toEqual({ shaders: ['float brown(float t) { return t; }', 'kernel void bake(device float *t [[buffer(0)]]) { t[0] = brown(t[0]); }'], calls: ['bake → brown'] });
    const swift = 'import Metal\nlet s = "float brown(float t) { return t; }\\n" +\n  "kernel void bake(device float *t [[buffer(0)]]) {\\n" +\n  " t[0] = brown(t[0]);\\n" +\n  "}\\n"\n';
    expect(read('Oven.swift', swift).calls).toEqual(['bake → brown']);
  });

  it('reads around what Swift fills in, a type included', () => {
    const { calls } = read('Oven.swift', 'import Metal\nlet s = """\n#include <metal_stdlib>\n\\(shared)\n\\(type) brown(\\(type) t) { return t; }\nkernel void bake(device \\(type) *t [[buffer(0)]]) { t[0] = brown(\\(heat)); }\n"""\n');
    expect(calls).toEqual(['bake → brown']);
  });
});

describe('the numbers the app and a shader give buffers and textures', () => {
  const METAL = 'kernel void bake(device float *trays [[buffer(0)]], constant float &heat [[buffer(1)]], texture2d<float> flour [[texture(0)]], uint at [[thread_position_in_grid]]) { use(trays, heat, flour); }\nkernel void cool(device float *trays [[buffer(0)]]) { use(trays); }\nkernel void spare(device float *trays [[buffer(0)]], device float *extra [[buffer(1), function_constant(big)]]) { use(trays, extra); }\nkernel void loose(device float *trays) {}\nkernel void either(device float *trays [[buffer(0)]],\n#if BIG\n  device float *big [[buffer(1)]],\n#endif\n  uint at [[thread_position_in_grid]]) {}\nkernel void maybe(device float *trays [[buffer(0)]], device float *extra [[function_constant(big)]]) {}\nvertex float4 corner(constant float2 *at [[buffer(0)]]) { return at[0]; }\nfragment float4 glaze(Corner in [[stage_in]], texture2d<float> photo [[texture(1)]]) { return photo.read(0); }\n';
  /** What an Objective-C++ class says that makes `p` and then runs `body`. */
  const objc = (body: string, make = 'p = pipeline(library, "bake");') =>
    factsOf({ 'Oven.mm': `struct Oven {\n  void make() { ${make} }\n  void run(id<MTLCommandBuffer> c) {\n${body}\n  }\n  void dispatch(id<MTLComputeCommandEncoder> e) { [e dispatchThreads:n threadsPerThreadgroup:n]; }\n  void dispatchAll(id<MTLComputeCommandEncoder> e) { more(e); [e dispatchThreads:n threadsPerThreadgroup:n]; }\n  void more(id<MTLComputeCommandEncoder> e) { [e setBuffer:b offset:0 atIndex:1]; }\n  id<MTLComputePipelineState> p, q;\n};\n`, 'oven.metal': METAL }).facts.slots?.map((s) => ({ ...s, shader: s.shader.split('#')[1] })) ?? [];
  const begin = 'id<MTLComputeCommandEncoder> e = [c computeCommandEncoder];\n[e setComputePipelineState:p];\n';
  const set = (...slots: string[]) => slots.map((s) => { const [kind, n] = s.split(' '); return `[e set${kind}:x ${kind === 'Buffer' ? 'offset:0 ' : ''}atIndex:${n}];`; }).join('\n');
  const run = '\n[e dispatchThreads:n threadsPerThreadgroup:n];\n[e endEncoding];';

  it('says nothing when they agree, and which differ when they don\'t', () => {
    expect(objc(begin + set('Buffer 0', 'Buffer 1', 'Texture 0') + run)).toEqual([]);
    expect(objc(begin + set('Buffer 0', 'Buffer 2') + run)).toEqual([{ shader: 'bake', line: 5, in: 'Oven.run', extra: ['buffer 2'], unset: ['buffer 1', 'texture 0'] }]);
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
  });

  it('leaves a number alone that is set and that the shader doesn\'t have, which does no harm', () => {
    expect(objc(begin + set('Buffer 0', 'Buffer 1', 'Texture 0', 'Texture 3') + run)).toEqual([]);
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
    expect(slots(corners, 'encoder.setFragmentTexture(photo, index: 0)')).toEqual([{ shader: 'oven.metal#glaze', line: 14, in: 'Preview.draw', extra: ['texture 0'], unset: ['texture 1'] }]);
    expect(slots('encoder.setFragmentBytes(&at, length: 8, index: 0)', 'encoder.setFragmentTexture(photo, index: 1)')).toEqual([
      { shader: 'oven.metal#corner', line: 14, in: 'Preview.draw', extra: [], unset: ['buffer 0'] },
    ]);
  });

  /** A Swift class that makes a pipeline and runs it with one buffer, and what else is said in its file and in others. */
  const swift = ({ make = 'pipeline = try! device.makeComputePipelineState(function: library.makeFunction(name: "bake")!)', use = 'pipeline', first = '', set = '', type = '', file = '', others = {}, metal = METAL, kind = 'final class' }: { kind?: string; make?: string; use?: string; first?: string; set?: string; type?: string; file?: string; others?: Record<string, string>; metal?: string }) =>
    factsOf({
      'Oven.swift': `import Metal\n${kind} Oven {\n    var pipeline: MTLComputePipelineState!\n    init(name: String) { ${make} }\n    func run(_ commands: MTLCommandBuffer) {\n        ${first}\n        let encoder = commands.makeComputeCommandEncoder()!\n        encoder.setComputePipelineState(${use})\n        encoder.setBuffer(trays, offset: 0, index: 0)\n        ${set}\n        encoder.dispatchThreads(size, threadsPerThreadgroup: group)\n        encoder.endEncoding()\n    }\n    ${type}\n}\n${file}\n`,
      'oven.metal': metal, ...others,
    }).facts.slots;

  it('goes by a pipeline that is made in one place and only ever read', () => {
    const plain = {
      'as it is': {}, 'on the object itself': { use: 'self.pipeline' },
      'unwrapped first': { first: 'guard let pipeline = pipeline else { return }' }, 'unwrapped by its name': { first: 'guard let pipeline else { return }' },
      'looked at elsewhere': { type: 'var width: Int { pipeline.threadExecutionWidth }' },
      'through a variable': { make: 'let bake = library.makeFunction(name: "bake")!; pipeline = try! device.makeComputePipelineState(function: bake)' },
      'by a function here that only runs it': { set: 'dispatch(encoder)', type: 'private func dispatch(_ encoder: MTLComputeCommandEncoder) { encoder.dispatchThreads(size, threadsPerThreadgroup: group) }' },
    };
    for (const [how, parts] of Object.entries(plain)) expect(swift(parts), how).toMatchObject([{ unset: ['buffer 1', 'texture 0'] }]);
  });

  it('says nothing when a pipeline could be another one', () => {
    const doubts = {
      'another object\'s': { use: 'filter.pipeline' },
      'one or the other': { use: 'big ? pipeline : other' },
      'one unless there is another': { make: 'pipeline = custom ?? pipeline(library, "bake")' },
      'a name put together': { make: 'pipeline = pipeline(library, "bake" + size)' },
      'a name that depends': { make: 'pipeline = pipeline(library, big ? "bake_huge" : "bake")' },
      'a name that is a default': { make: 'self.name = name; pipeline = pipeline(library, self.name)', type: 'var name = "bake"' },
      'each of several': { first: 'for pipeline in all {', set: '}' },
      'a small function\'s own': { first: 'all.forEach { pipeline in', set: '}' },
      'taken out of a case': { first: 'guard case let .ready(pipeline) = state else { return }' },
      'set again in another file': { others: { 'Big.swift': 'extension Oven { func grow() { pipeline = pipeline(library, "bake_large") } }\n' } },
      'filled in by a function': { type: 'func remake() { fill(&pipeline) }' },
      'another type\'s, given to it': { make: '', type: 'init(pipeline: MTLComputePipelineState) { self.pipeline = pipeline }', file: 'final class Grill {\n    var pipeline: MTLComputePipelineState!\n    init() { pipeline = pipeline(library, "bake") }\n}' },
    };
    for (const [why, parts] of Object.entries(doubts)) expect(swift(parts), why).toBeUndefined();
  });

  it('says nothing when the encoder could be given more out of sight', () => {
    const more = 'encoder.setBuffer(heat, offset: 0, index: 1); encoder.setTexture(flour, index: 0)';
    const doubts = {
      'another object\'s function': { set: 'heat.bind(encoder)', type: 'private func bind(_ encoder: MTLComputeCommandEncoder) {}' },
      'one a subclass can replace': { kind: 'open class', set: 'bind(encoder)', type: 'open func bind(_ encoder: MTLComputeCommandEncoder) {}' },
      'a small function written further down': { set: 'bind()', type: '', first: `defer { print("done") }`, use: 'pipeline)\n        func bind() { ' + more + ' }\n        print(1' },
    };
    for (const [why, parts] of Object.entries(doubts)) expect(swift(parts), why).toBeUndefined();
    expect(objc('#define BIND_ALL [e setBuffer:b offset:0 atIndex:1]\n' + begin + set('Buffer 0', 'Texture 0') + '\nBIND_ALL;' + run)).toEqual([]);
    // Work handed to a queue is no run of the shader, so which of the two pipelines runs still isn't known.
    expect(swift({ use: 'pipeline)\n        if big { DispatchQueue.main.async { done() } } else { encoder.setComputePipelineState(other)}\n        print(1' })).toBeUndefined();
  });

  it('says nothing when a description is changed between the pipelines made of it', () => {
    const draws = (make: string) => factsOf({ 'Shade.swift': `import Metal\nfinal class Shade {\n    private var shadow: MTLRenderPipelineState!\n    init() {\n        let d = MTLRenderPipelineDescriptor()\n        d.vertexFunction = library.makeFunction(name: "corner")\n        ${make}\n    }\n    func draw(_ commands: MTLCommandBuffer) {\n        let encoder = commands.makeRenderCommandEncoder(descriptor: pass)!\n        encoder.setRenderPipelineState(shadow)\n        encoder.setVertexBuffer(at, offset: 0, index: 0)\n        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)\n        encoder.endEncoding()\n    }\n}\n`, 'oven.metal': METAL }).facts.slots;
    const glaze = 'd.fragmentFunction = library.makeFunction(name: "glaze")';
    const made = (name: string) => `${name} = try! device.makeRenderPipelineState(descriptor: d)`;
    expect(draws(`${glaze}; ${made('shadow')}`)).toMatchObject([{ unset: ['texture 1'] }]);
    expect(draws(`${made('shadow')}; ${glaze}; ${made('full')}`)).toBeUndefined();
    expect(draws(`${glaze}; ${made('full')}; d.fragmentFunction = nil; ${made('shadow')}`)).toBeUndefined();
  });

  it('says nothing when which shader it is, or what that has, can\'t be told', () => {
    const doubts = {
      'the nearest of two': { others: { 'other/oven.metal': METAL } },
      'a parameter it never uses': { metal: 'kernel void bake(device float *trays [[buffer(0)]], constant float &heat [[buffer(1)]]) { trays[0] = 1; }\n' },
      'a type by another name': { metal: 'using Layers = array<texture2d<float>, 2>;\nkernel void bake(device float *trays [[buffer(0)]], Layers layers [[texture(0)]]) { use(trays, layers); }\n' },
      'two first lines for one body': { metal: '#if BIG\nkernel void bake(device float *trays [[buffer(0)]], constant float &heat [[buffer(1)]]) {\n#else\nkernel void bake(device float *trays [[buffer(0)]]) {\n#endif\n use(trays, heat);\n}\n' },
    };
    for (const [why, parts] of Object.entries(doubts)) expect(swift(parts), why).toBeUndefined();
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
