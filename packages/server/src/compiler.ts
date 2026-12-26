// Asking the compiler (Swift's, or clang for C, C++ and Objective-C, with or without Swift) about calls the code alone
// can't settle. Only ever when the person says so, on the page or with `illume compile`: a build runs the project's own
// code (package manifests, macros, plugins, build scripts), and can take minutes. It builds with the project's own tools
// into illuminate's cache folder, never the repo, reads the index the compiler leaves there (`compiler-index-reader.ts`),
// and saves what it says about each file for the checker, which uses it for as long as the file stays as it was compiled
// (`compiled.ts` in core). The Metal compiler is asked about shaders in the same way, apart from any build
// (`metal-shaders.ts`): it reads them, takes seconds, and runs nothing of the project.
import { execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { compilerDir, isSecretPath, readCompiled, saveCompiled, withEarlier } from '@illuminate/core';
import { compiledCalls, hashText, initTreeSitter, isCompiled, isMetal, listRepoFiles, parseCompilerIndex, scanRepoFacts, type CompiledCalls } from '@illuminate/facts';
import { clangPlaces, clangWithLibclang } from './clang-tools';
import { compileCommands, type CompileCommand } from './compile-commands';
import { INDEX_READER } from './compiler-index-reader';
import { LIBCLANG_READER, joinedIndex } from './libclang-reader';
import { callsInStrings, hasShaders, includesIn, joined, shaderErrors, shadersIn } from './metal-shaders';

const exec = promisify(execFile);

/**
 * Something in the repo that can be built: a Swift package, an Xcode project or workspace with its schemes, a CMake
 * project, or a `compile_commands.json`, which many build tools write to say how each C, C++ or Objective-C file is compiled.
 */
export type Project = {
  /** Path in the repo: the package's folder ('' for the repo itself), the `.xcodeproj`, the `CMakeLists.txt`… */
  path: string;
  kind: 'package' | 'project' | 'workspace' | 'cmake' | 'commands';
  schemes: string[];
};
/** One build the person can say yes to: what is built, and the command, as someone would type it. */
export type Build = { path: string; scheme?: string; label: string; command: string; /** Compiles no Swift: only C, C++ and Objective-C. */ cOnly?: true; /** Has the Metal compiler read the shaders, and nothing else. */ metal?: true };
/** Not a project: every shader in the repo, however it is built. The path is no folder's name, so it is no project's either. */
export const SHADERS: Build = { path: '*.metal', label: 'The Metal shaders', command: 'metal -fsyntax-only (each shader, also those in strings)', metal: true };
export type CompileResult = {
  /**
   * How many of the repo's Swift, C, C++ and Objective-C files the compiler has now said something about, as they are now;
   * for the Metal compiler, of the files with a shader.
   */
  covered: number;
  total: number;
  /** Why the build stopped, when it did. What was compiled before that still counts. */
  error: string | null;
};

const NO_TOOLCHAIN = 'No Swift toolchain was found. Install Xcode (or swift.org\'s toolchain on Linux), then try again.';
const NO_CLANG = process.platform === 'darwin'
  ? 'No clang was found. Install Xcode or Apple\'s Command Line Tools, then try again.'
  : 'No clang with libclang was found. Install both (on Ubuntu: "sudo apt install clang libclang-dev"), then try again.';
const SKIP =/^(?:\..*|node_modules|Pods|Carthage|DerivedData|build|checkouts)$/;
const DEPTH = 3;
const readText = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const entries = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const unique = (list: string[]) => [...new Set(list)];

/**
 * What could be built here, the likeliest first: the nearest to the top of the repo, and there an app's workspace or
 * project, then a package, then the rest. Only looks at files: listing schemes with Xcode would already fetch the project's packages.
 */
export function projectsIn(root: string): Project[] {
  if (process.platform === 'win32') return [];
  const found: (Project & { app: boolean; depth: number })[] = [];
  const shared = (dir: string) => entries(path.join(dir, 'xcshareddata/xcschemes')).flatMap((e) => (e.name.endsWith('.xcscheme') ? [e.name.slice(0, -'.xcscheme'.length)] : []));
  const project = (dir: string) => {
    const text = readText(path.join(dir, 'project.pbxproj'));
    // Without shared schemes, Xcode makes one for each target.
    const targets = [...text.matchAll(/isa = PBXNativeTarget;[\s\S]*?\n\t\t\tname = "?([^";\n]+)"?;[\s\S]*?productType = "([^"]+)"/g)];
    const named = targets.filter((t) => !t[2]!.includes('test')).map((t) => t[1]!);
    const own = path.basename(dir, '.xcodeproj');
    const schemes = shared(dir).length ? shared(dir) : named;
    return { app: targets.some((t) => t[2] === 'com.apple.product-type.application'), schemes: unique([...schemes.filter((s) => s === own), ...schemes.sort()]) };
  };
  for (const at of ['compile_commands.json', 'build/compile_commands.json']) if (fs.existsSync(path.join(root, at))) found.push({ path: at, kind: 'commands', schemes: [], app: false, depth: 0 });
  const walk = (rel: string, depth: number, inCMake = false) => {
    // Below a CMake project, a `CMakeLists.txt` is usually one of its parts.
    const cmake = !inCMake && /^\s*project\s*\(/im.test(readText(path.join(root, rel, 'CMakeLists.txt')));
    if (cmake) found.push({ path: path.posix.join(rel, 'CMakeLists.txt'), kind: 'cmake', schemes: [], app: false, depth });
    for (const e of entries(path.join(root, rel))) {
      const at = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile() && e.name === 'Package.swift') found.push({ path: rel, kind: 'package', schemes: [], app: false, depth });
      if (!e.isDirectory() || SKIP.test(e.name)) continue;
      const dir = path.join(root, at);
      if (e.name.endsWith('.xcodeproj')) {
        const p = project(dir);
        if (p.schemes.length) found.push({ path: at, kind: 'project', schemes: p.schemes, app: p.app, depth });
      } else if (e.name.endsWith('.xcworkspace')) {
        const inside = [...readText(path.join(dir, 'contents.xcworkspacedata')).matchAll(/location = "(?:group|container):([^"]+\.xcodeproj)"/g)]
          .filter((m) => !/(?:^|\/)Pods\//.test(m[1]!)).map((m) => project(path.join(root, rel, m[1]!)));
        const schemes = unique([...shared(dir), ...inside.flatMap((p) => p.schemes)]);
        if (schemes.length) found.push({ path: at, kind: 'workspace', schemes, app: inside.some((p) => p.app), depth });
      } else if (depth < DEPTH) walk(at, depth + 1, inCMake || cmake);
    }
  };
  walk('', 0);
  // A workspace beside an app's project is there to build it with what it needs (CocoaPods).
  const RANK = { package: 2, project: 3, workspace: 3, commands: 4, cmake: 5 };
  const rank = (p: (typeof found)[number]) => (p.app ? (p.kind === 'workspace' ? 0 : 1) : RANK[p.kind]);
  // Xcode is only on a Mac.
  return found
    .filter((p) => process.platform === 'darwin' || !(p.kind === 'project' || p.kind === 'workspace'))
    .sort((a, b) => a.depth - b.depth || rank(a) - rank(b) || a.path.localeCompare(b.path))
    .map(({ path: at, kind, schemes }) => ({ path: at, kind, schemes }));
}

/** Every build the projects here offer, the likeliest first. */
export function buildsIn(root: string): Build[] {
  const quote = (s: string) => (/^[\w./-]+$/.test(s) ? s : `"${s}"`);
  return projectsIn(root).flatMap((p): Build[] => {
    const dir = path.posix.dirname(p.path);
    if (p.kind === 'package') return [{ path: p.path, label: p.path ? `The Swift package in ${p.path}` : 'The Swift package', command: `swift build --build-tests${p.path ? ` --package-path ${quote(p.path)}` : ''}` }];
    // clang only reads the code: nothing is linked, and no machine code is made.
    if (p.kind === 'cmake') return [{ path: p.path, label: dir === '.' ? 'The CMake project' : `The CMake project in ${dir}`, command: `cmake -S ${quote(dir)} && clang -fsyntax-only (each file)`, cOnly: true }];
    if (p.kind === 'commands') return [{ path: p.path, label: `The files in ${p.path}`, command: `clang -fsyntax-only (each file in ${p.path}, with its options)`, cOnly: true }];
    return p.schemes.map((scheme) => ({ path: p.path, scheme, label: `${scheme} (${p.path})`, command: `xcodebuild build -${p.kind} ${quote(p.path)} -scheme ${quote(scheme)}` }));
  });
}

/**
 * A clang, and the library that says what it saw: a Swift toolchain's `libIndexStore`, which reads the index its clang
 * writes, or (`parses`) `libclang`, which reads the code itself.
 */
export type Toolchain = { clang: string; library: string; parses?: true };
/**
 * The `usr` folder of the toolchain behind `swiftc` on Linux. swiftly puts only a launcher on the PATH, so the compiler
 * says where it is. It is asked from the home folder, where swiftly picks the person's own default version.
 */
export async function linuxUsr(swiftc: string): Promise<string> {
  try {
    const { stdout } = await exec(swiftc, ['-print-target-info'], { cwd: os.homedir() });
    return path.resolve(JSON.parse(stdout).paths.runtimeResourcePath, '../..'); // <usr>/lib/swift
  } catch {
    return path.dirname(path.dirname(fs.realpathSync(swiftc)));
  }
}
/**
 * Where `swift build` left its index in the folder it built into: its build systems differ (SwiftPM's own, and Swift
 * Build from 6.4), so of the places they use, the one written last.
 */
export function swiftStore(out: string): string {
  const products = path.join(out, 'out/Products');
  const places = ['debug', 'out', ...(fs.existsSync(products) ? fs.readdirSync(products).map((p) => `out/Products/${p}`) : [])]
    .map((p) => path.join(out, p, p === 'out' ? '' : 'index/store'));
  const written = (store: string) => fs.statSync(path.join(store, 'v5/units'), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return places.reduce((newest, store) => (written(store) > written(newest) ? store : newest));
}
/** The Swift toolchain's clang and index library, or null when there is no toolchain. Never starts installing one. */
async function toolchain(): Promise<Toolchain | null> {
  try {
    let usr: string;
    if (process.platform === 'darwin') {
      await exec('xcode-select', ['-p']); // without developer tools, xcrun would open a window offering to install them
      usr = path.dirname(path.dirname((await exec('xcrun', ['--find', 'swiftc'])).stdout.trim()));
    } else usr = await linuxUsr((await exec('which', ['swiftc'])).stdout.trim());
    const library = path.join(usr, 'lib', process.platform === 'darwin' ? 'libIndexStore.dylib' : 'libIndexStore.so');
    const clang = path.join(usr, 'bin/clang');
    return fs.existsSync(library) && fs.existsSync(clang) ? { clang, library } : null;
  } catch {
    return null;
  }
}
let known: Toolchain | null = null;
const findToolchain = async () => (known ??= await toolchain());
/** Any clang that has its `libclang`: nothing of Swift is needed. */
export function libclangTools(places = clangPlaces()): Toolchain | null {
  const found = clangWithLibclang(places);
  return found && { ...found, parses: true };
}
/**
 * What reads C, C++ and Objective-C that no build of Swift's takes along. On Linux always `libclang`, so that whether
 * Swift is installed changes nothing. On a Mac the developer tools' own, and `libclang` where there are none.
 */
const findCTools = async () => (process.platform === 'darwin' ? await findToolchain() : null) ?? libclangTools();
/** CMake, from the PATH or as its Mac app has it. */
async function findCMake(): Promise<string | null> {
  const app = '/Applications/CMake.app/Contents/bin/cmake';
  return exec('which', ['cmake']).then((r) => r.stdout.trim(), () => (fs.existsSync(app) ? app : null));
}
/** The Metal compiler, which Xcode downloads by itself: without it there is one that only says so. */
async function findMetal(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  try {
    await exec('xcode-select', ['-p']);
    const metal = (await exec('xcrun', ['--find', 'metal'])).stdout.trim();
    await exec(metal, ['--version']);
    return metal;
  } catch {
    return null;
  }
}
/** What the server asks of a compiler; tests give it a scripted one. `builds` is empty where nothing can be built. */
export type Compiler = { builds(root: string): Promise<Build[]>; compile: typeof compileProject };
export const realCompiler: Compiler = {
  builds: async (root) => {
    const all = buildsIn(root);
    const swift = all.some((b) => !b.cOnly) || process.platform === 'darwin' ? await findToolchain() : null;
    const c = all.some((b) => b.cOnly) ? await findCTools() : null;
    const builds = all.filter((b) => (b.cOnly ? c : swift));
    const isCMake = (b: Build) => path.basename(b.path) === 'CMakeLists.txt';
    const shaders = swift && (await findMetal()) && (await hasShaders(root)) ? [SHADERS] : [];
    return [...(builds.some(isCMake) && !(await findCMake()) ? builds.filter((b) => !isCMake(b)) : builds), ...shaders];
  },
  compile: (root, what, o) => compileProject(root, what, o),
};

type Run = { code: number | null; lines: string[] };
/** Runs one command, its output only ever read here (the channel's own stdout is its connection to the agent). */
function run(command: string, args: string[], o: { cwd: string; signal?: AbortSignal; onLine?: (line: string) => void; input?: string; env?: Record<string, string> }): Promise<Run> {
  return new Promise((resolve, reject) => {
    o.signal?.throwIfAborted();
    // A group of its own, so that stopping it stops the compilers it started too.
    const child = spawn(command, args, { cwd: o.cwd, detached: true, stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: { ...process.env, NSUnbufferedIO: 'YES', ...o.env } });
    const lines: string[] = [];
    const kill = (signal: NodeJS.Signals) => { try { process.kill(-child.pid!, signal); } catch { /* gone already */ } };
    const stop = () => {
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 3000).unref();
    };
    // Ending illuminate ends a build it started.
    const onExit = () => kill('SIGTERM');
    process.once('exit', onExit);
    o.signal?.addEventListener('abort', stop, { once: true });
    for (const stream of [child.stdout!, child.stderr!]) {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        const parts = (rest + chunk).split('\n');
        rest = parts.pop()!;
        for (const line of parts) { lines.push(line); o.onLine?.(line); }
      });
      stream.on('end', () => { if (rest) lines.push(rest); });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      process.off('exit', onExit);
      o.signal?.removeEventListener('abort', stop);
      if (o.signal?.aborted) reject(new Error('The build was stopped.'));
      else resolve({ code, lines });
    });
    if (o.input !== undefined) child.stdin!.end(o.input);
  });
}

