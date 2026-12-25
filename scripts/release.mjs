// Builds the publishable npm package in release/: the server, core and facts bundled into one file (release/dist), the
// built viewer (release/viewer), README and LICENSE. Plain JavaScript dependencies are bundled in too, with their
// licences in THIRD_PARTY_LICENSES: a first `npx` start with an empty cache fetched 107 packages and took about a
// minute, and Claude Code gives a plugin's server 30 seconds before it stops it (which can leave a half-written
// package in npm's cache). Only the parsers stay dependencies, pinned to the versions the workspaces use: they carry
// per-platform native builds or WebAssembly files that npm has to pick and install.
//   node scripts/release.mjs          build release/
//   cd release && npm pack            try the package
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'release');
const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));

// Every runtime dependency of the bundled workspaces, except the workspaces themselves and tsx (only the dev bin uses it).
const deps = {};
for (const ws of ['facts', 'core', 'server']) {
  for (const [name, version] of Object.entries(read(`packages/${ws}/package.json`).dependencies ?? {})) {
    if (name.startsWith('@illuminate/') || name === 'tsx') continue;
    if (deps[name] && deps[name] !== version) throw new Error(`${name} is pinned to ${deps[name]} and ${version}`);
    deps[name] = version;
  }
}

// What stays a dependency rather than being bundled: the parsers (native builds and .wasm files found on disk), and
// what they load. Everything else in `deps` is bundled.
const SEPARATE = ['oxc-parser', 'oxc-resolver', '@vscode/tree-sitter-wasm', '@anthropic-ai/claude-agent-sdk'];
// Of @vscode/tree-sitter-wasm, only the runtime and the Python, Go and C++ grammars are used: they are copied beside
// the bundle (`initTreeSitter` looks there first), and the package isn't a dependency of the published one.
const COPIED = { '@vscode/tree-sitter-wasm': ['tree-sitter.js', 'tree-sitter.wasm', 'tree-sitter-python.wasm', 'tree-sitter-go.wasm', 'tree-sitter-cpp.wasm'] };
// Optional speed-ups `ws` tries to load and does without.
const ABSENT = ['bufferutil', 'utf-8-validate'];

const version = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8')).version;
execSync('npm run build', { cwd: root, stdio: 'inherit' });
fs.rmSync(path.join(out, 'dist'), { recursive: true, force: true });
fs.rmSync(path.join(out, 'viewer'), { recursive: true, force: true });

const built = await build({
  entryPoints: [path.join(root, 'packages/server/src/cli.ts')],
  outfile: path.join(out, 'dist/cli.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: [...SEPARATE, ...ABSENT].flatMap((d) => [d, `${d}/*`]),
  metafile: true,
  // Bundled ESM still meets packages that call require(); give it one.
  banner: { js: "import { createRequire as __illuminateRequire } from 'node:module'; const require = __illuminateRequire(import.meta.url);" },
  // The version the server reports, and compares with npm's latest to say when an update is out (updates.ts).
  define: { __ILLUMINATE_VERSION__: JSON.stringify(version) },
  logLevel: 'info',
});

// The licences of the packages bundled in (each found from the files esbuild took from node_modules).
const bundled = new Map();
for (const file of Object.keys(built.metafile.inputs)) {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file);
  if (!m || bundled.has(m[1])) continue;
  const dir = file.slice(0, m.index + 'node_modules/'.length + m[1].length);
  const licence = fs.readdirSync(path.join(root, dir)).find((f) => /^(licen[cs]e|copying)/i.test(f));
  if (!licence) throw new Error(`${m[1]} is bundled but has no licence file`);
  const { version: v } = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
  bundled.set(m[1], `${m[1]}@${v}\n\n${fs.readFileSync(path.join(root, dir, licence), 'utf8').trim()}\n`);
}

for (const [name, files] of Object.entries(COPIED)) {
  const from = path.dirname(path.join(root, 'node_modules', name, read(`node_modules/${name}/package.json`).main));
  fs.mkdirSync(path.join(out, 'dist/tree-sitter'), { recursive: true });
  // A .js file in this ESM package would load as ESM; the runtime is CommonJS (it finds its .wasm from __filename).
  for (const f of files) fs.copyFileSync(path.join(from, f), path.join(out, 'dist/tree-sitter', f.replace(/\.js$/, '.cjs')));
  const dir = path.join(root, 'node_modules', name);
  const licence = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  bundled.set(name, `${name}@${read(`node_modules/${name}/package.json`).version} (${files.join(', ')}, in dist/tree-sitter)\n\n${fs.readFileSync(path.join(dir, licence), 'utf8').trim()}\n`);
}
// The Swift grammar isn't in that package: it is kept in packages/facts/grammars, with its licence.
const grammars = path.join(root, 'packages/facts/grammars');
fs.copyFileSync(path.join(grammars, 'tree-sitter-swift.wasm'), path.join(out, 'dist/tree-sitter/tree-sitter-swift.wasm'));
bundled.set('tree-sitter-swift', `tree-sitter-swift@0.7.3 (tree-sitter-swift.wasm, in dist/tree-sitter)\n\n${fs.readFileSync(path.join(grammars, 'tree-sitter-swift.LICENSE'), 'utf8').trim()}\n`);
const notices = [...bundled.keys()].sort().map((name) => bundled.get(name));
fs.writeFileSync(path.join(out, 'THIRD_PARTY_LICENSES'), `Packages bundled into dist/, with their licences.\n\n${notices.join(`\n${'-'.repeat(78)}\n\n`)}`);

// The viewer without its source maps: they were more than half the download, and only help debugging the viewer.
fs.cpSync(path.join(root, 'packages/viewer/dist'), path.join(out, 'viewer'), { recursive: true, filter: (f) => !f.endsWith('.map') });
fs.copyFileSync(path.join(root, 'README.md'), path.join(out, 'README.md'));
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(out, 'LICENSE'));

const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
// The Agent SDK is only for the standalone CLI (`illume "<question>"`), and it brings a whole Claude Code binary (about
// 250 MB). The plugin and channel use the person's own Claude Code instead, and with it as a dependency their first
// `npx` start downloaded so much that Claude Code gave up waiting ("Connection closed"). So it's an optional peer:
// npm doesn't install it, and the CLI says how to when it's asked to call Claude (`loadSdk` in agent.ts).
const OPTIONAL = ['@anthropic-ai/claude-agent-sdk'];
const sorted = (entries) => Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
pkg.dependencies = sorted(Object.entries(deps).filter(([name]) => SEPARATE.includes(name) && !OPTIONAL.includes(name) && !(name in COPIED)));
pkg.peerDependencies = sorted(Object.entries(deps).filter(([name]) => OPTIONAL.includes(name)));
pkg.peerDependenciesMeta = Object.fromEntries(OPTIONAL.map((name) => [name, { optional: true }]));
fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
if (!pkg.files.includes('THIRD_PARTY_LICENSES')) pkg.files.push('THIRD_PARTY_LICENSES');
fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`release/ is ready: ${pkg.name}@${pkg.version}, with ${bundled.size} packages bundled in (${[...bundled.keys()].sort().join(', ')})`);
