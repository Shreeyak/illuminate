// The illuminate command.
//   illume "<question>"        map a question about the repo, then open the map
//   illume open [<map-id>]     open saved maps
//   illume check <map-id|file> re-check a saved map against the code (exit 1 if anything is unconfirmed)
//   illume list                list saved maps
//   illume compile             build this repo (Swift, C, C++, Objective-C, Metal), so the compiler settles calls the code alone can't
//   illume channel             run as a Claude Code channel (an MCP server over stdio; Claude Code starts it)
// Options: --repo <dir> (default: current directory)  --port <n> (default 4317)  --no-open  --model <id>
//          for compile: --project <path> and --scheme <name>, when there is more than one
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openBrowser } from './browser';
import { check, initTreeSitterForChecks, parseMap } from './cli-support';
import { SHADERS, realCompiler } from './compiler';
import { startServer } from './server';
import { createStore } from './store';
import { checkForUpdate, updateMessage } from './updates';

type Args = { command: 'map' | 'open' | 'check' | 'list' | 'compile' | 'channel' | 'help'; rest: string[]; repo: string; repoGiven: boolean; port: number; open: boolean; model?: string; project?: string; scheme?: string; via?: 'plugin' };

function parseArgs(argv: string[]): Args {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--no-open') flags.open = false;
    else if (a === '-h' || a === '--help') flags.help = true;
    else if (a.startsWith('--')) flags[a.slice(2)] = argv[++i] ?? '';
    else positional.push(a);
  }
  const first = positional[0];
  // A question can start with "compile" too, so that is a command only on its own.
  const named = first && (['open', 'check', 'list', 'channel', 'help'].includes(first) || (first === 'compile' && positional.length === 1));
  const command = (flags.help || !first ? 'help' : named ? first : 'map') as Args['command'];
  return {
    command,
    rest: command === 'map' ? [positional.join(' ')] : positional.slice(1),
    repo: path.resolve(String(flags.repo ?? process.cwd())),
    repoGiven: typeof flags.repo === 'string',
    port: Number(flags.port ?? 4317),
    open: flags.open !== false,
    model: typeof flags.model === 'string' ? flags.model : undefined,
    project: typeof flags.project === 'string' ? flags.project : undefined,
    scheme: typeof flags.scheme === 'string' ? flags.scheme : undefined,
    // The plugin starts the channel with `--via plugin`, so an update is suggested the plugin's way.
    via: flags.via === 'plugin' ? 'plugin' : undefined,
  };
}

