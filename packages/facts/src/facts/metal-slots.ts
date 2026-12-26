// The app hands a shader its buffers, textures and samplers by number (`encoder.setBuffer(trays, offset: 0, index: 1)`), and
// the shader says which number each of its own is (`[[buffer(1)]]`). Nothing checks that the two agree until the app runs.
// This finds the ones a shader uses and the app never sets, one encoder at a time.
//
// It speaks only where the code leaves no doubt, so it works from what it knows and not from what it finds missing: every
// mention of a pipeline has to be one of a few plain kinds (`Holders`), every number written out, and everything done with
// the encoder one of Metal's own methods. Anywhere else it says nothing.

/** A shader's numbers, by what they are for, as the words they are told in (`buffer 1`). Null: they can't all be read. */
export type Slots = { has: ReadonlySet<string>; /** Not in every version of the shader (`function_constant`), or never used in it. */ optional: ReadonlySet<string>; stageIn: boolean };
export type SlotMismatch = { shader: string; at: number; /** Set by the app, and not in the shader: harmless by itself, and often where a number that is missing went. */ extra: string[]; /** In the shader, and never set. */ unset: string[] };
type Stage = 'compute' | 'vertex' | 'fragment';
type Span = { name: string; start: number; end: number };
type Stages = Partial<Record<Stage, string>>;
export type SlotSources = {
  swift: boolean;
  /** The file's own functions, for how far an encoder can reach. */
  functions: readonly Span[];
  /** The one shader a name in quotes stands for, null when there is none or several. */
  shader: (name: string) => { id: string; slots: Slots | null } | null;
  /** Whether any other file has text like this. */
  elsewhere: (...all: RegExp[]) => boolean;
};

const COMMENTS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\[\s\S])*"/g;
const withoutComments = (source: string) => source.replace(COMMENTS, (m) => (m.startsWith('/') ? m.replace(/[^\n]/g, ' ') : m));
const withoutStrings = (code: string) => code.replace(/"(?:[^"\\\n]|\\[\s\S])*"/g, (m) => `"${m.slice(1, -1).replace(/[^\n]/g, ' ')}"`);

/** The numbers in a shader (`name` as it is written there), from its own text. */
export function slotsOf(shader: string, name: string): Slots | null {
  const text = withoutComments(shader).replace(/\[\[/g, '\u0001').replace(/\]\]/g, '\u0002');
  const at = text.search(new RegExp(`\\b${name}\\s*\\(`));
  const open = at < 0 ? -1 : text.indexOf('(', at);
  const close = open < 0 ? -1 : closing(text, open);
  if (close < 0) return null;
  const list = text.slice(open + 1, close);
  // Which of them it has depends on how it is built. An `#else` with no `#if` belongs to one that is around its first line.
  let depth = 0;
  for (const [, word] of text.matchAll(/^[ \t]*#[ \t]*(if|el|endif)/gm)) if (word === 'if') depth++; else if (!depth) return null; else if (word === 'endif') depth--;
  if (/^[ \t]*#/m.test(list)) return null;
  const body = text.slice(close);
  const has = new Set<string>();
  const optional = new Set<string>();
  let stageIn = false;
  for (const parameter of splitTop(list)) {
    const attribute = [...parameter.matchAll(/\u0001([^\u0002]*)\u0002/g)].map((m) => m[1]).join(', ');
    if (!attribute.replace(/\bfunction_constant\s*\([^)]*\)|[\s,]/g, '')) {
      // One without a number gets the next free one, which then moves with every change to the list.
      if (parameter.trim() && parameter.trim() !== 'void') return null;
      continue;
    }
    if (/\u0002[\s\S]*\u0002\s*\w+\s*$/.test(parameter)) return null; // a macro after the last attribute can be more parameters
    if (/\bstage_in\b/.test(attribute)) stageIn = true;
    const numbered = /\b(buffer|texture|sampler|threadgroup)\s*\(\s*([^)]*?)\s*\)/.exec(attribute);
    if (!numbered) continue;
    const plain = parameter.replace(/\u0001[^\u0002]*\u0002/g, ' ');
    // An array of textures takes a run of numbers, and another name for a type can be one.
    if (!/^\d+$/.test(numbered[2]!) || /\barray\w*\s*</.test(plain) || (numbered[1] === 'texture' && !/\b(?:texture|depth)\w*\s*</.test(plain))) return null;
    const own = /(\w+)\s*(?:\[[^\]]*\]\s*)*$/.exec(plain);
    if (own && /^\s*\[[^\]]*\]|\]\s*$/.test(plain.slice(own.index + own[1]!.length)) && numbered[1] !== 'buffer') return null;
    if (/\u0002\s*\w+\s*$/.test(parameter) && !/^\s*\u0001/.test(parameter)) return null;
    const slot = `${numbered[1]} ${numbered[2]}`;
    has.add(slot);
    if (/\bfunction_constant\b/.test(attribute) || !own || !new RegExp(`\\b${own[1]}\\b`).test(body)) optional.add(slot);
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

