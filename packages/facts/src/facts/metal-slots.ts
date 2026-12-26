// The app hands a shader its buffers, textures and samplers by number (`encoder.setBuffer(trays, offset: 0, index: 1)`), and
// the shader says which number each of its own is (`[[buffer(1)]]`). Nothing checks that the two agree until the app runs.
// This compares them, one encoder at a time, and only where the code leaves no doubt: the pipeline is made from one shader,
// every number is written out, and the encoder isn't handed to code that could set more. Anywhere else it says nothing.

/** A shader's numbers, by what they are for, as the words they are told in (`buffer 1`). Null: they can't all be read. */
export type Slots = { has: ReadonlySet<string>; /** Left out in some versions of the shader (`function_constant`). */ optional: ReadonlySet<string>; stageIn: boolean };
export type SlotMismatch = { shader: string; at: number; /** Set by the app, and not in the shader. */ extra: string[]; /** In the shader, and never set. */ unset: string[] };
type Stage = 'compute' | 'vertex' | 'fragment';
type Span = { name: string; start: number; end: number };

const COMMENTS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\[\s\S])*"/g;
const withoutComments = (source: string) => source.replace(COMMENTS, (m) => (m.startsWith('/') ? m.replace(/[^\n]/g, ' ') : m));

/** The numbers in a shader's own declaration (`name` as it is written there). */
export function slotsOf(declaration: string, name: string): Slots | null {
  const text = withoutComments(declaration).replace(/\[\[/g, '\u0001').replace(/\]\]/g, '\u0002');
  const at = text.search(new RegExp(`\\b${name}\\s*\\(`));
  const open = at < 0 ? -1 : text.indexOf('(', at);
  const close = open < 0 ? -1 : closing(text, open);
  if (close < 0) return null;
  const has = new Set<string>();
  const optional = new Set<string>();
  let stageIn = false;
  const list = text.slice(open + 1, close);
  if (/^[ \t]*#/m.test(list)) return null; // which of them it has depends on how it is built
  for (const parameter of splitTop(list)) {
    const attribute = [...parameter.matchAll(/\u0001([^\u0002]*)\u0002/g)].map((m) => m[1]).join(', ');
    if (!attribute.replace(/\bfunction_constant\s*\([^)]*\)|[\s,]/g, '')) {
      // One without a number gets the next free one, which then moves with every change to the list.
      if (parameter.trim() && parameter.trim() !== 'void') return null;
      continue;
    }
    if (/\bstage_in\b/.test(attribute)) stageIn = true;
    const numbered = /\b(buffer|texture|sampler|threadgroup)\s*\(\s*([^)]*?)\s*\)/.exec(attribute);
    if (!numbered) continue;
    // An array of textures takes a run of numbers.
    if (!/^\d+$/.test(numbered[2]!) || /\barray\s*</.test(parameter)) return null;
    const slot = `${numbered[1]} ${numbered[2]}`;
    has.add(slot);
    if (/\bfunction_constant\b/.test(attribute)) optional.add(slot);
  }
  return { has, optional, stageIn };
}

/** Longer than any statement here, so a bracket or quote that never closes isn't followed to the end of a big file. */
const LONGEST = 10_000;
/** Where the bracket opened at `open` closes, or -1. */
function closing(text: string, open: number): number {
  let depth = 0;
  const end = Math.min(text.length, open + LONGEST);
  for (let i = open; i < end; i++) {
    const c = text[i]!;
    if (c === '"') { while (++i < end && text[i] !== '"') if (text[i] === '\\') i++; }
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return i;
  }
  return -1;
}
/** Split at the commas outside any bracket (`<` too: these are declarations, not sums). */
function splitTop(text: string): string[] {
  const out: string[] = [];
  let [depth, from] = [0, 0];
  for (let i = 0; i < text.length; i++) {
    if ('([{<\u0001'.includes(text[i]!)) depth++;
    else if (')]}>\u0002'.includes(text[i]!)) depth--;
    else if (text[i] === ',' && !depth) { out.push(text.slice(from, i)); from = i + 1; }
  }
  return [...out, text.slice(from)];
}