const HELP = `illume: ask how your code works, get a map you can point at.

  illume "<question>"          map a question about this repo and open it
  illume open [<map-id>]       open saved maps
  illume check <map-id|file>   re-check a saved map against the code
  illume list                  list saved maps
  illume compile               build this repo's Swift, C, C++, Objective-C and Metal, so the compiler settles calls the
                               code alone can't
                               (runs the project's build scripts; --project <path> and --scheme <name> pick what)
  illume channel              run inside Claude Code as a channel (see the README)

Options: --repo <dir>  --port <n>  --no-open  --model <id>
Needs Claude: an Anthropic API key (ANTHROPIC_API_KEY). As a channel, it uses the Claude Code session it runs in.`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'help') {
    // Started by an MCP client without `channel` (stdin is a pipe): say so where its logs show it, not on stdout.
    if (!process.stdin.isTTY && !process.argv.slice(2).length) {
      console.error('illume was started with no command. To run it as a Claude Code channel, add `channel`:\n  claude mcp add --scope user illuminate -- npx -y @johnz4021/illuminate@latest channel');
      process.exitCode = 1;
      return;
    }
    return console.log(HELP);
  }
  if (args.command === 'channel') {
    const { runChannel } = await import('./channel');
    return runChannel({ root: args.repoGiven ? args.repo : undefined, port: args.port, via: args.via ?? 'mcp' });
  }
  if (!fs.existsSync(args.repo)) throw new Error(`No such folder: ${args.repo}`);

  if (args.command === 'list') {
    const maps = createStore(args.repo).list();
    if (!maps.length) return console.log('No maps yet. Try: illume "what happens when …?"');
    for (const m of maps) console.log(`${m.id}  ${m.question}`);
    return;
  }

  if (args.command === 'check') {
    const target = args.rest[0];
    if (!target) throw new Error('Which map? illume check <map-id|file>');
    await initTreeSitterForChecks();
    const raw = fs.existsSync(target) ? (JSON.parse(fs.readFileSync(target, 'utf8')) as { map?: unknown }) : createStore(args.repo).get(target);
    if (!raw) throw new Error(`No map "${target}" in ${args.repo}/.illuminate/maps`);
    const parsed = parseMap('map' in raw ? raw.map : raw);
    if (!parsed.ok) throw new Error(`The map isn't valid:\n${parsed.problems.join('\n')}`);
    const report = check(parsed.map, args.repo);
    console.log(`${report.summary.confirmed} of ${report.summary.claims} claims confirmed`);
    for (const [kind, group] of [['box', report.nodes], ['arrow', report.edges], ['missing connection', report.absences]] as const) {
      for (const [id, c] of Object.entries(group)) if (c.status === 'unconfirmed') console.log(`  ✗ ${kind} ${id}: ${c.reasons.join('; ')}`);
    }
    const { pending, done } = report.summary.proposals;
    if (pending + done) console.log(`${done} of ${pending + done} proposed changes are done in the code`);
    process.exitCode = report.summary.unconfirmed ? 1 : 0;
    return;
  }

  if (args.command === 'compile') {
    const all = await realCompiler.builds(args.repo);
    // Asked for by name, it says itself what it is missing.
    if (args.project === SHADERS.path && !all.some((b) => b.metal)) all.push(SHADERS);
    if (!all.length) throw new Error('Nothing to build: this needs, in the repo, a CMake project (and CMake) or a compile_commands.json, read by clang (on Linux with libclang: "sudo apt install clang libclang-dev" on Ubuntu; on a Mac Xcode\'s), or a Swift package, an Xcode project with a shared scheme or Metal shaders, which need a Swift toolchain (Xcode, or swift.org\'s on Linux).');
    const project = args.project === undefined ? undefined : path.relative(args.repo, path.resolve(args.repo, args.project));
    const what = all.find((b) => (project === undefined || b.path === project) && (args.scheme === undefined || b.scheme === args.scheme));
    if (!what) throw new Error(`There is no such project or scheme here. What can be built:\n${all.map((b) => `  --project '${b.path || '.'}'${b.scheme ? ` --scheme '${b.scheme}'` : ''}  (${b.label})`).join('\n')}`);
    // The shaders are read as well, unless one thing was picked: it takes seconds, and no build of the app covers those in strings.
    const list = [what, ...(project === undefined && args.scheme === undefined ? all.filter((b) => b.metal && b !== what) : [])];
    const others = all.filter((b) => !list.includes(b));
    if (others.length) console.log(`(also here: ${others.map((b) => b.label).join(', ')}; pick with --project and --scheme)`);
    const stopped = new AbortController();
    process.once('SIGINT', () => stopped.abort());
    process.once('SIGTERM', () => stopped.abort());
    for (const b of list) {
      console.log(`Building ${b.label}: ${b.command}`);
      const { covered, total, error } = await realCompiler.compile(args.repo, b, { signal: stopped.signal, onProgress: (text) => console.log(`  ${text}`) });
      console.log(`The compiler has been through ${covered} of ${total} files. Maps use what it found the next time they are checked.`);
      if (error) console.error(`\n${error}`);
      if (error && !b.metal) process.exitCode = 1; // a shader that can't be read by itself is no failed build
    }
    return;
  }

  // Asked now, said after the link (if npm answers in time): a newer version is out.
  const update = checkForUpdate();
  const server = await startServer({
    root: args.repo,
    port: args.port,
    model: args.model,
    // Stop once the last illuminate tab has been closed for a while (never while Claude is working), or from the page.
    autoStop: {},
    onStop: (reason) => {
      console.log(reason === 'requested' ? 'Stopped from the page.' : 'No illuminate tab is open, so illuminate stopped. Your maps are saved.');
      process.exit(0);
    },
  });
  let url: string;
  if (args.command === 'map') {
    const id = server.startMap(args.rest[0] ?? '');
    url = server.pageUrl(id);
    console.log(`Mapping "${args.rest[0]}" in ${args.repo}`);
  } else {
    url = server.pageUrl(args.rest[0]);
  }
  console.log(`\n  ${url}\n`);
  console.log(`${args.open ? 'Opening it in your browser.' : 'Open that link to see the map.'} Stops when you close the tab, or Ctrl+C.`);
  if (args.open) openBrowser(url);
  const newer = await Promise.race([update, new Promise<null>((r) => setTimeout(() => r(null), 1500).unref?.())]);
  if (newer) console.error(`\n${updateMessage(newer, 'cli')}`);
  const stop = () => void server.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
