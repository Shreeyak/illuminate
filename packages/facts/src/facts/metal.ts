// Metal, Apple's language for the GPU: C++ with a few words of its own. It is written in `.metal` files, in headers they
// include, and often as text inside the app, in a C++, Objective-C or Swift string that is compiled when the app runs.
// This finds it there and makes it readable for the C++ grammar, swapping text only for text as long, so offsets stay.
// c-family.ts reads it, and metal-link.ts links it to the code that runs it.

export const isMetal = (path: string) => /\.metal$/i.test(path);

/** What only Metal has: its own headers, what is attached to a parameter, and pointers that say which memory they are to. */
const MARKS = /#\s*include\s*<metal_\w+>|\[\[\s*(?:buffer|texture|sampler|threadgroup)\s*\(\s*\w+\s*\)\s*\]\]|\[\[\s*(?:stage_in|vertex_id|instance_id|position|kernel|vertex|fragment|stitchable|thread_\w+|threads_\w+|threadgroup_\w+|threadgroups_\w+|simdgroup_\w+)\s*\]\]|\b(?:device|threadgroup|thread|constant)\s+(?:const\s+)?\w+(?:<[^<>;]*>)?\s*[*&]\s*\w+\s*[,)=;]/;
export const holdsMetal = (text: string) => MARKS.test(text);

const NOT_CODE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|R"([^()\\\s"]*)\([\s\S]*?\)\1"|"(?:[^"\\\n]|\\[\s\S])*"/g;
/** Whether a header is Metal itself: not one with some in a string or a comment, nor one written for the app too. */
export const isMetalHeader = (source: string) => holdsMetal(source) && !/\b__METAL_\w+__\b/.test(source) && holdsMetal(source.replace(NOT_CODE, '""'));

/** Code that may name a shader: a string in it can be one's name. */
export const usesMetal = (source: string) => /metal|MTL|shader|kernel/i.test(source);
/** The words that make a function one the app can run. */
export const RUNS = /\b(?:kernel|vertex|fragment|visible|stitchable|intersection)\b/;

/**
 * `fragment float4 glaze(…)`, which the grammar takes for a function `float4::glaze`, as `static   float4 glaze(…)`. Only
 * where a type and a name follow, which nothing in C++ does.
 */
export const plainEntries = (source: string) =>
  source.replace(/^([ \t]*)(kernel|vertex|fragment)(?=\s+[A-Za-z_][\w:]*(?:\s*<[^;{}()]{0,200}>)?[\s*&]+[A-Za-z_]\w*\s*\()/gm, (_m, space: string, word: string) => space + 'static'.padEnd(word.length));
/** Without the words that say which memory something is in (`device float *out`). */
export const plainSpaces = (source: string) =>
  source.replace(/\b(?:constant|device|threadgroup_imageblock|threadgroup|thread|ray_data|object_data)(?=\s+[A-Za-z_])/g, (word) => ' '.repeat(word.length));

/** Where in a file a string holds Metal. `raw`: C++'s `R"(…)"`, which has no escapes. */
export type ShaderText = { start: number; end: number; raw: boolean };

/** A file's source with nothing left but one of its shaders. */
export function onlyShader(source: string, { start, end, raw }: ShaderText): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  const text = source.slice(start, end);
  const plain = raw
    ? text
    : text
      .replace(/\\#*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, (m) => `0${blank(m.slice(1))}`) // Swift's `\(racks)`: some value
      .replace(/\\n/g, ' \n').replace(/@?\\?"/g, blank);
  return blank(source.slice(0, start)) + plain + blank(source.slice(end));
}