/** What went wrong, in the build's own words: its first few errors, else its last lines. */
export function errorOf(lines: readonly string[]): string {
  // One that ends in a colon goes on in the next line.
  const errors = unique(lines.flatMap((l, i) => (/\berror: |^CMake Error\b/.test(l) ? [`${l.trim()}${l.trim().endsWith(':') ? ` ${lines.slice(i + 1).find((x) => x.trim())?.trim() ?? ''}` : ''}`] : [])));
  return (errors.length ? errors.slice(0, 4) : lines.filter((l) => l.trim()).slice(-6)).join('\n').slice(0, 1500);
}

/** A line of build output as a person would say it, or null when it says nothing new. */
export function buildStep(line: string): string | null {
  const swift = /^\[(\d+)\/(\d+)\] (?:Compiling|Emitting module) (\S+)/.exec(line);
  if (swift) return `Compiling ${swift[3]} (${swift[1]} of ${swift[2]})`;
  const xcode = /^[A-Z]\w+ .*\(in target '([^']+)' from project /.exec(line);
  if (xcode) return `Building ${xcode[1]}`;
  if (line.startsWith('-- ')) return 'Setting up the CMake project';
  return /^(?:Fetching|Updating|Cloning|Resolve Package Graph|Creating working copy)/.test(line) ? 'Getting the packages it depends on' : null;
}

