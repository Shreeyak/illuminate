// Asking the compiler: only the person's click starts a build, one at a time, and stopping illuminate stops it. Those use
// a scripted compiler. The last tests read and build tiny projects for real: C and C++ where there is a clang, the rest
// where there is a Swift toolchain.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { check, compilerDir, parseMap, readCompiled, saveCompiled } from '@illuminate/core';
import { parseCompilerIndex } from '@illuminate/facts';
import { clangPlaces, clangWithLibclang } from '../src/clang-tools';
import { compileCommands } from '../src/compile-commands';
import { SHADERS, buildStep, errorOf, keepResolved, buildsIn, libclangTools, linuxUsr, realCompiler, swiftStore, type Compiler, type CompileResult } from '../src/compiler';
import { joinedIndex } from '../src/libclang-reader';
import { includesIn } from '../src/metal-shaders';
import { startServer, type CompilerState, type IlluminateServer, type ServerEvent, type ServerOptions } from '../src/server';
import { cleanup, copyBakery, copyCareApp, waitFor } from './helpers';

const HOME = process.env.HOME;
const tmp: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'illuminate-compiler-')); tmp.push(d); return d; };
const servers: IlluminateServer[] = [];
// What builds leave behind is kept in the home folder.
beforeAll(() => {
  process.env.HOME = temp();
  if (homedir() !== process.env.HOME) throw new Error('the home folder is still the real one');
});
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => s.close())); });
afterAll(() => { process.env.HOME = HOME; cleanup(); for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

const put = (dir: string, files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
};

const BUILD = { path: '', label: 'The Swift package', command: 'swift build --build-tests' };
/** A compiler that builds until it is told how the build ended, or stopped. */
function heldCompiler() {
  const seen = { started: 0, stopped: false, what: null as unknown };
  let finish = (_: CompileResult) => {};
  let say = (_: string) => {};
  const compiler: Compiler = {
    builds: async () => [BUILD],
    compile: (_root, what, o = {}) => new Promise((resolve, reject) => {
      seen.started++;
      seen.what = what;
      finish = resolve;
      say = (text) => o.onProgress?.(text);
      o.signal?.addEventListener('abort', () => { seen.stopped = true; reject(new Error('The build was stopped.')); });
    }),
  };
  return { compiler, seen, finish: (r: CompileResult) => finish(r), say: (text: string) => say(text) };
}

const KITCHEN = 'Sources/BakeryCore/Kitchen.swift';
const meta = { id: 'm', question: 'q', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', commit: null, makerSession: null, explainerSession: null, cost: 0, parent: null };
async function start(o: Partial<ServerOptions>, root = copyBakery()) {
  const cite = (text: string) => [{ file: KITCHEN, line: readFileSync(join(root, KITCHEN), 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1, text }];
  if (existsSync(join(root, KITCHEN))) {
    const node = (id: string, text: string) => ({ id, area: 'a', name: id, symbol: `${KITCHEN}#Kitchen.${id}`, evidence: cite(text) });
    const map = { version: 1, question: 'q', areas: [{ id: 'a', label: 'App' }], absences: [], tour: [], nodes: [node('serve', 'public func serve'), node('plan', 'func plan(for')], edges: [{ id: 'e', from: 'serve', to: 'plan', kind: 'calls', label: 'plans', evidence: cite('plan(for: order.kind)') }] };
    put(root, { '.illuminate/maps/m.json': JSON.stringify({ meta, map }) });
  }
  const server = await startServer({ root, port: 0, viewerDir: join(root, 'no-viewer'), ...o });
  servers.push(server);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${server.url}${path}`, { method, headers: { 'x-illuminate-token': server.token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() as any };
  };
  const state = async () => (await call('GET', '/api/maps/m')).body.compiler as CompilerState | null;
  return { server, root, call, state };
}

describe('building from the page', () => {
  it('is offered on a map of Swift code, and builds only what was offered, once it is asked for', async () => {
    const held = heldCompiler();
    const { call, state, server } = await start({ compiler: held.compiler });
    expect(await state()).toEqual({ building: null, last: null, lastShaders: null, builds: [BUILD] });
    expect((await call('POST', '/api/compiler', { path: '../elsewhere' })).status).toBe(400);
    expect((await call('POST', '/api/compiler', { path: '', scheme: 'Other' })).status).toBe(400);
    expect((await fetch(`${server.url}/api/compiler`, { method: 'POST', body: '{"path":""}' })).status).toBe(401);
    expect((await call('GET', '/api/compiler')).status).toBe(404);
    expect(held.seen.started).toBe(0);
    expect((await call('POST', '/api/compiler', { path: '' })).status).toBe(202);
    expect(held.seen).toMatchObject({ started: 1, what: BUILD });
  });

  it('runs one at a time, says how it is going, and how it ended', async () => {
    const held = heldCompiler();
    const { call, state, server } = await start({ compiler: held.compiler });
    const events: ServerEvent[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?t=${server.token}`);
    ws.on('message', (m) => events.push(JSON.parse(String(m)) as ServerEvent));
    await new Promise((r) => ws.once('open', r));
    await call('POST', '/api/compiler', { path: '' });
    expect((await call('POST', '/api/compiler', { path: '' })).status).toBe(409);
    held.say('Compiling Oven (3 of 9)');
    expect((await state())!.building).toMatchObject({ label: BUILD.label, text: 'Compiling Oven (3 of 9)' });
    held.finish({ covered: 5, total: 6, error: null });
    const ended = await waitFor(() => events.find((e) => e.type === 'compiler' && !e.building));
    expect(ended).toMatchObject({ last: { covered: 5, total: 6, error: null } });
    expect(events.filter((e) => e.type === 'compiler').length).toBe(3); // started, one step, ended
    expect(held.seen.started).toBe(1);
  });

  it('stops when asked, which isn\'t a failure', async () => {
    const held = heldCompiler();
    const { call, state } = await start({ compiler: held.compiler });
    await call('POST', '/api/compiler', { path: '' });
    expect((await call('DELETE', '/api/compiler')).status).toBe(200);
    expect(held.seen.stopped).toBe(true);
    expect(await state()).toMatchObject({ building: null, last: null });
  });

  it('keeps illuminate running with no tab open, and ends with it', async () => {
    const held = heldCompiler();
    const stops: string[] = [];
    const { call, server } = await start({ compiler: held.compiler, autoStop: { beforeFirstTabMs: 80, afterLastTabMs: 80 }, onStop: (r) => stops.push(r) });
    await call('POST', '/api/compiler', { path: '' });
    await new Promise((r) => setTimeout(r, 250));
    expect(stops).toEqual([]);
    await server.close();
    expect(held.seen.stopped).toBe(true);
  });

  it('offers a build that leaves Swift out only on a map with C, C++ or Objective-C', async () => {
    const cmake = { path: 'CMakeLists.txt', label: 'The CMake project', command: 'cmake', cOnly: true as const };
    const compiler = { ...heldCompiler().compiler, builds: async () => [BUILD, cmake] };
    expect((await (await start({ compiler })).state())!.builds).toEqual([BUILD]);
    const root = copyBakery('c');
    const cite = [{ file: 'core/main.cc', line: 1, text: '#include' }];
    const node = (id: string) => ({ id, area: 'a', name: id, evidence: cite });
    put(root, { '.illuminate/maps/m.json': JSON.stringify({ meta, map: { version: 1, question: 'q', areas: [{ id: 'a', label: 'A' }], nodes: [node('x'), node('y')], edges: [{ id: 'e', from: 'x', to: 'y', kind: 'then', label: 'then', evidence: cite }], absences: [], tour: [] } }) });
    expect((await (await start({ compiler }, root)).state())!.builds).toEqual([BUILD, cmake]);
  });

  it('offers the Metal compiler on a map with shaders, in a file of their own or in a string', async () => {
    const compiler = { ...heldCompiler().compiler, builds: async () => [BUILD, SHADERS] };
    expect((await (await start({ compiler })).state())!.builds).toEqual([BUILD]);
    for (const [file, source] of [['gpu/oven.metal', 'kernel void bake() {}\n'], ['Oven.swift', 'let source = "#include <metal_stdlib>"\n']] as const) {
      const root = put(copyBakery('c'), { [file]: source });
      const cite = [{ file, line: 1, text: source.trim() }];
      const node = (id: string) => ({ id, area: 'a', name: id, evidence: cite });
      put(root, { '.illuminate/maps/m.json': JSON.stringify({ meta, map: { version: 1, question: 'q', areas: [{ id: 'a', label: 'A' }], nodes: [node('x'), node('y')], edges: [{ id: 'e', from: 'x', to: 'y', kind: 'then', label: 'then', evidence: cite }], absences: [], tour: [] } }) });
      expect((await (await start({ compiler }, root)).state())!.builds).toEqual([BUILD, SHADERS]);
    }
  });

  it('offers no build that leaves Swift out for Swift code beside a shader', async () => {
    const cmake = { path: 'CMakeLists.txt', label: 'The CMake project', command: 'cmake', cOnly: true as const };
    const root = put(copyBakery('c'), { 'App.swift': 'func a() {}\n', 'gpu/oven.metal': 'kernel void bake() {}\n' });
    const cite = [{ file: 'App.swift', line: 1, text: 'func a' }, { file: 'gpu/oven.metal', line: 1, text: 'kernel void' }];
    const node = (id: string) => ({ id, area: 'a', name: id, evidence: cite });
    put(root, { '.illuminate/maps/m.json': JSON.stringify({ meta, map: { version: 1, question: 'q', areas: [{ id: 'a', label: 'A' }], nodes: [node('x'), node('y')], edges: [{ id: 'e', from: 'x', to: 'y', kind: 'then', label: 'then', evidence: cite }], absences: [], tour: [] } }) });
    expect((await (await start({ compiler: { ...heldCompiler().compiler, builds: async () => [cmake, SHADERS] } }, root)).state())!.builds).toEqual([SHADERS]);
  });

  it('keeps how the Metal compiler ended apart from how the app\'s build did, after a restart too', async () => {
    const held = heldCompiler();
    const root = put(copyBakery(), { 'Oven.swift': 'let source = "#include <metal_stdlib>"\n' });
    const first = await start({ compiler: { ...held.compiler, builds: async () => [BUILD, SHADERS] } }, root);
    await first.state();
    expect((await first.call('POST', '/api/compiler', { path: SHADERS.path })).status).toBe(202);
    held.finish({ covered: 1, total: 1, error: 'error: no such shader' });
    await waitFor(async () => (await first.state())!.lastShaders);
    expect(await first.state()).toMatchObject({ building: null, last: null, lastShaders: { error: 'error: no such shader' } });
    const said = { 'Oven.swift': { hash: '1', calls: [], maybe: [], not: [] } };
    saveCompiled(root, {}, said);
    expect(await (await start({ compiler: held.compiler }, root)).state()).toMatchObject({ last: null, lastShaders: { at: expect.any(Number) } });
    saveCompiled(root, said);
    expect(await (await start({ compiler: held.compiler }, root)).state()).toMatchObject({ last: { at: expect.any(Number) }, lastShaders: null });
  });

  it('isn\'t offered on a map without Swift, C, C++ or Objective-C, or where nothing can be built', async () => {
    const none = await start({ compiler: { ...heldCompiler().compiler, builds: async () => [] } });
    expect(await none.state()).toBeNull();
    const root = put(copyCareApp(), { '.illuminate/maps/m.json': JSON.stringify({ meta, map: { version: 1, question: 'q', areas: [{ id: 'a', label: 'A' }], nodes: [], edges: [], absences: [], tour: [] } }) });
    expect(await (await start({ compiler: heldCompiler().compiler }, root)).state()).toBeFalsy();
  });
});