const BINDS = /\bset(Vertex|Fragment|Tile|Object|Mesh)?(BufferOffset|Buffers?|Bytes|Textures?|SamplerStates?|ThreadgroupMemoryLength|AccelerationStructure|VisibleFunctionTables?|IntersectionFunctionTables?)\b/;
/** What else Metal's encoders can be told, which sets nothing a shader has a number for. Any other method is the app's own. */
const HARMLESS = /^(?:set(?:Compute|Render)PipelineState|endEncoding|(?:set)?[lL]abel|pushDebugGroup|popDebugGroup|insertDebugSignpost|dispatchThread(?:s|groups)|dispatchThreadgroupsWithIndirectBuffer|dispatchThreadsPerTile|draw(?:Indexed)?(?:Primitives|Patches)|drawMeshThread(?:s|groups)|use(?:Resource|Heap)s?|memoryBarrier\w*|(?:update|waitFor)Fence|set(?:Viewports?|ScissorRects?|CullMode|FrontFacing(?:Winding)?|DepthStencilState|DepthBias|DepthClipMode|Stencil\w*ReferenceValues?|(?:Color|Depth|Stencil)StoreAction\w*|BlendColor\w*|TriangleFillMode|VisibilityResultMode|StageInRegion\w*|ImageblockWidth|TessellationFactor\w*|VertexAmplificationCount)|sampleCounters\w*|device|dispatchType|retain|release|autorelease)$/;
const KIND: Record<string, string> = { Buffer: 'buffer', Bytes: 'buffer', Texture: 'texture', SamplerState: 'sampler', ThreadgroupMemoryLength: 'threadgroup' };
const MAKES_ENCODER = /\b(?:make(?:Compute|Render)|compute|render)CommandEncoder(?:With\w+)?\b/;
const NOTHING =/^(?:nil|nullptr|NULL|0|)$/;

/**
 * Where a file's code and the shaders it runs disagree. `functions`: the file's own, for how far an encoder can reach.
 * `shader`: the one a name in quotes stands for, null when there is none or several.
 */