/**
 * Building writes the package versions it chose to a `Package.resolved` inside the repo when there is none, or it is out
 * of date; that is the person's to do. Returns a function that puts the file back as it was, and takes away the folders
 * made for it.
 */
export function keepResolved(file: string): () => void {
  const was = fs.existsSync(file) ? fs.readFileSync(file) : null;
  let made: string | null = null;
  for (let dir = path.dirname(file); !fs.existsSync(dir); dir = path.dirname(dir)) made = dir;
  const removeEmpty = (dir: string) => {
    for (const e of entries(dir)) if (e.isDirectory()) removeEmpty(path.join(dir, e.name));
    if (!entries(dir).length) fs.rmSync(dir, { recursive: true, force: true });
  };
  return () => {
    if (was === null) fs.rmSync(file, { force: true });
    else if (!fs.existsSync(file) || !fs.readFileSync(file).equals(was)) fs.writeFileSync(file, was);
    if (made && fs.existsSync(made)) removeEmpty(made);
  };
}

/** Where to build an app for, likeliest first. A simulator, not a device: a device build needs signing. */
const PLATFORMS: [string, string][] = [
  ['iphonesimulator', 'iOS Simulator'], ['macosx', 'macOS'], ['watchsimulator', 'watchOS Simulator'], ['appletvsimulator', 'tvOS Simulator'], ['xrsimulator', 'visionOS Simulator'],
];

