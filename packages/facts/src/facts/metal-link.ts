// Links Metal: calls between shaders, and the app's code to the shaders it runs. The two never call each other, so they are
// linked apart: a `.metal` file sees other Metal and its headers, a shader in a string only itself, and the app's code
// neither, whatever names they share.
//
// The app names a shader in a string (`library.makeFunction(name: "bake")`), often through a small function of its own
// (`pipeline("bake")`), so any code with a shader's name in a string could be what runs it. That is a match by name and
// no more (`maybe` with `shader`): nothing in the code, nor any compiler, ties the string to the function.
import { isCFamily, isHeader, isShaderFile, readC, type CFile } from './c-family';
import { CProject, shared, type CSources } from './c-family-link';
import { hashText } from './hash';
import { isMetal, onlyShader, type ShaderText } from './metal';
import { slotsOf, type Slots } from './metal-slots';

type Parser = import('@vscode/tree-sitter-wasm').Parser;
/** What a file of the app says that matters here, in any of its languages. */
export type Host = { symbols: readonly { name: string }[]; shaders: readonly ShaderText[]; names: readonly { text: string; from: { name: string } | null }[] };
export type MetalSources = CSources & {
  /** A file of the app, read by its own language's reader. */
  host: (path: string, source: string) => Host | null;
  /** The files a C, C++ or Objective-C file includes, however many steps away. */
  included: (path: string) => ReadonlySet<string>;
};

/** A function written to be run by its name. Attributes and templates can stand between the word and the name, and the word be one (`[[kernel, max_total_threads_per_threadgroup(64)]]`). */
const ENTRY = /\b(?:kernel|vertex|fragment|visible|stitchable|intersection)\b(?:[ \t]*,[^\]]{0,200}\]\]|[ \t]*\([^()\n]{0,100}\))?(?:[^;{}()"[]|\[\[[^\]]{0,200}\]\]){0,200}?\b(\w+)\s*\(/g;

export class MetalProject {
  /** `.metal` files, with the headers they include. */
  readonly files: CProject;
  private readonly inStrings = new WeakMap<Host, CFile[]>();
  private mentions: Map<string, string[]> | null = null;

  constructor(private readonly sources: MetalSources, private readonly parser: Parser) {
    this.files = new CProject({ files: sources.files, read: sources.read, preload: sources.preload }, parser, (path) => isMetal(path) || isHeader(path));
  }

  /** The shaders in a file's strings, each read by itself. Their names are told apart from the file's own (`bake~2`). */
  shadersIn(file: Host, source: string): CFile[] {
    if (!file.shaders.length) return [];
    let list = this.inStrings.get(file);
    if (!list) {
      const hash = hashText(source);
      const taken = new Set(file.symbols.map((s) => s.name));
      list = file.shaders.map((text) => {
        const shader = readC('shader.metal', onlyShader(source, text), this.parser, `${hash}:${text.start}`);
        for (const s of shader.symbols) {
          const stem = s.name.replace(/~\d+$/, '');
          for (let n = 2; taken.has(s.name); n++) s.name = `${stem}~${n}`;
          taken.add(s.name);
        }
        return shader;
      });
      this.inStrings.set(file, list);
    }
    return list;
  }

  /** What links the calls in one of those: it sees nothing but itself. */
  alone(path: string, shader: CFile): CProject {
    const project = new CProject({}, this.parser);
    project.take(path, shader);
    return project;
  }

  /** The files with a shader of this name, by their text. */
  private mentioning(name: string): string[] {
    if (!this.mentions) {
      this.mentions = new Map();
      for (const path of this.sources.files?.() ?? []) {
        if (!isMetal(path) && !isCFamily(path) && !path.endsWith('.swift')) continue;
        for (const [, own] of (this.sources.read?.(path) ?? '').matchAll(ENTRY)) {
          const list = this.mentions.get(own!) ?? [];
          if (!list.includes(path)) this.mentions.set(own!, [...list, path]);
        }
      }
    }
    return this.mentions.get(name) ?? [];
  }

  private entries(path: string, name: string): string[] {
    const source = this.sources.read?.(path) ?? null;
    if (source === null) return [];
    const host = isShaderFile(path, source) ? null : this.sources.host(path, source);
    const read = host ? this.shadersIn(host, source) : [this.files.load(path, source)!];
    return read.flatMap((f) => f.functions.filter((x) => x.shader && x.name === name).map((x) => `${path}#${x.symbol.name}`));
  }

  /**
   * The one shader some code in `path` means by a name, with the numbers its buffers and textures have. Null when only
   * being the nearest tells it from another.
   */
  declared(path: string, name: string): { id: string; slots: Slots | null } | null {
    const [id, other] = this.named(path, name);
    if (!id || other) return null;
    const file = id.slice(0, id.indexOf('#'));
    if (file !== path && !this.sources.included(path).has(file) && this.mentioning(name).some((f) => f !== file && this.entries(f, name).length)) return null;
    const source = this.sources.read?.(file) ?? '';
    const host = isShaderFile(file, source) ? null : this.sources.host(file, source);
    const own = (host ? this.shadersIn(host, source) : [this.files.load(file, source)!]).flatMap((f) => f.functions).find((x) => `${file}#${x.symbol.name}` === id);
    return { id, slots: own ? slotsOf(source.slice(own.symbol.start, own.symbol.end), name) : null };
  }

  /**
   * The shaders some code in `path` could mean by a name. Copies of one are common: the one in the same file is meant, else
   * one in what the file includes, else the nearest.
   */
  named(path: string, name: string): string[] {
    const files = this.mentioning(name);
    if (!files.length) return [];
    const within = (some: readonly string[]) => some.flatMap((f) => this.entries(f, name));
    const own = within(files.filter((f) => f === path));
    if (own.length) return own;
    const seen = this.sources.included(path);
    const included = within(files.filter((f) => seen.has(f)));
    if (included.length) return included;
    const rest = files.flatMap((f) => { const to = this.entries(f, name); return to.length ? [{ near: shared(f, path), to }] : []; });
    const near = Math.max(...rest.map((r) => r.near));
    return rest.flatMap((r) => (r.near === near ? r.to : []));
  }
}
