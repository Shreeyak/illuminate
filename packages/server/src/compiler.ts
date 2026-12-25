// Asking the Swift compiler about calls the code alone can't settle. Only ever when the person says so, on the page or
// with `illume compile`: a build runs the project's own code (package manifests, macros, plugins, build scripts), and can
// take minutes. It builds with the project's own tools into illuminate's cache folder, never the repo, reads the index
// the compiler leaves there (`swift-index-reader.ts`), and saves what it says about each file for the checker, which
// uses it for as long as the file stays as it was compiled (`compiled.ts` in core).
import { execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { compilerDir, readCompiled, saveCompiled, withEarlier } from '@illuminate/core';
import { compiledCalls, hashText, initTreeSitter, listRepoFiles, parseSwiftIndex, scanRepoFacts } from '@illuminate/facts';
import { INDEX_READER } from './swift-index-reader';

const exec = promisify(execFile);

/** Something in the repo that can be built: a Swift package, or an Xcode project or workspace with its schemes. */
export type SwiftProject = { /** Path in the repo: the package's folder ('' for the repo itself), or the `.xcodeproj`. */ path: string; kind: 'package' | 'project' | 'workspace'; schemes: string[] };
/** One build the person can say yes to: what is built, and the command, as someone would type it. */
export type SwiftBuild = { path: string; scheme?: string; label: string; command: string };
export type CompileResult = {
  /** How many of the repo's Swift files the compiler has now said something about, as they are now. */
  covered: number;
  total: number;
  /** Why the build stopped, when it did. What was compiled before that still counts. */
  error: string | null;
};

const SKIP = /^(?:\..*|node_modules|Pods|Carthage|DerivedData|build|checkouts)$/;
const DEPTH = 3;
const readText = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const entries = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const unique = (list: string[]) => [...new Set(list)];

/**
 * What could be built here, the likeliest first: the nearest to the top of the repo, and there an app's workspace or
 * project, then a package, then the rest. Only looks at files: listing schemes with Xcode would already fetch the project's packages.
 */
export function swiftProjects(root: string): SwiftProject[] {
  if (process.platform === 'win32') return [];
  const found: (SwiftProject & { app: boolean; depth: number })[] = [];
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
  const walk = (rel: string, depth: number) => {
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
      } else if (depth < DEPTH) walk(at, depth + 1);
    }
  };
  walk('', 0);
  // A workspace beside an app's project is there to build it with what it needs (CocoaPods).
  const rank = (p: (typeof found)[number]) => (p.app ? (p.kind === 'workspace' ? 0 : 1) : p.kind === 'package' ? 2 : 3);
  // Xcode is only on a Mac.
  return found
    .filter((p) => p.kind === 'package' || process.platform === 'darwin')
    .sort((a, b) => a.depth - b.depth || rank(a) - rank(b) || a.path.localeCompare(b.path))
    .map(({ path: at, kind, schemes }) => ({ path: at, kind, schemes }));
}

/** Every build the projects here offer, the likeliest first. */
export function swiftBuilds(root: string): SwiftBuild[] {
  const quote = (s: string) => (/^[\w./-]+$/.test(s) ? s : `"${s}"`);
  return swiftProjects(root).flatMap((p): SwiftBuild[] =>
    p.kind === 'package'
      ? [{ path: p.path, label: p.path ? `The Swift package in ${p.path}` : 'The Swift package', command: `swift build --build-tests${p.path ? ` --package-path ${quote(p.path)}` : ''}` }]
      : p.schemes.map((scheme) => ({ path: p.path, scheme, label: `${scheme} (${p.path})`, command: `xcodebuild build -${p.kind} ${quote(p.path)} -scheme ${quote(scheme)}` })));
}

type Toolchain = { clang: string; library: string };
/** The Swift toolchain's clang and index library, or null when there is no toolchain. Never starts installing one. */
async function toolchain(): Promise<Toolchain | null> {
  try {
    let swiftc: string;
    if (process.platform === 'darwin') {
      await exec('xcode-select', ['-p']); // without developer tools, xcrun would open a window offering to install them
      swiftc = (await exec('xcrun', ['--find', 'swiftc'])).stdout.trim();
    } else swiftc = fs.realpathSync((await exec('which', ['swiftc'])).stdout.trim());
    const usr = path.dirname(path.dirname(swiftc));
    const library = path.join(usr, 'lib', process.platform === 'darwin' ? 'libIndexStore.dylib' : 'libIndexStore.so');
    const clang = path.join(usr, 'bin/clang');
    return fs.existsSync(library) && fs.existsSync(clang) ? { clang, library } : null;
  } catch {
    return null;
  }
}
let known: Toolchain | null = null;
const findToolchain = async () => (known ??= await toolchain());
/** What the server asks of a compiler; tests give it a scripted one. `builds` is empty where Swift can't be built. */
export type Compiler = { builds(root: string): Promise<SwiftBuild[]>; compile: typeof compileSwift };
export const swiftCompiler: Compiler = {
  builds: async (root) => {
    const builds = swiftBuilds(root);
    return builds.length && (await findToolchain()) ? builds : [];
  },
  compile: (root, what, o) => compileSwift(root, what, o),
};