/** How many files clang reads at a time, at most. */
const AT_ONCE = 8;
type Watch = { signal?: AbortSignal; onLine?: (line: string) => void };
/**
 * Where a build left its index, or the index itself when the code was parsed here, how it ended, and, when it is known
 * file by file, which it got through without an error.
 */
type Built = { store: string; text?: string; done: Run; clean?: ReadonlySet<string> };

/** Null off a Mac, and on one without developer tools, where asking `xcrun` would open a window offering them. */
async function sdkRoot(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  try {
    await exec('xcode-select', ['-p']);
    return (await exec('xcrun', ['--show-sdk-path'])).stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Has clang read each file as the project compiles it, for the index alone: far quicker than building. `otherwise`: options
 * to add for a file it finds errors in, to try once more. With `parser`, `libclang` reads each file and no index is written.
 */
async function readEach(root: string, commands: readonly CompileCommand[], clang: string, out: string, o: Watch, otherwise?: readonly string[], parser?: { reader: string; library: string }): Promise<Built> {
  const store = path.join(out, 'index');
  // Named by their place in the list, so what an earlier list left would look like this one's.
  fs.rmSync(store, { recursive: true, force: true });
  if (parser) fs.mkdirSync(store, { recursive: true });
  const sdk = await sdkRoot();
  // libclang would look for clang's own headers beside itself.
  const resources = parser ? ['-resource-dir', (await exec(clang, ['-print-resource-dir'])).stdout.trim()] : [];
  const failed = new Set<string>();
  const lines: string[] = [];
  const parsed: { text: string; at: number }[] = [];
  let next = 0;
  const work = async () => {
    for (let i = next++; i < commands.length; i = next++) {
      const { file, directory, args } = commands[i]!;
      o.onLine?.(`[${i + 1}/${commands.length}] Compiling ${path.basename(file)}`);
      const facts = path.join(store, `${i}.tsv`);
      const at = Date.now();
      const read = (more: readonly string[] = []) => (parser
        ? run(parser.reader, [parser.library, `${root}/`, facts, clang, ...more, ...args, ...resources, '-w', '-fsyntax-only'], { cwd: directory, signal: o.signal, ...(sdk && { env: { SDKROOT: sdk } }) })
        : run(clang, [...more, ...args, '-w', '-fsyntax-only', '-index-store-path', store, '-index-ignore-system-symbols', '-index-unit-output-path', `${i}.o`], { cwd: directory, signal: o.signal, ...(sdk && { env: { SDKROOT: sdk } }) }))
        .catch((err: Error) => { o.signal?.throwIfAborted(); return { code: 1, lines: [`error: ${err.message}`] }; });
      const r = await read();
      // A reader that crashed says nothing.
      if (r.code && !(otherwise && !(await read(otherwise)).code)) { failed.add(file); lines.push(...(r.lines.length ? r.lines : [`error: clang couldn't read ${file}`])); }
      if (parser) parsed[i] = { text: readText(facts), at };
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, os.availableParallelism()) }, work));
  return { store, ...(parser && { text: joinedIndex(parsed.filter(Boolean)) }), done: { code: failed.size ? 1 : 0, lines }, clean: new Set(commands.flatMap((c) => (failed.has(c.file) ? [] : [path.relative(root, c.file)]))) };
}