describe('what can be built', () => {
  const pbxproj = (...targets: [string, string][]) => targets.map(([name, type]) => `\t\tA1 /* ${name} */ = {\n\t\t\tisa = PBXNativeTarget;\n\t\t\tname = ${name};\n\t\t\tproductType = "com.apple.product-type.${type}";\n\t\t};\n`).join('');

  it('is every package, and on a Mac every scheme, the app nearest the top first', () => {
    const dir = put(temp(), {
      'Package.swift': '',
      'Shop.xcodeproj/project.pbxproj': pbxproj(['Widget', 'app-extension'], ['Shop', 'application'], ['ShopTests', 'bundle.unit-test']),
      'Tools/Lint/Package.swift': '',
      '.build/checkouts/Other/Package.swift': '',
      'Pods/Pods.xcodeproj/project.pbxproj': pbxproj(['Pods', 'framework']),
    });
    const packages = ['swift build --build-tests', 'swift build --build-tests --package-path Tools/Lint'];
    expect(buildsIn(dir).map((b) => b.command)).toEqual(process.platform === 'darwin'
      ? ['xcodebuild build -project Shop.xcodeproj -scheme Shop', 'xcodebuild build -project Shop.xcodeproj -scheme Widget', ...packages]
      : process.platform === 'win32' ? [] : packages);
    expect(buildsIn(temp())).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('is a CMake project too, or the list of commands a build tool left', () => {
    const dir = put(temp(), {
      'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.16)\nproject(Bakery CXX)\nadd_subdirectory(oven)\n',
      'oven/CMakeLists.txt': 'project(Oven)\n',
      'oven/Package.swift': '',
      'build/compile_commands.json': '[]',
      'docs/CMakeLists.txt': '# nothing to build\n',
    });
    expect(buildsIn(dir).map((b) => [b.path, b.cOnly])).toEqual([['build/compile_commands.json', true], ['CMakeLists.txt', true], ['oven', undefined]]);
  });
});

describe('a compile_commands.json', () => {
  it('gives each file the options it is compiled with, without what says what to write', () => {
    const dir = realpathSync(put(temp(), { 'a.c': '', 'b c.cc': '', 'out/x': '' }));
    const read = (...entries: object[]) => compileCommands(JSON.stringify(entries.map((e) => ({ directory: join(dir, 'out'), ...e })))).map((c) => [c.file.slice(dir.length + 1), ...c.args]);
    expect(read({ file: '../a.c', command: 'ccache /usr/bin/cc -DNAME=\\"till\\" "-I/a b" -I\'c d\' -MD -MF a.d -o a.o -c ../a.c' })).toEqual([['a.c', '-DNAME="till"', '-I/a b', '-Ic d', '../a.c']]);
    expect(read({ file: join(dir, 'b c.cc'), arguments: ['clang++-18', '-std=c++20', '-c', 'b c.cc', '-ob.o'] })).toEqual([['b c.cc', '--driver-mode=g++', '-std=c++20', 'b c.cc']]);
    // What a Linux kernel or an autotools project says, and a file set apart from the options.
    expect(read({ file: '../a.c', command: 'cc -Wp,-MMD,.a.o.d -Wp,-D_FORTIFY_SOURCE=2,-MD,a.d -Wp,-DX -Wall --write-dependencies --save-temps=obj -save-stats -c -o a.o -- ../a.c' })).toEqual([['a.c', '-Wp,-D_FORTIFY_SOURCE=2', '-Wp,-DX', '-Wall', '../a.c']]);
    // Once, however often it is listed; and not a file that isn't there.
    expect(read({ file: '../a.c', command: 'cc -c ../a.c -o 1.o' }, { file: '../a.c', command: 'cc -c ../a.c -o 2.o' }, { file: 'gone.c', command: 'cc -c gone.c' })).toEqual([['a.c', '../a.c']]);
    expect([compileCommands('{'), compileCommands('{}'), compileCommands('[null, {"file": 1}]')]).toEqual([[], [], []]);
  });
});

describe('a build\'s output', () => {
  it('is said in a few words', () => {
    expect(buildStep('[12/40] Compiling BakeryCore Oven.swift')).toBe('Compiling BakeryCore (12 of 40)');
    expect(buildStep("SwiftCompile normal arm64 /x/Oven.swift (in target 'Shop' from project 'Shop')")).toBe('Building Shop');
    expect(buildStep('Fetching https://example.com/kit.git')).toBe('Getting the packages it depends on');
    expect(buildStep('    cd /x')).toBeNull();
  });

  it('says why it failed: its errors, each once, or its last lines', () => {
    expect(errorOf(['[1/2] Compiling A', '/x/a.swift:1:1: error: no such thing', '/x/a.swift:1:1: error: no such thing', 'error: it broke:', '', '  because', 'done'])).toBe('/x/a.swift:1:1: error: no such thing\nerror: it broke: because');
    expect(errorOf(['-- Detecting', 'CMake Error at CMakeLists.txt:3 (add_subdirectory):', '  There is no folder "oven".', '', 'done'])).toBe('CMake Error at CMakeLists.txt:3 (add_subdirectory): There is no folder "oven".');
    expect(errorOf(['one', '', 'two'])).toBe('one\ntwo');
  });
});

describe('the package versions a build writes into the repo', () => {
  it('are put back as they were, and what was made for them is taken away', () => {
    const dir = put(temp(), { 'a/Package.resolved': 'mine' });
    const kept = keepResolved(join(dir, 'a/Package.resolved'));
    writeFileSync(join(dir, 'a/Package.resolved'), 'the build\'s');
    kept();
    expect(readFileSync(join(dir, 'a/Package.resolved'), 'utf8')).toBe('mine');

    const made = keepResolved(join(dir, 'b/c/Package.resolved'));
    put(dir, { 'b/c/Package.resolved': 'the build\'s' });
    made();
    expect(readdirSync(dir)).toEqual(['a']);
    // Something else that turned up there meanwhile stays.
    const beside = keepResolved(join(dir, 'b/c/Package.resolved'));
    put(dir, { 'b/c/Package.resolved': 'the build\'s', 'b/notes.txt': 'mine' });
    beside();
    expect(readdirSync(join(dir, 'b'))).toEqual(['notes.txt']);
  });
});

it('looks for a shader\'s includes where the repo has them, through what they include', () => {
  const root = put(temp(), {
    'gpu/oven.metal': '#include "shared/heat.h"\n#include "beside.h"\n#include <metal_stdlib>\n',
    'gpu/beside.h': '',
    'lib/shared/heat.h': '#include "units.h"\n',
    'units/units.h': '',
  });
  expect(includesIn(root)('gpu/oven.metal')).toEqual({ dirs: ['lib/', 'units/'], files: new Set(['gpu/oven.metal', 'gpu/beside.h', 'lib/shared/heat.h', 'units/units.h']), sure: true, outside: false });
});

it('knows when another file could be the one a shader includes', () => {
  const root = put(temp(), {
    'one/oven.metal': '#include "heat.h"\n', 'one/inc/heat.h': '', 'two/inc/heat.h': '',
    'far.metal': '#include "heat.h"\n', 'macro.metal': '#define HEAT "one/inc/heat.h"\n#include HEAT\n',
  });
  const includes = includesIn(root);
  expect(includes('one/oven.metal')).toMatchObject({ dirs: ['one/inc/'], sure: true });
  expect([includes('far.metal').sure, includes('macro.metal').sure]).toEqual([false, false]);
});

it('gives the Metal compiler no shader that leads out of the repo or to a secret file', () => {
  const out = put(temp(), { 'plain.h': 'token\n' });
  const root = put(temp(), {
    '.env': 'KEY=1\n', 'gpu/away.metal': `#include "../../${basename(out)}/plain.h"\n`, 'gpu/key.metal': '#include "../.env"\n', 'gpu/link.metal': '#include "link.h"\n', 'gpu/fine.metal': '#include <metal_stdlib>\n',
    'gpu/through.metal': '#include "parts.inc"\n', 'gpu/parts.inc': '#include "../.env"\n',
  });
  symlinkSync(join(out, 'plain.h'), join(root, 'gpu/link.h'));
  const includes = includesIn(root);
  expect(['away', 'key', 'link', 'through', 'fine'].map((f) => includes(`gpu/${f}.metal`).outside)).toEqual([true, true, true, true, false]);
});

describe('finding a clang with its libclang', () => {
  const tools = () => realpathSync(put(temp(), {
    'swiftly/bin/swiftly': '', 'bare/bin/clang': '', 'bare/lib/libclang-cpp.so.21.1': '',
    'llvm/bin/clang-21': '', 'llvm/lib/libclang-21.so.1': '', 'llvm/lib/libclang-cpp.so.21.1': '',
  }));

  it('passes over swiftly\'s launcher and a clang without the library', () => {
    const dir = tools();
    for (const d of ['path', 'swiftly/bin']) mkdirSync(join(dir, d), { recursive: true });
    symlinkSync(join(dir, 'swiftly/bin/swiftly'), join(dir, 'swiftly/bin/clang'));
    symlinkSync(join(dir, 'llvm/bin/clang-21'), join(dir, 'path/clang'));
    const places = ['swiftly/bin/clang', 'bare/bin/clang', 'nowhere/clang', 'path/clang'].map((p) => join(dir, p));
    expect(clangWithLibclang(places)).toEqual({ clang: join(dir, 'llvm/bin/clang-21'), library: join(dir, 'llvm/lib/libclang-21.so.1') });
    expect(clangWithLibclang(places.slice(0, 3))).toBeNull();
  });

  it('never asks Apple\'s clang on a Mac, which may only offer to install developer tools', () => {
    expect(clangPlaces('darwin', '/usr/bin')).not.toContain('/usr/bin/clang');
    expect(clangPlaces('linux', '/usr/bin')).toContain('/usr/bin/clang');
  });
});

describe('finding the Swift toolchain on Linux', () => {
  it('asks swiftc where it is, since swiftly puts only a launcher on the PATH', async () => {
    const dir = realpathSync(put(temp(), { 'kept/6.4/usr/lib/swift/x': '' }));
    const said = JSON.stringify({ paths: { runtimeResourcePath: join(dir, 'kept/6.4/usr/lib/swift') } });
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin/launcher'), `#!/bin/sh\necho '${said}'\n`, { mode: 0o755 });
    symlinkSync(join(dir, 'bin/launcher'), join(dir, 'bin/swiftc'));
    expect(await linuxUsr(join(dir, 'bin/swiftc'))).toBe(join(dir, 'kept/6.4/usr'));
  });

  it('goes by where swiftc really is when it does not answer', async () => {
    const dir = realpathSync(put(temp(), { 'usr/bin/swiftc': 'not a program' }));
    expect(await linuxUsr(join(dir, 'usr/bin/swiftc'))).toBe(join(dir, 'usr'));
  });
});

it('finds the index wherever swift build left it, and takes the newest', () => {
  const out = put(temp(), { 'debug/index/store/v5/units/a': '' });
  const old = join(out, 'debug/index/store'), now = join(out, 'out/Products/Debug-linux-x86_64/index/store');
  expect(swiftStore(out)).toBe(old);
  put(out, { 'out/Products/Debug-linux-x86_64/index/store/v5/units/b': '' });
  utimesSync(join(old, 'v5/units'), new Date(1000), new Date(1000));
  expect(swiftStore(out)).toBe(now);
  expect(swiftStore(temp())).toMatch(/debug\/index\/store$/);
});

it('keeps once what a header gives each file that includes it', () => {
  const header = 'a.h\tD\t1\t6\t12\tc:@F@ring#\tring';
  const index = parseCompilerIndex(joinedIndex([
    { text: `${header}\nb.cc\tR\t2\t3\t12\tc:@F@ring#\tring\n\tO\tx\ty\n`, at: 1 },
    { text: `c.cc\tR\t4\t5\t12\tc:@F@ring#\tring\n${header}\n`, at: 2 },
  ]).replaceAll('\ta.h', '\t/r/a.h').replaceAll('\tb.cc', '\t/r/b.cc').replaceAll('\tc.cc', '\t/r/c.cc'), '/r');
  expect(index.files.map((f) => [f.path, f.builtAt, f.definitions.length, f.references.length])).toEqual([['a.h', 2, 1, 0], ['b.cc', 1, 0, 1], ['c.cc', 2, 0, 1]]);
  expect([...index.overrides]).toEqual([['x', new Set(['y'])]]);
});

// C and C++ need a clang, and no Swift: each of these is read by what illuminate would pick here, and by `libclang` where
// that isn't already it.
const found = (await realCompiler.builds(put(temp(), { 'compile_commands.json': '[]' }))).length > 0;
const libclang = libclangTools();
const readers = [
  ...(found ? [['what is found here', undefined] as const] : []),
  ...(libclang && process.platform === 'darwin' ? [['libclang', libclang] as const] : []),
];
describe.skipIf(!readers.length)('a real reading of C and C++', () => {
  it.each(readers)('settles C++ from how each file is compiled, and doubts only the files it found errors in (%s)', async (_, cTools) => {
    const root = realpathSync(put(temp(), {
      'oven.h': 'struct Oven {\n  void heat(int degrees);\n  void heat(char letter);\n};\ntemplate <class T> struct Tray { Tray() {} void load() {} };\n',
      'oven.cc': '#include "oven.h"\nvoid Oven::heat(int degrees) {}\nvoid Oven::heat(char letter) {}\n',
      'bake.cc': '#include "oven.h"\nvoid bake(Oven& oven) { oven.heat(\'c\'); }\nvoid every(void (*what)(Oven&));\nvoid all() { every(bake); }\n',
      'burn.cc': '#include "oven.h"\nvoid burn(Oven& oven) { oven.heat(\'c\'); oven.explode(); }\n',
      // A build may name the project's own folders as system ones.
      'sys/hot.h': 'inline void hot() {}\n',
      'fill.cc': '#include "oven.h"\n#include <hot.h>\nvoid fill() { Tray<int> tray; hot(); }\n',
    }));
    const list = ['oven.cc', 'bake.cc', 'burn.cc', 'fill.cc'].map((file) => ({ directory: root, file, command: `c++ -isystem sys -Wp,-MMD,.${file}.d -c ${file} -o ${file}.o` }));
    put(root, { 'compile_commands.json': JSON.stringify(list) });
    const [build] = await realCompiler.builds(root);
    expect(build).toMatchObject({ path: 'compile_commands.json' });
    const r = await realCompiler.compile(root, build!, { ...(cTools && { cTools }) });
    expect(r.error).toContain('explode');
    const said = readCompiled(root)!.files;
    // `all` calls `every`, and only hands `bake` over.
    expect(said['bake.cc']).toMatchObject({ calls: [{ from: 'bake.cc#bake', to: 'oven.cc#Oven.heat(char)' }, { from: 'bake.cc#all', to: 'bake.cc#every' }], maybe: [{ from: 'bake.cc#all', to: 'bake.cc#bake' }], not: [{ to: 'oven.cc#Oven.heat', goes: ['oven.cc#Oven.heat(char)'] }] });
    expect(said['fill.cc']!.calls).toContainEqual({ from: 'fill.cc#fill', to: 'oven.h#Tray.Tray' });
    // The index leaves out what a system header declares, even one of the repo's own. `libclang` reads it.
    const parses = cTools ? true : process.platform !== 'darwin';
    if (parses) expect(said['fill.cc']!.calls).toContainEqual({ from: 'fill.cc#fill', to: 'sys/hot.h#hot' });
    expect(Object.entries(said).filter(([, f]) => f.partial).map(([f]) => f).sort()).toEqual(['burn.cc', 'oven.h', ...(parses ? ['sys/hot.h'] : [])]);
  }, 60_000);
});

// Asked the way illuminate asks: on a Mac without developer tools, running `swift` would open a window offering them.
const canBuild = (await realCompiler.builds(put(temp(), { 'Package.swift': '' }))).length > 0;
// The Metal compiler is a download of its own, so a Mac that can build the rest may not have it.
const canRead = canBuild && (await realCompiler.builds(put(temp(), { 'a.metal': '' }))).some((b) => b.metal);
describe.skipIf(!canBuild)('a real build', () => {
  const NAME = 'Sources/Shop/Shop.swift';
  const shop = (dir: string) => put(dir, {
    'Package.swift': '// swift-tools-version:5.5\nimport PackageDescription\nlet package = Package(name: "Shop", targets: [.target(name: "Shop")])\n',
    [NAME]: 'struct Till { func ring() {} }\nstruct Bell { func ring() {} }\nfunc find<T>(_ things: [T]) -> T { things[0] }\nfunc open() {\n    let things = [Till()]\n    find(things).ring()\n}\n',
    'Sources/Shop/Other.swift': 'func shut() { open() }\n',
  });

  it('settles what the code alone can\'t, leaves the repo as it was, and after a failure keeps only what is still so', async () => {
    const root = shop(temp());
    const before = readdirSync(root, { recursive: true }).sort();
    const steps: string[] = [];
    expect(await realCompiler.builds(root)).toEqual([BUILD]);
    expect(await realCompiler.compile(root, BUILD, { onProgress: (t) => steps.push(t) })).toEqual({ covered: 2, total: 2, error: null });
    expect(steps[0]).toBe('Starting the build');
    const said = readCompiled(root)!.files[NAME]!;
    expect(said.calls).toContainEqual({ from: `${NAME}#open`, to: `${NAME}#Till.ring` });
    expect(said.calls).not.toContainEqual({ from: `${NAME}#open`, to: `${NAME}#Bell.ring` });
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);

    // The compiler still indexes a file it finds an error in, without the calls it couldn't work out: here `open` rings a
    // till that `missing` gives it, and the index has only the bell. That isn't the compiler saying it never rings one.
    writeFileSync(join(root, NAME), 'struct Till { func ring() {} }\nstruct Bell { func ring() {} }\nfunc open() {\n    Bell().ring()\n    let till = missing([Till()])\n    till.ring()\n}\n');
    const failed = await realCompiler.compile(root, BUILD);
    expect(failed.error).toContain('error: ');
    const line = (n: number, text: string) => [{ file: NAME, line: n, text }];
    const parsed = parseMap({
      version: 1, question: 'q', areas: [{ id: 'a', label: 'Shop' }], absences: [], tour: [],
      nodes: [{ id: 'open', area: 'a', name: 'Opens', symbol: `${NAME}#open`, evidence: line(3, 'func open()') }, { id: 'till', area: 'a', name: 'Rings', symbol: `${NAME}#Till.ring`, evidence: line(1, 'func ring()') }],
      edges: [{ id: 'e', from: 'open', to: 'till', kind: 'calls', label: 'rings', evidence: line(6, 'till.ring()') }],
    });
    if (!parsed.ok) throw new Error(parsed.problems.join('\n'));
    expect(check(parsed.map, root).edges.e).toMatchObject({ status: 'confirmed', proof: 'name', askCompiler: true });
    // What is missing turns up in another file, so this one is still what the failed build saw.
    put(root, { 'Sources/Shop/Missing.swift': 'func missing<T>(_ things: [T]) -> T { things[0] }\n' });
    expect(check(parsed.map, root).edges.e).toMatchObject({ status: 'confirmed', proof: 'name', askCompiler: true });
    expect((await realCompiler.compile(root, BUILD)).error).toBeNull();
    expect(check(parsed.map, root).edges.e).toMatchObject({ status: 'confirmed', proof: 'compiler' });
  }, 180_000);

  // Swift and Objective-C share objects only on Apple's systems.
  it.skipIf(process.platform !== 'darwin')('follows a call from Swift into Objective-C, and one back', async () => {
    const root = put(temp(), {
      'Package.swift': '// swift-tools-version:5.5\nimport PackageDescription\nlet package = Package(name: "Shop", targets: [.target(name: "Till"), .target(name: "Shop", dependencies: ["Till"])])\n',
      'Sources/Till/include/Till.h': '#import <Foundation/Foundation.h>\n@protocol Clerk\n- (void)tillDidRing:(int)pence;\n@end\n@interface Till : NSObject\n- (void)ring:(int)pence for:(id<Clerk>)clerk;\n@end\nint till_count(void);\n',
      'Sources/Till/Till.m': '#import "Till.h"\n@implementation Till\n- (void)ring:(int)pence for:(id<Clerk>)clerk { [clerk tillDidRing:pence]; }\n@end\nint till_count(void) { return 1; }\n',
      'Sources/Shop/Shop.swift': 'import Till\nclass Shop: NSObject, Clerk {\n    func tillDidRing(_ pence: Int32) {}\n    func sell() { Till().ring(3, for: self); _ = till_count() }\n}\n',
    });
    expect((await realCompiler.compile(root, BUILD)).error).toBeNull();
    const said = readCompiled(root)!.files;
    const from = 'Sources/Shop/Shop.swift#Shop.sell';
    expect(said['Sources/Shop/Shop.swift']!.calls).toEqual(expect.arrayContaining([{ from, to: 'Sources/Till/Till.m#Till.ring:for:' }, { from, to: 'Sources/Till/Till.m#till_count' }]));
    expect(said['Sources/Till/Till.m']!.maybe).toContainEqual({ from: 'Sources/Till/Till.m#Till.ring:for:', to: 'Sources/Shop/Shop.swift#Shop.tillDidRing' });
  }, 180_000);

  it.skipIf(!canRead)('settles calls between shaders, in files and in strings, and leaves what the app\'s build said alone', async () => {
    const heat = '#include <metal_stdlib>\nusing namespace metal;\nfloat heat(float x) { return x; }\nfloat heat(int x) { return 1; }\nkernel void bake(device float *o [[buffer(0)]], uint i [[thread_position_in_grid]]) { o[i] = heat(int(i)); }\n';
    const root = put(temp(), {
      'gpu/oven.metal': heat,
      'gpu/burnt.metal': '#include <metal_stdlib>\nusing namespace metal;\nkernel void burn(device float *o [[buffer(0)]]) { o[0] = nothing(1); }\n',
      'App.swift': `let first = """\n${heat}"""\nlet second = """\n${heat}"""\n`,
    });
    const before = readdirSync(root, { recursive: true }).sort();
    const app = { 'App.swift': { hash: 'the app\'s own build', calls: [], maybe: [], not: [] } };
    saveCompiled(root, app);
    expect(await realCompiler.builds(root)).toEqual([SHADERS]);
    const r = await realCompiler.compile(root, SHADERS);
    expect(r).toMatchObject({ covered: 2, total: 3 });
    expect(r.error).toContain('gpu/burnt.metal:3: error');
    expect(r.error).not.toContain(root);
    const { files, shaders } = readCompiled(root)!;
    expect(files).toEqual(app);
    expect(shaders!['gpu/oven.metal']).toMatchObject({ calls: [{ from: 'gpu/oven.metal#bake', to: 'gpu/oven.metal#heat(int)' }] });
    expect(shaders!['gpu/oven.metal']!.partial).toBeUndefined();
    expect(shaders!['gpu/burnt.metal']!.partial).toBe(true);
    // Each string's call stays in that string, though both have functions of the same names.
    const calls = shaders!['App.swift']!.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]!.from).toBe('App.swift#bake');
    expect(calls[1]!.from).toBe('App.swift#bake~2');
    expect(calls[0]!.to).not.toBe(calls[1]!.to);
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);

    // A part of a shader, put together with the rest as the app runs, can't compile by itself, and isn't said to be broken.
    put(root, { 'gpu/burnt.metal': '#include <metal_stdlib>\n', 'Part.swift': 'let part = """\nkernel void cool(device Tray *o [[buffer(0)]]) { chill(o); }\n"""\n' });
    expect((await realCompiler.compile(root, SHADERS)).error).toBeNull();
    expect(readCompiled(root)!.shaders!['Part.swift']!.partial).toBe(true);
  }, 60_000);

  it.skipIf(!canRead)('says of a shader only what holds for the one the app runs', async () => {
    const two = 'float heat(float x) { return x; }\nfloat heat(int x) { return 1; }\n';
    const top = '#include <metal_stdlib>\nusing namespace metal;\n';
    const bake = (arg: string) => `kernel void bake(device float *o [[buffer(0)]]) { o[0] = heat(${arg}); }\n`;
    const root = put(temp(), {
      // Each has a header of its own by the same name.
      'a/oven.metal': `${top}#include "Shared.h"\n${bake('1')}`, 'a/inc/Shared.h': 'inline float heat(float x) { return x; }\n',
      'b/oven.metal': `${top}#include "Shared.h"\n${bake('1')}`, 'b/inc/Shared.h': 'inline float heat(int x) { return 1; }\n',
      // What is filled in could be of either type.
      'Filled.swift': `import Metal\nlet source = """\n${top}${two}${bake('\\(heat)')}"""\n`,
      // Without what the project defines, only one of the two is seen.
      'half.metal': `${top}#ifdef HALF\ntypedef half real;\n#else\ntypedef float real;\n#endif\nfloat warm(half x) { return x; }\nfloat warm(float x) { return x; }\nkernel void bake(device float *o [[buffer(0)]]) { o[0] = warm(real(1)); }\n`,
      // Metal of its own, and more in a string.
      'Ink.h': `${top}#ifdef __METAL_VERSION__\n${two}inline float dry() { return heat(1); }\n#else\nstatic const char *ink = R"(\n${top}${two}${bake('1')})";\n#endif\n`,
      'ink.metal': '#include "Ink.h"\nkernel void wet(device float *o [[buffer(0)]]) { o[0] = dry(); }\n',
    });
    const [one, other] = await Promise.all([realCompiler.compile(root, SHADERS), realCompiler.compile(root, SHADERS)]);
    expect(one).toEqual(other);
    expect(one.error).toBeNull();
    const { shaders } = readCompiled(root)!;
    // `heat` is in four files here, and each shader's is the one it includes.
    expect(shaders!['a/oven.metal']).toMatchObject({ calls: [{ from: 'a/oven.metal#bake', to: 'a/inc/Shared.h#heat' }], maybe: [] });
    expect(shaders!['b/oven.metal']).toMatchObject({ calls: [{ from: 'b/oven.metal#bake', to: 'b/inc/Shared.h#heat' }], maybe: [] });
    expect(shaders!['Filled.swift']).toMatchObject({ calls: [], maybe: [] });
    expect(Object.values(shaders!).flatMap((f) => f.not)).toEqual([]);
    expect(shaders!['Ink.h']!.calls.map((c) => c.from).sort()).toEqual(['Ink.h#bake', 'Ink.h#dry']);
    expect(readdirSync(compilerDir(root)).filter((f) => f.startsWith('metal-'))).toEqual([]);
  }, 60_000);

  it.skipIf(!canRead)('tells where an error is in the code, and nothing of files that aren\'t the repo\'s', async () => {
    const out = put(temp(), { 'plain.h': 'token;\n' });
    const root = put(temp(), {
      'Oven.m': '// metal\nNSString *k = @"#include <metal_stdlib>\\n"\n"using namespace metal;\\n\\n"\n"kernel void bake(device float *o [[buffer(0)]]) {\\n"\n"\\to[0] = nothing(1);\\n}\\n";\n',
      'away.metal': `#define AWAY "../${basename(out)}/plain.h"\n#include AWAY\n`, 'out.metal': `#include "../${basename(out)}/plain.h"\n`,
    });
    const told: string[] = [];
    const { error } = await realCompiler.compile(root, SHADERS, { onProgress: (text) => told.push(text) });
    expect(told.join('\n')).not.toContain('token');
    expect(error).toContain('Oven.m:5: error: use of undeclared identifier \'nothing\'');
    expect(error).toContain('Not read, since they include a secret file or one outside the project: out.metal');
    expect(error).not.toContain('token');
  }, 60_000);

  it('can be stopped', async () => {
    const stop = new AbortController();
    const done = realCompiler.compile(shop(temp()), BUILD, { signal: stop.signal, onProgress: () => setTimeout(() => stop.abort(), 100) });
    await expect(done).rejects.toThrow('The build was stopped.');
  }, 60_000);
});