type Run = { code: number | null; lines: string[] };
/** Runs one command, its output only ever read here (the channel's own stdout is its connection to the agent). */
function run(command: string, args: string[], o: { cwd: string; signal?: AbortSignal; onLine?: (line: string) => void; input?: string }): Promise<Run> {
  return new Promise((resolve, reject) => {
    o.signal?.throwIfAborted();
    // A group of its own, so that stopping it stops the compilers it started too.
    const child = spawn(command, args, { cwd: o.cwd, detached: true, stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: { ...process.env, NSUnbufferedIO: 'YES' } });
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
  const errors = unique(lines.flatMap((l, i) => (/\berror: /.test(l) ? [`${l.trim()}${l.trim().endsWith(':') ? ` ${lines.slice(i + 1).find((x) => x.trim())?.trim() ?? ''}` : ''}`] : [])));
  return (errors.length ? errors.slice(0, 4) : lines.filter((l) => l.trim()).slice(-6)).join('\n').slice(0, 1500);
}

/** A line of build output as a person would say it, or null when it says nothing new. */
export function buildStep(line: string): string | null {
  const swift = /^\[(\d+)\/(\d+)\] (?:Compiling|Emitting module) (\S+)/.exec(line);
  if (swift) return `Compiling ${swift[3]} (${swift[1]} of ${swift[2]})`;
  const xcode = /^[A-Z]\w+ .*\(in target '([^']+)' from project /.exec(line);
  if (xcode) return `Building ${xcode[1]}`;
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

/** Builds, and returns where the index is and how the build ended. */
async function build(root: string, p: SwiftProject, scheme: string | undefined, out: string, o: { signal?: AbortSignal; onLine?: (line: string) => void }): Promise<{ store: string; done: Run }> {
  const at = path.join(root, p.path);
  if (p.kind === 'package') {
    const restore = keepResolved(path.join(at, 'Package.resolved'));
    try {
      const done = await run('swift', ['build', '--build-tests', '--enable-index-store', '--scratch-path', out], { cwd: at, ...o });
      return { store: path.join(out, 'debug/index/store'), done };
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

/** The index as text, read by a small program compiled once per toolchain. */
async function readIndex(tools: Toolchain, store: string, root: string, signal?: AbortSignal): Promise<string> {
  const cache = path.join(path.dirname(compilerDir(root)), `reader-${hashText(`${INDEX_READER}\n${tools.clang}\n${process.arch}`)}`);
  if (!fs.existsSync(cache)) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    const tmp = `${cache}.${process.pid}`;
    const made = await run(tools.clang, ['-O1', '-x', 'c', '-', '-o', tmp, ...(process.platform === 'darwin' ? ['-isysroot', (await exec('xcrun', ['--show-sdk-path'])).stdout.trim()] : ['-ldl'])], { cwd: path.dirname(cache), input: INDEX_READER, signal });
    if (made.code) throw new Error(`The program that reads the compiler's index couldn't be built:\n${errorOf(made.lines)}`);
    fs.renameSync(tmp, cache);
  }
  const read = await run(cache, [tools.library, store, `${root}/`], { cwd: root, signal });
  if (read.code) throw new Error(`The compiler's index couldn't be read: ${read.lines.slice(-2).join(' ')}`);
  return read.lines.join('\n');
}

/**
 * Builds what the person chose, and saves what the compiler says about each Swift file that was compiled as it is now.
 * A build that fails partway still counts for the calls it shows (`CompiledFile.partial`).
 */
export async function compileSwift(rootDir: string, what: Pick<SwiftBuild, 'path' | 'scheme'>, o: { signal?: AbortSignal; onProgress?: (text: string) => void } = {}): Promise<CompileResult> {
  const root = fs.realpathSync(rootDir);
  const project = swiftProjects(root).find((p) => p.path === what.path);
  if (!project) throw new Error(`There is no Swift package or Xcode project at "${what.path || '.'}".`);
  if (what.scheme && !project.schemes.includes(what.scheme)) throw new Error(`${project.path} has no scheme "${what.scheme}". It has: ${project.schemes.join(', ')}.`);
  const tools = await findToolchain();
  if (!tools) throw new Error('No Swift toolchain was found. Install Xcode (or swift.org\'s toolchain on Linux), then try again.');
  await initTreeSitter();

  const swiftFiles = () => listRepoFiles(root).filter((f) => f.endsWith('.swift') && path.basename(f) !== 'Package.swift');
  const before = new Map(swiftFiles().map((f) => [f, hashText(readText(path.join(root, f)))]));
  const id = crypto.createHash('sha256').update(`${project.path}\n${what.scheme ?? ''}`).digest('hex').slice(0, 8);
  let said = '';
  const say = (text: string | null) => { if (text && text !== said) o.onProgress?.((said = text)); };
  say('Starting the build');
  const { store, done } = await build(root, project, what.scheme, path.join(compilerDir(root), `build-${id}`), { signal: o.signal, onLine: (line) => say(buildStep(line)) });

  say('Reading what the compiler found');
  const index = fs.existsSync(store) ? parseSwiftIndex(await readIndex(tools, store, root, o.signal), root) : { files: [], overrides: new Map<string, string[]>() };
  const facts = scanRepoFacts(root).fileFacts;
  // Only a file that is still what was compiled counts: not one edited while it built, nor one an earlier build
  // indexed and this one failed before reaching.
  const current = (f: string, builtAt: number) => { try { return !!facts[f] && before.get(f) === facts[f]!.hash && builtAt >= fs.statSync(path.join(root, f)).mtimeMs; } catch { return false; } };
  const found = compiledCalls({ ...index, files: index.files.filter((f) => current(f.path, f.builtAt)) }, facts, (f) => readText(path.join(root, f)));
  if (done.code) for (const file of Object.values(found)) file.partial = true;
  const files = withEarlier(found, readCompiled(root)?.files ?? {}, (f) => facts[f]?.hash);
  const all = swiftFiles();
  if (Object.keys(files).length) saveCompiled(root, files);
  const covered = all.filter((f) => files[f]).length;
  const error = done.code ? errorOf(done.lines) || 'The build failed.' : covered ? null : 'The build finished, but compiled none of this repo\'s Swift files.';
  return { covered, total: all.length, error };
}