/** Builds, and returns where the index is and how the build ended. */
async function build(root: string, p: Project, scheme: string | undefined, tools: Toolchain, out: string, o: Watch): Promise<Built> {
  const at = path.join(root, p.path);
  if (p.kind === 'cmake' || p.kind === 'commands') {
    let list = at;
    if (p.kind === 'cmake') {
      const cmake = await findCMake();
      if (!cmake) throw new Error('CMake wasn\'t found. Install it, then try again.');
      const made = path.join(out, 'cmake');
      const done = await run(cmake, [
        '-S', path.dirname(at), '-B', made, '-G', 'Unix Makefiles', '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
        // Both make files of their own as they build, which reading the code alone never does.
        '-DCMAKE_DISABLE_PRECOMPILE_HEADERS=ON', '-DCMAKE_UNITY_BUILD=OFF',
        // With developer tools it finds their clang by itself, with the SDK it needs.
        ...(process.platform === 'darwin' && !tools.parses ? [] : [`-DCMAKE_C_COMPILER=${tools.clang}`, `-DCMAKE_CXX_COMPILER=${path.join(path.dirname(tools.clang), 'clang++')}`]),
      ], { cwd: root, ...o });
      if (done.code) return { store: path.join(out, 'index'), done, clean: new Set() };
      list = path.join(made, 'compile_commands.json');
    }
    const own = new Set(listRepoFiles(root));
    const parser = tools.parses ? { reader: await builtReader(LIBCLANG_READER, tools, root, o.signal), library: tools.library } : undefined;
    return readEach(root, compileCommands(readText(list)).filter((c) => own.has(path.relative(root, c.file))), tools.clang, out, o, undefined, parser);
  }
  if (p.kind === 'package') {
    const restore = keepResolved(path.join(at, 'Package.resolved'));
    try {
      const done = await run('swift', ['build', '--build-tests', '--enable-index-store', '--scratch-path', out], { cwd: at, ...o });
      return { store: swiftStore(out), done };
    } finally {
      restore();
    }
  }
  const restore = keepResolved(path.join(at, p.kind === 'project' ? 'project.xcworkspace' : '', 'xcshareddata/swiftpm/Package.resolved'));
  const store = path.join(out, 'Index.noindex/DataStore');
  const common = [`-${p.kind}`, at, '-scheme', scheme ?? p.schemes[0]!, '-derivedDataPath', out];
  try {
    const settings = await run('xcodebuild', [...common, '-showBuildSettings', '-json'], { cwd: root, ...o });
    const supported = new Set([...settings.lines.join('\n').matchAll(/"SUPPORTED_PLATFORMS" : "([^"]*)"/g)].flatMap((m) => m[1]!.split(' ')));
    if (settings.code || !supported.size) return { store, done: { ...settings, code: settings.code || 1 } };
    const platform = PLATFORMS.find(([name]) => supported.has(name))?.[1] ?? 'macOS';
    const done = await run('xcodebuild', [
      'build', ...common, '-destination', `generic/platform=${platform}`,
      // Nothing is signed, and only this machine's architecture is built: the result is read, never run.
      'CODE_SIGNING_ALLOWED=NO', 'COMPILER_INDEX_STORE_ENABLE=YES', `ARCHS=${process.arch === 'arm64' ? 'arm64' : 'x86_64'}`,
    ], { cwd: root, ...o });
    return { store, done };
  } finally {
    restore();
  }
}

/** One of the small C programs, compiled once per clang. */
async function builtReader(source: string, tools: Toolchain, root: string, signal?: AbortSignal): Promise<string> {
  const cache = path.join(path.dirname(compilerDir(root)), `reader-${hashText(`${source}\n${tools.clang}\n${process.arch}`)}`);
  if (!fs.existsSync(cache)) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    const tmp = `${cache}.${crypto.randomUUID()}`;
    const sdk = await sdkRoot();
    const made = await run(tools.clang, ['-O1', '-x', 'c', '-', '-o', tmp, ...(sdk ? ['-isysroot', sdk] : ['-ldl'])], { cwd: path.dirname(cache), input: source, signal });
    if (made.code) throw new Error(`The program that reads the compiler's findings couldn't be built:\n${errorOf(made.lines)}`);
    fs.renameSync(tmp, cache);
  }
  return cache;
}