/** A function's own name: `Oven.heat(string)~2` is `heat`. */
const path = (name: string) => name.replace(/~\d+$|\(.*$/g, '').split('.');
const bare = (name: string) => path(name).at(-1)!;
const ownerOf = (f: Span) => path(f.name).slice(0, -1).join('.');

const SELF = /^(?:self\??\.|Self\.|self->|this->)$/;
const NOTHING = /^(?:nil|nullptr|NULL|0)$/;
/** A name, on nothing, on the object itself or on another. */
const NAMED = /^((?:\w+[?!]?(?:\.|->))*)([A-Za-z_]\w*)[?!]?$/;
const HOLDS = '(?:PipelineState|PipelineDescriptor|MTLFunction|MTL::Function)';
/** What a pipeline is made from: `makeComputePipelineState(function: bake)`. */
const MADE_FROM = /(?:\bfunction\s*:|WithFunction:|\bdescriptor\s*:|WithDescriptor:|\bnew(?:Compute|Render)PipelineState\s*\()\s*(\w+)\b/;

/** The shaders that a file's variables hold pipelines of. */
class Holders {
  private readonly plain: string;
  private readonly known = new Map<string, Stages | null>();
  constructor(private readonly code: string, private readonly from: SlotSources) { this.plain = withoutStrings(code); }

  private around(at: number) { return this.from.functions.findLast((f) => f.start <= at && at < f.end); }

  /** What an expression at some place holds. Null: that isn't certain. */
  of(expression: string, at: number, depth = 0): Stages | null {
    const [, on, name] = NAMED.exec(expression.trim()) ?? [];
    if (!name || depth > 6) return null;
    const f = this.around(at);
    const base = !on ? 'own' : SELF.test(on) ? 'self' : 'other';
    const local = base === 'own' && f && new RegExp(`(?:\\b(?:let|var|auto)[ \\t]+|[\\w>*&][ \\t]*[*&]?[ \\t]+[*&]?|[*&])${name}\\b[^=\\n;]{0,80}=(?!=)(?![ \\t]*(?:self\\??\\.)?${name}\\b)`).test(this.plain.slice(f.start, f.end).replace(/\b(?:return|else|in|case)\b/g, (w) => ';'.repeat(w.length))) ? f : undefined;
    const other = base === 'other' ? on!.replace(/(?:[?!]?\.|->)$/, '') : '';
    const key = `${other}:${local?.start ?? (f && ownerOf(f))}:${name}`;
    if (!this.known.has(key)) {
      this.known.set(key, null); // while it is looked into
      this.known.set(key, this.lookInto(name, local, other, f && ownerOf(f), depth));
    }
    return this.known.get(key)!;
  }

  /** Whether a variable is written out to be of a type: `Impl &impl`, `std::unique_ptr<Impl> impl_`. */
  private isA(variable: string, type: string) {
    return /^\w+$/.test(variable) && new RegExp(`\\b${type.split('.').at(-1)}\\b[ \\t]*>?[ \\t]*[*&]?[ \\t]*\\b${variable}\\b`).test(this.plain);
  }

  private lookInto(name: string, local: Span | undefined, on: string, owner: string | undefined, depth: number): Stages | null {
    const onOther = !!on;
    const [from, to] = local ? [local.start, local.end] : [0, this.plain.length];
    let held: Stages | null = null;
    let [declared, handed] = [0, 0];
    let closed = false; // no other file can write to it
    let shared = false; // it has another name too, which matters for what can still be changed
    const parts: Stages = {};
    for (const m of this.plain.slice(from, to).matchAll(new RegExp(`(?<![\\w])((?:\\w+[?!]?(?:\\.|->))*)${name}(?!\\w)`, 'g'))) {
      const at = from + m.index;
      const end = at + m[0].length;
      const before = this.plain.slice(Math.max(0, at - 160), at);
      const after = this.plain.slice(end, end + 200);
      const value = /^(?:[ \t]*:[ \t]*[\w.()<>?! ]{1,80}?)?[ \t\n]*=(?!=)[ \t\n]*/.exec(after);
      if (value) {
        const text = this.valueAt(end + value[0].length);
        if (new RegExp(`^(?:self\\??\\.|self->|this->)?${name}[!?]?$`).test(text)) continue; // `guard let pipeline = pipeline`
        if (/(?:\b(?:let|var|auto)|[\w>*&])[ \t]+[*&]?$/.test(before) && !/\b(?:if|guard|while|else|return|case)[ \t]+(?:let|var)?[ \t]*$/.test(before) && !m[1]) declared++;
        if (NOTHING.test(text)) continue;
        if (/PipelineDescriptor\b/.test(text) && !/\w[ \t]*\([^)]/.test(text)) { held = parts; continue; }
        const f = this.around(at);
        const type = f && ownerOf(f);
        const setOnOther = !!m[1] && !SELF.test(m[1]);
        // Another object's, or another type's. A type's own code can fill in what is read off an object of that type.
        if (!local && (onOther ? !setOnOther && !(type && this.isA(on, type)) : setOnOther || (f && owner !== undefined && type !== owner))) return null;
        const now = this.made(text, end, depth);
        if (!now || (held && (held === parts || !same(held, now)))) return null;
        held = now;
        continue;
      }
      const member = /^\.(vertexFunction|fragmentFunction)[ \t]*=(?!=)[ \t]*/.exec(after);
      if (member) {
        const stage: Stage = member[1] === 'vertexFunction' ? 'vertex' : 'fragment';
        const id = this.made(this.valueAt(end + member[0].length), end, depth)?.compute;
        if (!id || parts[stage] || handed) return null; // set again, or after a pipeline was made of it
        parts[stage] = id;
        continue;
      }
      if (new RegExp(`${HOLDS}[ \\t]*[>*&]*[ \\t]+(?:\\w+[ \\t]*(?:=[ \\t]*\\w+[ \\t]*)?,[ \\t]*)*\\*?$`).test(before) && /^[ \t]*[,;]/.test(after)) { declared++; continue; }
      if (/\b(?:let|var)[ \t]+$/.test(before) && new RegExp(`^[ \\t]*:[^=\\n]*${HOLDS}[^=\\n]*(?:\\n|$)`).test(after)) { declared++; closed ||= /\b(?:private|fileprivate|let)\b[^\n]*$/.test(before); continue; }
      if (/(?:\bdescriptor\s*:|WithDescriptor:|\bnewRenderPipelineState\s*\()\s*$/.test(before)) { if (++handed > 1 && held === parts) return null; continue; }
      if (/[^=!<>]=\s*$/.test(before) && /^\s*(?:[;,\n{}]|else\b|$)/.test(after)) { shared = true; continue; }
      if (!READS.some(([b, a]) => b.test(before) && a.test(after))) return null;
    }
    // Two variables of one name (two types have one each), or one that something else can write to.
    if (!held || declared > 1 || (shared && held === parts) || (onOther && !declared) || !Object.keys(held).length) return null;
    const cap = name.replace(/^_/, '');
    const setter = `\\bset${cap[0]!.toUpperCase()}${cap.slice(1)}:`;
    if (new RegExp(setter).test(this.plain)) return null;
    if (!local && !onOther && !closed && owner && this.from.elsewhere(new RegExp(`\\b${owner.split('.').at(-1)}\\b`), new RegExp(`(?<!\\blet[ \\t])(?<!\\w)${name}[ \\t]*=(?!=)|${setter}`))) return null;
    return held;
  }

  /** What a value is made from: one call that names one shader, a function that is held by a variable, or a function here that makes it. */
  private made(value: string, at: number, depth: number): Stages | null {
    const text = value.replace(/\btry[?!]?\s|\bawait\s/g, ' ').replace(/\bas[?!]/g, 'as').trim();
    const plain = withoutStrings(text);
    // `big ? a : b`, `a ?? b`, `"bake" + size`: worked out as the app runs.
    if (/\?(?![.[)\]])|[+{]|[=!]=|&&|\|\||append|format/i.test(plain)) return null;
    const named = [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
    if (named.length) return named.length === 1 && /[([]/.test(plain) && this.from.shader(named[0]!) ? { compute: named[0]! } : null;
    const from = MADE_FROM.exec(plain)?.[1];
    if (from) return this.of(from, at, depth + 1);
    const own = /^(?:(?:self|Self)\.|this->)?(\w+)\s*\(/.exec(plain)?.[1];
    if (!own) return NAMED.test(plain) && plain !== 'nil' ? this.of(plain, at, depth + 1) : null;
    const makers = this.from.functions.filter((f) => bare(f.name) === own);
    const returns = makers.length === 1 ? [...this.plain.slice(makers[0]!.start, makers[0]!.end).matchAll(/\breturn\b[ \t]*/g)] : [];
    if (returns.length !== 1 || depth > 6) return null;
    const start = makers[0]!.start + returns[0]!.index;
    return this.made(this.valueAt(start + returns[0]![0].length), start, depth + 1);
  }

  private valueAt(from: number): string {
    let end = from;
    const last = Math.min(this.code.length, from + LONGEST);
    for (; end < last; end++) {
      const c = this.code[end]!;
      if ('([{'.includes(c)) { if (c === '{') { const text = this.code.slice(from, end).replace(/\belse\s*$/, '').trim(); return NAMED.test(text) ? text : `${text}{`; } const to = closing(this.code, end); if (to < 0) break; end = to; }
      else if (c === '"') { while (++end < last && this.code[end] !== '"' && this.code[end] !== '\n') if (this.code[end] === '\\') end++; }
      else if (';,)]}'.includes(c) || (c === '\n' && this.from.swift && !/^\s*(?:[.?+:]|&&|\|\|)/.test(this.code.slice(end + 1, end + 80)))) break;
    }
    return this.code.slice(from, end).replace(/\belse\s*$/, '').trim();
  }
}
const same = (a: Stages, b: Stages) => a.compute === b.compute && a.vertex === b.vertex && a.fragment === b.fragment;
/** What can be done with a variable that leaves what it holds alone: what is before it, and after. */
const READS: [RegExp, RegExp][] = [
  [/\bset(?:Compute|Render)PipelineState[:(]\s*$/, /^/],
  [/(?:\bfunction\s*:|WithFunction:|\bnewComputePipelineState\s*\()\s*$/, /^/],
  [/!\s*$/, /^(?!\s*=)/],
  [/\breturn\s+$/, /^\s*(?:[;}\n]|$)/],
  [/\b(?:if|while)\s*\(\s*$/, /^\s*\)/],
  [/[^\w]$/, /^\s*[!=]=\s*(?:nil|nullptr|NULL)\b/],
  [/^|[^&]$/, /^[!?]?(?:\.|->)(?:maxTotal\w+|thread\w+|label|device|(?!set|copy|reset|vertexFunction|fragmentFunction)\w+(?:\[|\.\w+|[ \t]*=))/],
  [/\[\s*$/, /^\s+(?:maxTotal|thread)\w+/],
  [/\b(?:if|guard)\b[^{}]*\blet\s+$/, /^\s*(?:[,{\n]|else\b)/],
  [/[(,]\s*$/, /^\s*:(?![^,)]*(?:PipelineState|PipelineDescriptor))/], // the label of an argument
];

const BINDS = /\bset(Vertex|Fragment|Tile|Object|Mesh)?(BufferOffset|Buffers?|Bytes|Textures?|SamplerStates?|ThreadgroupMemoryLength|AccelerationStructure|VisibleFunctionTables?|IntersectionFunctionTables?)\b/;
/** What else Metal's encoders can be told, which sets nothing a shader has a number for. Any other method is the app's own. */
const HARMLESS = /^(?:set(?:Compute|Render)PipelineState|endEncoding|(?:set)?[lL]abel|pushDebugGroup|popDebugGroup|insertDebugSignpost|dispatchThread(?:s|groups)|dispatchThreadgroupsWithIndirectBuffer|dispatchThreadsPerTile|draw(?:Indexed)?(?:Primitives|Patches)|drawMeshThread(?:s|groups)|use(?:Resource|Heap)s?|memoryBarrier\w*|(?:update|waitFor)Fence|set(?:Viewports?|ScissorRects?|CullMode|FrontFacing(?:Winding)?|DepthStencilState|DepthBias|DepthClipMode|Stencil\w*ReferenceValues?|(?:Color|Depth|Stencil)StoreAction\w*|BlendColor\w*|TriangleFillMode|VisibilityResultMode|StageInRegion\w*|ImageblockWidth|TessellationFactor\w*|VertexAmplificationCount)|sampleCounters\w*|device|dispatchType|retain|release|autorelease)$/;
const KIND: Record<string, string> = { Buffer: 'buffer', Bytes: 'buffer', Texture: 'texture', SamplerState: 'sampler', ThreadgroupMemoryLength: 'threadgroup' };
const MAKES_ENCODER = /\b(\w+)(?:[ \t]*:[ \t]*[\w.<> ]{1,60}[?!]?)?[ \t]*=[ \t]*[^;{}"=]{0,200}?\b(?:make(?:Compute|Render)|compute|render)CommandEncoder(?:With\w+)?\b/g;

/** Where the shaders a file runs use a number that the code there never sets. */
export function slotMismatches(source: string, from: SlotSources): SlotMismatch[] {
  if (!/PipelineState/.test(source) || !BINDS.test(source)) return [];
  const code = withoutComments(source);
  const { functions } = from;
  const holders = new Holders(code, from);
  const calls = encoderCalls(code);
  // Made here, by Metal, and kept in a variable of the function: what is kept in a property any other function can reach.
  const encoders = [...code.matchAll(MAKES_ENCODER)].filter((m) => /(?:\b(?:let|var|auto)|[\w>*&])[ \t]*[ \t*&]$/.test(code.slice(Math.max(0, m.index - 20), m.index))).map((m) => ({ on: m[1]!, at: m.index }));
  // Functions that are in no other: an encoder made in one can be used in what is written inside it.
  const outer = functions.filter((f) => !functions.some((g) => g !== f && g.start <= f.start && f.end <= g.end && (g.start < f.start || f.end < g.end)));
  const out: SlotMismatch[] = [];
  for (const { on, at: begin } of encoders) {
    const fn = outer.find((f) => f.start <= begin && begin < f.end);
    if (!fn) continue;
    const inside = calls.filter((c) => c.on === on && fn.start <= c.at && c.at < fn.end);
    const next = encoders.find((e) => e.on === on && e.at > begin && e.at < fn.end)?.at ?? fn.end;
    const end = Math.min(next, inside.find((c) => c.at > begin && c.name === 'endEncoding')?.at ?? fn.end);
    // A number worked out as the app runs, or set outside this stretch by a small function that captures the encoder.
    if (inside.some((c) => c.slot === null) || inside.some((c) => c.slot && (c.at < begin || (c.at > end && c.at < next)) && !encoders.some((e) => e.on === on && e.at !== begin && e.at < c.at && fn.start <= e.at))) continue;
    const text = code.slice(begin, end);
    // What depends on how it is built, and macros, which can hold anything.
    if (/^[ \t]*#[ \t]*(?:if|else)/m.test(text) || (!from.swift && /^[ \t]*[A-Z][A-Z\d_]{2,}[ \t]*(?:;|\(|$)|[;{}][ \t]*[A-Z][A-Z\d_]{2,}[ \t]*[;(]/m.test(withoutStrings(text))) || handedOn(code, on, begin, end, functions)) continue;
    const here = inside.filter((c) => begin < c.at && c.at < end);
    const states = here.filter((c) => c.sets !== undefined);
    const ran = (a: number, b: number) => new RegExp(`\\b${on}[!?]?(?:\\.|->|\\s+)(?:dispatch|draw)|\\b(?!(?:if|while|guard|switch)\\b)[A-Za-z_]\\w*\\s*\\([^;(){}]*\\b${on}\\b`).test(code.slice(a, b));
    for (const [k, state] of states.entries()) {
      const until = states[k + 1]?.at ?? end;
      // `if (small) set one pipeline, else another`: which of the two runs isn't known.
      if (!ran(state.at, until) || (k > 0 && !ran(states[k - 1]!.at, state.at))) continue;
      // What was set stays set when the pipeline changes.
      const set = here.filter((c) => c.slot && c.at < until);
      for (const [stage, name] of Object.entries(holders.of(state.sets!, state.at) ?? {}) as [Stage, string][]) {
        const to = from.shader(name);
        if (!to?.slots || (stage === 'compute') !== (state.name === 'setComputePipelineState')) continue;
        const { has, optional, stageIn } = to.slots;
        const mine = new Set(set.filter((c) => c.stage === stage).map((c) => c.slot!));
        const unset = [...has].filter((s) => !optional.has(s) && !mine.has(s));
        if (!unset.length) continue;
        // With more than one pipeline it can be the other's, and what a vertex is made of comes from buffers too.
        const extra = states.length > 1 ? [] : [...mine].filter((s) => !has.has(s) && !(stageIn && stage === 'vertex' && s.startsWith('buffer')));
        out.push({ shader: to.id, at: state.at, extra, unset });
      }
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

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
    if (/^set(?:Compute|Render)PipelineState$/.test(name)) call.sets = args.replace(/^[\s:(]+/, '').trim();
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
function handedOn(code: string, on: string, from: number, to: number, functions: readonly Span[], steps = 0): boolean {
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
    const call = code[i] === '(' ? /((?:\w+[?!]?(?:\.|->))*)([A-Za-z_]\w*)\s*$/.exec(code.slice(Math.max(from, i - 80), i)) : null;
    if (call && /^(?:if|while|guard|switch|return)$/.test(call[2]!)) continue;
    // Another object's function of that name is another function.
    const bodies = call && (!call[1] || SELF.test(call[1])) ? functions.filter((f) => bare(f.name) === call[2]) : [];
    if (!bodies.length || steps > 3 || bodies.some((f) => setsMore(code, f, functions, steps + 1))) return true;
  }
  return false;
}
/** Whether a function sets anything on the encoder it is given, or leaves that open: one that a subclass can replace does. */
function setsMore(code: string, f: Span, functions: readonly Span[], steps: number): boolean {
  const text = code.slice(f.start, f.end);
  const header = text.split('{', 1)[0]!;
  const type = ownerOf(f).split('.').at(-1);
  if (/\bvirtual\b/.test(header) || (type && /\bfunc\b/.test(header) && !/\b(?:private|fileprivate|static|final)\b/.test(header) && !new RegExp(`\\b(?:struct|enum|actor|final\\s+(?:\\w+\\s+)*class)\\s+${type}\\b`).test(code))) return true;
  const given = [...header.matchAll(/CommandEncoder\b[\s>*&?!)]*(\w+)\s*(?=[,)])|(\w+)\s*:[^,:]*CommandEncoder\b/g)].map((m) => m[1] ?? m[2]!);
  return given.length !== 1 || BINDS.test(text) || /PipelineState\b/.test(text.slice(header.length)) || handedOn(code, given[0]!, f.start + header.length, f.end, functions, steps);
}
