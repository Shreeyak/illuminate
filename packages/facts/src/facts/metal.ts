// Metal, Apple's language for the GPU: C++ with a few words of its own. It is written in `.metal` files, in headers they
// include, and often as text inside the app, in a C++, Objective-C or Swift string that is compiled when the app runs.
// This finds it there and makes it readable for the C++ grammar, swapping text only for text as long, so offsets stay.
// c-family.ts reads it, and metal-link.ts links it to the code that runs it.

export const isMetal = (path: string) => /\.metal$/i.test(path);

/** What only Metal has: its own headers, what is attached to a parameter, and pointers that say which memory they are to. */
const MARKS = /#\s*include\s*<metal_\w+>|\[\[\s*(?:buffer|texture|sampler|threadgroup)\s*\(\s*\w+\s*\)\s*\]\]|\[\[\s*(?:stage_in|vertex_id|instance_id|position|kernel|vertex|fragment|stitchable|thread_\w+|threads_\w+|threadgroup_\w+|threadgroups_\w+|simdgroup_\w+)\s*\]\]|\b(?:device|threadgroup|thread|constant)\s+(?:const\s+)?\w+(?:<[^<>;]*>)?\s*[*&]\s*\w+\s*[,)=;]/;
/** OpenCL, which shares some of Metal's words. */
const OPENCL = /\b(?:__kernel|__global|get_global_id)\b|\bglobal\s+(?:const\s+)?\w+\s*\*/;
export const holdsMetal = (text: string) => MARKS.test(text) && (/<metal_|\[\[/.test(text) || !OPENCL.test(text));

const NOT_CODE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|R"([^()\\\s"]*)\([\s\S]*?\)\1"|"(?:[^"\\\n]|\\[\s\S])*"/g;
/** A header asks whether it is Metal that reads it, so something else does too. Asking which version it is says no such thing. */
const FOR_BOTH = /^[ \t]*#[ \t]*(?:ifn?def[ \t]+__METAL_|(?:el)?if\b[^\n]*(?:\bdefined[ \t]*\(?[ \t]*__METAL_|\b__METAL_\w+__[ \t]*(?:$|&&|\|\||\/)))/m;
/** Whether a header is Metal itself: not one with some in a string or a comment, nor one written for the app too. */
export const isMetalHeader = (source: string) => holdsMetal(source) && !FOR_BOTH.test(source) && holdsMetal(source.replace(NOT_CODE, '""'));

/** Code that may name a shader: a string in it can be one's name. */
export const usesMetal = (source: string) => /metal|MTL|shader|kernel/i.test(source);
/** The words that make a function one the app can run. */
export const RUNS = /\b(?:kernel|vertex|fragment|visible|stitchable|intersection)\b/;

/**
 * `fragment float4 glaze(…)`, which the grammar takes for a function `float4::glaze`, as `static   float4 glaze(…)`. Only
 * for text that is Metal: in C++ those words can be names (`vertex const *first(…)`).
 */
export const plainEntries = (source: string) =>
  source.replace(/(^[ \t]*|(?:\]\]|>|"C")\s*)(kernel|vertex|fragment|intersection[ \t]*\([^()\n]{0,100}\))(?=(?:\s*\[\[[^\]]{0,200}\]\])?\s+[A-Za-z_][\w:]*(?:\s*<[^;{}()]{0,200}>)?[\s*&]+[A-Za-z_]\w*\s*\()/gm, (_m, before: string, word: string) => before + 'static'.padEnd(word.length));
/** Without the words that say which memory something is in (`device float *out`). */
export const plainSpaces = (source: string) =>
  source.replace(/\b(?:constant|device|threadgroup_imageblock|threadgroup|thread|ray_data|object_data)(?=\s+[A-Za-z_])/g, (word) => ' '.repeat(word.length));

/** Where in a file a string holds Metal, and the strings it is put together from (`"…" "…"`), quotes included. */
export type ShaderText = { start: number; end: number; pieces: { start: number; end: number }[] };

const blank = (s: string) => s.replace(/[^\n]/g, ' ');
/** Swift's `\(racks)`. */
const FILLED = /\\#*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g;
/** Whether part of a shader is only worked out as the app runs. */
export const isFilled = (source: string, { pieces }: ShaderText) => pieces.some((p) => source.slice(p.start, p.end).search(FILLED) >= 0);

/** What a string says, in as many characters. */
function said(literal: string): string {
  const raw = /^(?:u8|[LuU])?R"([^()\\\s"]*)\(/.exec(literal);
  if (raw) return blank(raw[0]) + literal.slice(raw[0].length, literal.length - raw[1]!.length - 2) + ' '.repeat(raw[1]!.length + 2);
  const open = /^(?:@|u8|[LuU])?(#*(?:"""|"))/.exec(literal);
  if (!open) return blank(literal);
  const text = literal.slice(open[0].length, literal.length - open[1]!.length).replace(FILLED, (m, at: number, all: string) => {
    const [before, after] = [/[^\n]*$/.exec(all.slice(Math.max(0, at - 200), at))![0], /^[^\n]*/.exec(all.slice(at + m.length, at + m.length + 200))![0]];
    // By itself on a line it can be anything; before a name it is a type, and else some value.
    return (!before.trim() && !after.trim() ? ' ' : /^\s+[A-Za-z_]/.test(after) ? 'T' : '0') + blank(m.slice(1));
  });
  // In `#"…"#` a `\n` is just that.
  const plain = open[1]!.startsWith('#') ? text : text.replace(/\\\\\\n|\\\\|\\n|\\[rt]|\\"([^"\\\n]*)\\"|\\"/g, (m, quoted?: string) =>
    m === '\\\\\\n' ? '  \\\n' : m === '\\\\' ? ' \\' : m === '\\n' ? ' \n' : quoted !== undefined ? ` "${quoted}" ` : '  ');
  return blank(open[0]) + plain + ' '.repeat(open[1]!.length);
}

/** A file's source up to the end of one of its shaders, with nothing else left in it. */
export function onlyShader(source: string, { pieces }: ShaderText): string {
  let [text, at] = ['', 0];
  for (const { start, end } of pieces) {
    text += blank(source.slice(at, start)) + said(source.slice(start, end));
    at = end;
  }
  return text;
}