/** The index as text. */
async function readIndex(tools: Toolchain, store: string, root: string, signal?: AbortSignal): Promise<string> {
  const read = await run(await builtReader(INDEX_READER, tools, root, signal), [tools.library, store, `${root}/`], { cwd: root, signal });
  if (read.code) throw new Error(`The compiler's index couldn't be read: ${read.lines.slice(-2).join(' ')}`);
  return read.lines.join('\n');
}

/**
 * Builds what the person chose, and saves what the compiler says about each file that was compiled as it is now.
 * A build that fails partway still counts for the calls it shows (`CompiledFile.partial`).
 */
export async function compileProject(rootDir: string, what: Pick<Build, 'path' | 'scheme'>, o: { signal?: AbortSignal; onProgress?: (text: string) => void; /** What reads C, C++ and Objective-C, instead of what would be found. */ cTools?: Toolchain } = {}): Promise<CompileResult> {
  const root = fs.realpathSync(rootDir);
  if (what.path === SHADERS.path) return compileShaders(root, o);
  const project = projectsIn(root).find((p) => p.path === what.path);
  if (!project) throw new Error(`There is nothing to build at "${what.path || '.'}".`);
  if (what.scheme && !project.schemes.includes(what.scheme)) throw new Error(`${project.path} has no scheme "${what.scheme}". It has: ${project.schemes.join(', ')}.`);
  const cOnly = project.kind === 'cmake' || project.kind === 'commands';
  const tools = cOnly ? o.cTools ?? await findCTools() : await findToolchain();
  if (!tools) throw new Error(cOnly ? NO_CLANG : NO_TOOLCHAIN);
  await initTreeSitter();

  const sources = () => listRepoFiles(root).filter((f) => isCompiled(f) && !isMetal(f) && path.basename(f) !== 'Package.swift');
  const before = new Map(sources().map((f) => [f, hashText(readText(path.join(root, f)))]));
  const id = crypto.createHash('sha256').update(`${project.path}\n${what.scheme ?? ''}`).digest('hex').slice(0, 8);
  let said = '';
  const say = (text: string | null) => { if (text && text !== said) o.onProgress?.((said = text)); };
  say('Starting the build');
  const { store, text, done, clean } = await build(root, project, what.scheme, tools, path.join(compilerDir(root), `build-${id}`), { signal: o.signal, onLine: (line) => say(buildStep(line)) });

  say('Reading what the compiler found');
  const index = parseCompilerIndex(text ?? (fs.existsSync(store) ? await readIndex(tools, store, root, o.signal) : ''), root);
  const facts = scanRepoFacts(root).fileFacts;
  // Only a file that is still what was compiled counts: not one edited while it built, nor one an earlier build
  // indexed and this one failed before reaching.
  const current = (f: string, builtAt: number) => { try { return !!facts[f] && before.get(f) === facts[f]!.hash && builtAt >= fs.statSync(path.join(root, f)).mtimeMs; } catch { return false; } };
  const found = compiledCalls({ ...index, files: index.files.filter((f) => current(f.path, f.builtAt)) }, facts, (f) => readText(path.join(root, f)));
  if (done.code) for (const [f, file] of Object.entries(found)) if (!clean?.has(f)) file.partial = true;
  const saved = readCompiled(root);
  const files = withEarlier(found, saved?.files ?? {}, (f) => facts[f]?.hash);
  const all = sources();
  if (Object.keys(files).length) saveCompiled(root, files, saved?.shaders);
  const covered = all.filter((f) => files[f]).length;
  const error = done.code ? errorOf(done.lines) || 'The build failed.' : covered ? null : 'The build finished, but compiled none of this repo\'s Swift, C, C++ or Objective-C files.';
  return { covered, total: all.length, error };
}