export function slotMismatches(source: string, swift: boolean, functions: readonly Span[], shader: (name: string) => { id: string; slots: Slots | null } | null): SlotMismatch[] {
  if (!/PipelineState/.test(source) || !BINDS.test(source)) return [];
  const code = withoutComments(source);
  const made = assignments(code, swift, functions);

  const outer = outermost(functions);
  const around = (at: number) => outer.find((f) => f.start <= at && at < f.end);
  /** Whether a name is one the function around it is given: what is in it depends on who calls. */
  const isParameter = (name: string, at: number) => {
    const f = around(at);
    return !!f && new RegExp(`\\b${name}\\b`).test(code.slice(f.start, f.end).split('{', 1)[0]!);
  };

  /** The shaders a variable's pipeline is made from, as it is known at some place. Null: more than one could be in it. */
  const known = new Map<string, Map<Stage, string> | null>();
  const pipeline = (name: string, where: number): Map<Stage, string> | null => {
    // A variable of the function itself is not another function's of the same name.
    const f = around(where);
    const mine = f ? (made.get(name) ?? []).filter((a) => f.start <= a.at && a.at < f.end) : [];
    const local = mine.some((a) => a.declared);
    const given = local ? mine : (made.get(name) ?? []).filter((a) => !a.declared || !around(a.at));
    const key = local ? `${name} ${f!.start}` : name;
    if (known.has(key)) return known.get(key)!;
    known.set(key, new Map()); // while it is looked into: `let pipeline = self.pipeline`
    const all: Map<Stage, string>[] = [];
    let doubt = false;
    for (const { member, value, at } of given) {
      if (NOTHING.test(value) || new RegExp(`^(?:self\\??\\.|this->)?${name}[!?]?$`).test(value)) continue;
      const stage: Stage = member === 'vertexFunction' ? 'vertex' : member === 'fragmentFunction' ? 'fragment' : 'compute';
      const found = new Map<Stage, string>();
      const put = (s: Stage, id: string) => { if (found.has(s) && found.get(s) !== id) doubt = true; found.set(s, id); };
      for (const [, text] of value.matchAll(/"([A-Za-z_]\w*)"/g)) { const to = shader(text!); if (to) put(stage, text!); }
      for (const [, id, call] of value.replace(/"(?:[^"\\]|\\.)*"/g, '""').matchAll(/\b([A-Za-z_]\w*)\b(?!\s*:)(\s*\()?/g)) {
        const word = call ? `${id}()` : id!;
        // `make(library, "bake")`: the name says which, not what `make` returns.
        if (word === name || !made.has(word) || (call && found.size)) continue;
        const from = isParameter(word, at) ? new Map<Stage, string>() : pipeline(word, at);
        if (!from) doubt = true;
        else for (const [s, id] of from) put(s === 'compute' ? stage : s, id);
      }
      // `descriptor = MTLRenderPipelineDescriptor()` says nothing yet; anything else with no shader in it could be another one.
      if (!found.size && !/PipelineDescriptor\b/.test(value)) { if (!member) all.push(found); else doubt = true; } else if (found.size) all.push(found);
    }
    const out = new Map<Stage, string>();
    for (const one of all) for (const [s, id] of one) { if (out.has(s) && out.get(s) !== id) doubt = true; out.set(s, id); }
    // `remake(&pipeline)` can put anything in it.
    if (out.size && (all.some((one) => !one.size) || new RegExp(`&\\s*(?:\\w+(?:\\.|->))*${name}\\b`).test(code))) doubt = true;
    const result = doubt ? null : out;
    known.set(key, result);
    return result;
  };

  const calls = encoderCalls(code);
  const out: SlotMismatch[] = [];
  for (const on of new Set(calls.filter((c) => c.sets).map((c) => c.on))) {
    const own = calls.filter((c) => c.on === on);
    // Made here, by Metal, and kept in a variable of the function: what is kept in a property any other function can reach.
    const starts = (made.get(on) ?? []).filter((a) => a.declared && MAKES_ENCODER.test(a.value)).map((a) => a.at);
    for (const fn of outer) {
      const inside = own.filter((c) => fn.start <= c.at && c.at < fn.end);
      // A number worked out as the app runs, in a small function that captures the encoder, could be any.
      if (!inside.some((c) => c.sets) || inside.some((c) => c.slot === null)) continue;
      const begins = starts.filter((at) => fn.start <= at && at < fn.end);
      for (const [i, begin] of begins.entries()) {
        const end = Math.min(begins[i + 1] ?? fn.end, inside.find((c) => c.at > begin && c.name === 'endEncoding')?.at ?? fn.end);
        const here = inside.filter((c) => begin < c.at && c.at < end);
        if (/^[ \t]*#[ \t]*(?:if|else)/m.test(code.slice(begin, end)) || handedOn(code, on, begin, end, functions)) continue;
        const states = here.flatMap((c) => (c.sets === undefined ? [] : [{ ...c, shaders: c.sets && !isParameter(c.sets, c.at) ? pipeline(c.sets, c.at) : null }]));
        /** What any pipeline of this encoder has. Null: one of them isn't known, so nothing set can be called too many. */
        const wanted = (stage: Stage): Set<string> | null => {
          const all = states.map((s) => { const name = s.shaders?.get(stage); return name ? shader(name)?.slots?.has : s.shaders?.size ? new Set<string>() : undefined; });
          return all.every((x) => x) ? new Set(all.flatMap((x) => [...x!])) : null;
        };
        const ran = (from: number, to: number) => /\b(?:dispatch(?!_)\w*|draw(?:Indexed)?(?:Primitives|Patches|MeshThread\w*))\b/i.test(code.slice(from, to));
        for (const [k, state] of states.entries()) {
          const until = states[k + 1]?.at ?? end;
          // `if (small) set one pipeline, else another`: which of the two runs isn't known.
          if (!ran(state.at, until) || (k > 0 && !ran(states[k - 1]!.at, state.at))) continue;
          // What was set stays set when the pipeline changes.
          const set = here.filter((c) => c.slot && c.at < until);
          for (const [stage, name] of state.shaders ?? []) {
            const to = shader(name);
            if (!to?.slots || (stage === 'compute') !== (state.name === 'setComputePipelineState')) continue;
            const { has, optional, stageIn } = to.slots;
            const mine = set.filter((c) => c.stage === stage);
            const any = wanted(stage);
            // What a vertex is made of comes from buffers too, whose numbers are in the pipeline's description.
            const extra = !any ? [] : mine.filter((c) => c.at > state.at && !any.has(c.slot!) && !(stageIn && stage !== 'fragment' && c.slot!.startsWith('buffer'))).map((c) => c.slot!);
            const unset = [...has].filter((s) => !optional.has(s) && !mine.some((c) => c.slot === s));
            if (extra.length || unset.length) out.push({ shader: to.id, at: state.at, extra: [...new Set(extra)], unset });
          }
        }
      }
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Functions that are in no other: an encoder made in one can be used in what is written inside it. */
const outermost = (functions: readonly Span[]) => functions.filter((f) => !functions.some((g) => g !== f && g.start <= f.start && f.end <= g.end && (g.start < f.start || f.end < g.end)));

type Assignment = { at: number; member?: string; value: string; /** The variable is made here: `let pipeline = …`. */ declared?: boolean };
/** Everything given to a variable or property, by its last name (`gate->pipeline = …` is `pipeline`), and what `make()` returns. */
function assignments(code: string, swift: boolean, functions: readonly Span[]): Map<string, Assignment[]> {
  const out = new Map<string, Assignment[]>();
  const put = (name: string, one: Assignment) => { const list = out.get(name); if (list) list.push(one); else out.set(name, [one]); };
  const valueAt = (from: number): string => {
    let end = from;
    for (; end < code.length; end++) {
      const c = code[end]!;
      if ('([{'.includes(c)) { if (c === '{') break; const to = closing(code, end); if (to < 0) break; end = to; }
      else if (c === '"') { while (++end < code.length && code[end] !== '"' && code[end] !== '\n') if (code[end] === '\\') end++; }
      else if (';,)]}'.includes(c) || (c === '\n' && swift && !/^\s*[.?]/.test(code.slice(end + 1, end + 80)))) break;
    }
    return code.slice(from, end).replace(/\belse\s*$/, '').trim();
  };
  for (const f of functions) {
    const body = code.slice(f.start, f.end);
    if (/PipelineState/.test(body)) for (const m of body.matchAll(/\breturn\b[ \t]*/g)) put(`${bare(f.name)}()`, { at: f.start + m.index, value: valueAt(f.start + m.index + m[0].length) });
  }
  for (const m of code.matchAll(/\b([A-Za-z_]\w*)(?:\.(vertexFunction|fragmentFunction))?(?:[ \t]*:[ \t]*[\w.()<>][\w.()<> \t]{0,80}[?!]?)?[ \t]*=(?!=)[ \t]*/g)) {
    // After a type or `let`, and not after `p->`, a bracket or the end of another statement.
    const before = code.slice(Math.max(0, m.index - 20), m.index);
    const declared = !m[2] && /[\w>*&][ \t]+[*&]?$/.test(before) && !/\b(?:else|do|return|case|in|try|await|then)[ \t]+$/.test(before);
    put(m[1]!, { at: m.index, member: m[2], value: valueAt(m.index + m[0].length), declared });
  }
  return out;
}
/** A function's own name: `Oven.heat(string)~2` is `heat`. */
const bare = (name: string) => name.replace(/~\d+$|\(.*$/g, '').split('.').pop()!;

type EncoderCall = { on: string; name: string; at: number; /** The pipeline it sets. */ sets?: string; stage?: Stage; /** What it hands over. Null: which number isn't written out. */ slot?: string | null };
/** What is said to anything that could be an encoder, in Swift, Objective-C or C++. */
function encoderCalls(code: string): EncoderCall[] {
  const out: EncoderCall[] = [];
  for (const m of code.matchAll(/\b(?:set[A-Z]\w*|endEncoding)\b/g)) {
    const before = code.slice(Math.max(0, m.index - 80), m.index);
    const message = /\[\s*(?:\w+(?:\.|->))*(\w+)\s+$/.exec(before);
    const on = message?.[1] ?? /(\w+)\s*(?:[?!]?\.|->)\s*$/.exec(before)?.[1];
    if (!on) continue;
    const name = m[0];
    const open = message ? m.index - before.length + before.lastIndexOf('[') : code.indexOf('(', m.index);
    const close = open < 0 ? -1 : closing(code, open);
    const args = close < 0 ? '' : code.slice(m.index + name.length, close);
    const call: EncoderCall = { on, name, at: m.index };
    if (/^set(?:Compute|Render)PipelineState$/.test(name)) call.sets = /^[\s:(]*(?:\w+[?!]?(?:\.|->))*(\w+)[?!]?\s*$/.exec(args)?.[1] ?? '';
    const binds = BINDS.exec(name);
    if (binds && binds[2] !== 'BufferOffset') {
      const number = message ? /\batIndex:\s*(\d+)\s*$/.exec(args) : /(?:\bindex\s*:|,)\s*(\d+)\s*$/.exec(args);
      const kind = KIND[binds[2]!];
      call.stage = binds[1] === 'Vertex' ? 'vertex' : binds[1] === 'Fragment' ? 'fragment' : 'compute';
      call.slot = kind && number ? `${kind} ${number[1]}` : null;
    }
    out.push(call);
  }
  return out;
}

/**
 * Whether code that isn't seen here could set more on the encoder: a method the app added to it, or anything it is given
 * to but a function of this file that sets nothing.
 */
function handedOn(code: string, on: string, from: number, to: number, functions: readonly Span[], depth = 0): boolean {
  for (const m of code.slice(from, to).matchAll(new RegExp(`\\b${on}\\b`, 'g'))) {
    const at = from + m.index;
    const after = code.slice(at + on.length, at + on.length + 80);
    const message = /\[\s*(?:\w+(?:\.|->))*$/.test(code.slice(Math.max(0, at - 60), at));
    const method = (message ? /^\s+(\w+)/ : /^\s*(?:[?!]?\.|->)\s*(\w+)/).exec(after)?.[1];
    if (method && (HARMLESS.test(method) || BINDS.test(method))) continue;
    if (method || message) return true;
    if (/=\s*$/.test(code.slice(Math.max(0, at - 20), at))) return true; // by another name
    let depth = 0;
    let i = at - 1;
    for (; i >= from; i--) {
      if (')]}'.includes(code[i]!)) depth++;
      else if ('([{'.includes(code[i]!) && depth-- === 0) break;
    }
    if (i < from || code[i] === '{') continue;
    const called = code[i] === '(' ? /([A-Za-z_]\w*)\s*$/.exec(code.slice(Math.max(from, i - 80), i))?.[1] : undefined;
    if (called && /^(?:if|while|guard|switch|return)$/.test(called)) continue;
    const bodies = called ? functions.filter((f) => bare(f.name) === called) : [];
    if (!bodies.length || depth > 3 || bodies.some((f) => setsMore(code, f, functions, depth + 1))) return true;
  }
  return false;
}
/** Whether a function sets anything on the encoder it is given, or leaves that open. */
function setsMore(code: string, f: Span, functions: readonly Span[], depth: number): boolean {
  const text = code.slice(f.start, f.end);
  const header = text.split('{', 1)[0]!;
  const given = [...header.matchAll(/CommandEncoder\b[\s>*&?!)]*(\w+)\s*(?=[,)])|(\w+)\s*:[^,:]*CommandEncoder\b/g)].map((m) => m[1] ?? m[2]!);
  return given.length !== 1 || BINDS.test(text) || /PipelineState\b/.test(text.slice(header.length)) || handedOn(code, given[0]!, f.start + header.length, f.end, functions, depth);
}
