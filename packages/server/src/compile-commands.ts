// `compile_commands.json`: how each C, C++ or Objective-C file of a project is compiled, as CMake and many other build
// tools write it (https://clang.llvm.org/docs/JSONCompilationDatabase.html). Turned here into what clang needs to read
// each file the same way: its options, without the ones that say what to write.
import * as fs from 'node:fs';
import * as path from 'node:path';

export type CompileCommand = { /** Absolute, as it really is on disk. */ file: string; /** Where it is compiled from. */ directory: string; args: string[] };

/** Programs put in front of the compiler to share its work or its results. */
const WRAPPER = /(?:^|\/)(?:ccache|sccache|distcc|icecc|gomacc)$/;
const WRITES = /^(?:-c|-S|-M{1,2}|-MM?D|-MP|-MG|--?save-(?:temps|stats).*|--write-(?:user-)?dependencies|-fproc-stat-report.*|-o.+|-M[FTQJ].+)$/;
const WRITES_NEXT = /^(?:-o|-M[FTQJ]|--serialize-diagnostics|-index-store-path|-index-unit-output-path)$/;

/** Options for the preprocessor, `-Wp,-DHOT,-MD,oven.d`, without the file it would list the headers in. Null when that is all they say. */
function preprocessor(word: string): string | null {
  const said = word.split(',').slice(1);
  for (let at = said.findIndex((s) => /^-MM?D$/.test(s)); at >= 0; at = said.findIndex((s) => /^-MM?D$/.test(s))) said.splice(at, 2);
  return said.length ? `-Wp,${said.join(',')}` : null;
}

/** A command as a shell would split it. */
function split(command: string): string[] {
  const words: string[] = [];
  for (const m of command.matchAll(/(?:[^\s"'\\]|\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|'[^']*')+/g)) {
    words.push(m[0].replace(/\\([\s\S])|"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'/g, (_, escaped?: string, double?: string, single?: string) =>
      escaped ?? single ?? double!.replace(/\\(["\\$`])/g, '$1')));
  }
  return words;
}

/** Every command in a `compile_commands.json`, each once. Empty when it can't be read. */
export function compileCommands(text: string): CompileCommand[] {
  let entries: unknown;
  try {
    entries = JSON.parse(text);
  } catch {
    return [];
  }
  const out = new Map<string, CompileCommand>();
  for (const e of Array.isArray(entries) ? entries as { directory?: unknown; file?: unknown; command?: unknown; arguments?: unknown }[] : []) {
    if (typeof e?.directory !== 'string' || typeof e.file !== 'string') continue;
    const words = Array.isArray(e.arguments) ? e.arguments.map(String) : typeof e.command === 'string' ? split(e.command) : [];
    while (words.length && WRAPPER.test(words[0]!)) words.shift();
    const compiler = words.shift();
    if (!compiler) continue;
    let file = path.resolve(e.directory, e.file);
    try { file = fs.realpathSync(file); } catch { continue; }
    // `c++` reads a `.c` file as C++, which clang does only under that name.
    const args = /\+\+(?:-[\d.]+)?$/.test(compiler) ? ['--driver-mode=g++'] : [];
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!.startsWith('-Wp,') ? preprocessor(words[i]!) : words[i]!;
      if (word === null || word === '--') continue; // after `--`, the options added to these would be read as files
      if (WRITES_NEXT.test(word)) i++;
      else if (!WRITES.test(word)) args.push(word);
    }
    out.set(`${e.directory}\n${args.join('\n')}`, { file, directory: e.directory, args });
  }
  return [...out.values()];
}