/** Has the Metal compiler read every shader, for what it knows of the calls between them. None of the project's own code runs. */
async function compileShaders(root: string, o: { signal?: AbortSignal; onProgress?: (text: string) => void }): Promise<CompileResult> {
  const [tools, metal] = [await findToolchain(), await findMetal()];
  if (!tools) throw new Error(NO_TOOLCHAIN);
  if (!metal) throw new Error('The Metal compiler wasn\'t found. Install it with "xcodebuild -downloadComponent MetalToolchain", then try again.');
  await initTreeSitter();
  o.onProgress?.('Finding the shaders');
  const before = new Map(listRepoFiles(root).filter(isCompiled).map((f) => [f, hashText(readText(path.join(root, f)))]));
  const { files, strings } = shadersIn(root);
  const all = unique([...files, ...strings.map((s) => s.file)]);
  if (!all.length) return { covered: 0, total: 0, error: 'There are no Metal shaders here.' };
  const includes = includesIn(root);
  const [ofFiles, ofStrings] = [new Map(files.map((f) => [f, includes(f)])), strings.map((s) => includes(s.file, s.text))];
  fs.mkdirSync(compilerDir(root), { recursive: true });
  // A folder of its own, as another illuminate can be doing the same. As the index will name it.
  const out = fs.realpathSync(fs.mkdtempSync(path.join(compilerDir(root), 'metal-')));
  try {
    // Each string in a folder of its own: a file can have several.
    const written = path.join(out, 'strings');
    const copyOf = (i: number) => `${i}/${strings[i]!.file}`;
    strings.forEach((s, i) => {
      const to = path.join(written, copyOf(i));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, s.text);
    });
    const read = async (dir: string, list: readonly { file: string; dirs: readonly string[] }[], to: string) => {
      if (!list.length) return { done: { code: 0, lines: [] }, clean: new Set<string>(), index: parseCompilerIndex('', dir) };
      const commands = list.map(({ file, dirs }): CompileCommand => ({ file: path.join(dir, file), directory: dir, args: ['-x', 'metal', path.join(dir, file), ...dirs.flatMap((d) => ['-I', path.join(root, d)])] }));
      // Read for the Mac, and what that can't take for an iPhone: a few features are only on one of them.
      const { store, done, clean } = await readEach(dir, commands, metal, path.join(out, to), { signal: o.signal, onLine: (line) => o.onProgress?.(buildStep(line) ?? line) }, ['-target', 'air64-apple-ios18.0']);
      return { done, clean: clean!, index: parseCompilerIndex(fs.existsSync(store) ? await readIndex(tools, store, dir, o.signal) : '', dir) };
    };
    const inFiles = await read(root, files.flatMap((file) => (ofFiles.get(file)!.outside ? [] : [{ file, dirs: ofFiles.get(file)!.dirs }])), 'files');
    const inStrings = await read(written, strings.flatMap((_, i) => (ofStrings[i]!.outside ? [] : [{ file: copyOf(i), dirs: ofStrings[i]!.dirs }])), 'in-strings');

    o.onProgress?.('Reading what the compiler found');
    const facts = Object.fromEntries(Object.entries(scanRepoFacts(root).fileFacts).filter(([f, own]) => before.get(f) === own.hash));
    // Each with what it includes and no more: to the compiler, functions of one name in two shaders are the same one.
    const found: CompiledCalls = {};
    for (const { files: own } of ofFiles.values()) {
      const seen = Object.fromEntries([...own].flatMap((f) => (facts[f] ? [[f, facts[f]]] : [])));
      const said = compiledCalls({ ...inFiles.index, files: inFiles.index.files.filter((f) => seen[f.path]) }, seen, (f) => readText(path.join(root, f)));
      for (const [f, file] of Object.entries(said)) found[f] = found[f] ? joined(found[f], file) : file;
    }
    if (inFiles.done.code) for (const [f, file] of Object.entries(found)) if (!inFiles.clean.has(f)) file.partial = true;
    // Where another header could be the one meant, what the compiler found may not be what the project's build does.
    for (const f of new Set([...ofFiles.values()].flatMap((i) => (i.sure ? [] : [...i.files])))) if (found[f]) Object.assign(found[f], { calls: [], maybe: [] });
    for (const file of Object.values(found)) file.not = [];
    for (const [f, file] of Object.entries(callsInStrings(strings.map((shader, i) => {
      return { shader, index: inStrings.index.files.find((f) => f.path === copyOf(i)) ?? null, clean: inStrings.clean.has(copyOf(i)), sure: !shader.filled && ofStrings[i]!.sure };
    }), facts))) {
      found[f] = found[f] ? joined(found[f], file) : file; // a header can have both
    }
    const saved = readCompiled(root);
    const shaders = withEarlier(found, saved?.shaders ?? {}, (f) => facts[f]?.hash);
    if (Object.keys(shaders).length) saveCompiled(root, saved?.files ?? {}, shaders);

    // Told of the file in the repo, not the copy that was read, and only of the repo's own. A string that includes nothing
    // is a part the app puts together with others, and one that is filled in as it runs isn't whole here either.
    const known = new Set(listRepoFiles(root).filter((f) => !isSecretPath(f)));
    const inRepo = (file: string) => { const f = path.relative(root, path.resolve(root, file)); return known.has(f) ? f : null; };
    const errors = unique([
      ...shaderErrors(inFiles.done.lines, (file, line) => { const f = inRepo(file); return f ? { file: f, line } : null; }),
      ...shaderErrors(inStrings.done.lines, (file, line, column) => {
        const [, i] = file.startsWith(`${written}/`) ? /^(\d+)\//.exec(file.slice(written.length + 1)) ?? [] : [];
        if (!i) { const f = inRepo(file); return f ? { file: f, line } : null; }
        const s = strings[Number(i)]!;
        if (s.filled || !s.text.includes('<metal_')) return null;
        // An escape for a new line makes one here and none in the code.
        const place = s.text.split('\n').slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0) + column - 1;
        return { file: s.file, line: readText(path.join(root, s.file)).slice(0, place).split('\n').length };
      }),
    ]);
    const outside = unique([...files.filter((f) => ofFiles.get(f)!.outside), ...strings.flatMap((s, i) => (ofStrings[i]!.outside ? [s.file] : []))]);
    const error = [
      ...(errors.length ? [`Some shaders couldn't be read by themselves, which can be for want of what the project's build sets:\n${errors.slice(0, 4).join('\n')}`] : []),
      ...(outside.length ? [`Not read, since they include a secret file or one outside the project: ${outside.join(', ')}`] : []),
    ].join('\n').slice(0, 1500);
    return { covered: all.filter((f) => shaders[f] && !shaders[f].partial).length, total: all.length, error: error || null };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}
