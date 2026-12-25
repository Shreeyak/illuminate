// Asking the Swift compiler: only the person's click starts a build, one at a time, and stopping illuminate stops it.
// Those use a scripted compiler. The last test builds a tiny package for real, where there is a Swift toolchain.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { check, parseMap, readCompiled } from '@illuminate/core';
import { buildStep, errorOf, keepResolved, swiftBuilds, swiftCompiler, type Compiler, type CompileResult } from '../src/compiler';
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
    expect(await state()).toEqual({ building: null, last: null, builds: [BUILD] });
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

  it('isn\'t offered on a map without Swift, or where nothing can be built', async () => {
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
    expect(swiftBuilds(dir).map((b) => b.command)).toEqual(process.platform === 'darwin'
      ? ['xcodebuild build -project Shop.xcodeproj -scheme Shop', 'xcodebuild build -project Shop.xcodeproj -scheme Widget', ...packages]
      : process.platform === 'win32' ? [] : packages);
    expect(swiftBuilds(temp())).toEqual([]);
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

// Asked the way illuminate asks: on a Mac without developer tools, running `swift` would open a window offering them.
const canBuild = (await swiftCompiler.builds(put(temp(), { 'Package.swift': '' }))).length > 0;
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
    expect(await swiftCompiler.builds(root)).toEqual([BUILD]);
    expect(await swiftCompiler.compile(root, BUILD, { onProgress: (t) => steps.push(t) })).toEqual({ covered: 2, total: 2, error: null });
    expect(steps[0]).toBe('Starting the build');
    const said = readCompiled(root)!.files[NAME]!;
    expect(said.calls).toContainEqual({ from: `${NAME}#open`, to: `${NAME}#Till.ring` });
    expect(said.calls).not.toContainEqual({ from: `${NAME}#open`, to: `${NAME}#Bell.ring` });
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);

    // The compiler still indexes a file it finds an error in, without the calls it couldn't work out: here `open` rings a
    // till that `missing` gives it, and the index has only the bell. That isn't the compiler saying it never rings one.
    writeFileSync(join(root, NAME), 'struct Till { func ring() {} }\nstruct Bell { func ring() {} }\nfunc open() {\n    Bell().ring()\n    let till = missing([Till()])\n    till.ring()\n}\n');
    const failed = await swiftCompiler.compile(root, BUILD);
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
    expect((await swiftCompiler.compile(root, BUILD)).error).toBeNull();
    expect(check(parsed.map, root).edges.e).toMatchObject({ status: 'confirmed', proof: 'compiler' });
  }, 180_000);

  it('can be stopped', async () => {
    const stop = new AbortController();
    const done = swiftCompiler.compile(shop(temp()), BUILD, { signal: stop.signal, onProgress: () => setTimeout(() => stop.abort(), 100) });
    await expect(done).rejects.toThrow('The build was stopped.');
  }, 60_000);
});
