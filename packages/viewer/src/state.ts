// Everything the map screen shows, as a pure reducer over server payloads, live events and clicks.
import type { MapPayload } from './api';
import { updatedAgent, DEFAULT_AGENT } from './asking';
import type { Answer, CheckReport, CodeMap, CompilerState, FixProposal, Insides, MapEdge, MapMeta, PageAgent, Selection, ServerEvent } from './types';
import type { Splits } from './layout';

/** What is selected on the map: boxes, arrows, missing connections, and whole areas. */
export type Sel = { nodes: string[]; edges: string[]; absences: string[]; areas: string[] };
export const emptySel = (): Sel => ({ nodes: [], edges: [], absences: [], areas: [] });
export const selSize = (s: Sel) => s.nodes.length + s.edges.length + s.absences.length + s.areas.length;

/** Where the map is looking: one item in focus, and what's lit up (everything else dims). */
export type View = { focus: string | null; highlight: string[] };
export type FixState = {
  proposal: FixProposal;
  answerId: string;
  status: 'proposed' | 'applying' | 'applied' | 'rejected' | 'undone' | 'failed';
  problems: string[];
  edgeId: string | null;
  closed: string[];
  /** Undo needs the files as they were, which only the server that applied the fix has. */
  undoable: boolean;
};

export type State = {
  mapId: string;
  phase: 'loading' | 'making' | 'ready' | 'failed' | 'missing';
  meta: MapMeta | null;
  map: CodeMap | null;
  report: CheckReport | null;
  job: { kind: 'make' | 'ask'; question: string; progress: string[]; startedAt?: number } | null;
  error: string | null;
  answers: Answer[];
  /** The answer shown in the panel. */
  shown: string | null;
  selection: Sel;
  /** Walkthrough stop, while touring. */
  tour: number | null;
  /** The conversation opened during the walkthrough: the panel shows, and the map stays on the walkthrough's stop. */
  peek: boolean;
  views: View[];
  viewIndex: number;
  fixes: Record<string, FixState>;
  /** Added to the map by the latest answer (drawn with a NEW badge). */
  fresh: string[];
  /** Answers whose additions are hidden, so the map looks more like it did when it was first drawn. */
  hidden: string[];
  connected: boolean;
  /** Who does the model work, and where questions are asked. */
  agent: PageAgent;
  /** Which boxes open into a map of their inside, and which insides are drawn or being drawn. */
  insides: Insides | null;
  /** What could be built to ask the compiler about calls, and the build running now. */
  compiler: CompilerState | null;
};

export type Action =
  | { type: 'loaded'; payload: MapPayload }
  | { type: 'missing' }
  | { type: 'event'; event: ServerEvent }
  | { type: 'connected'; value: boolean }
  | { type: 'select'; kind: keyof Sel; id: string; additive: boolean }
  | { type: 'selectMany'; selection: Sel }
  | { type: 'clearSelection' }
  | { type: 'tour'; stop: number | null }
  /** Open or close the conversation without leaving the walkthrough. */
  | { type: 'peek'; open: boolean }
  | { type: 'focus'; id: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'show'; answerId: string | null }
  /** Back to the whole map: close the answer, leave the walkthrough, clear the selection and highlighting. */
  | { type: 'overview' }
  | { type: 'layer'; answerId: string; visible: boolean }
  | { type: 'allLayers'; visible: boolean }
  | { type: 'fixStatus'; fixId: string; status: FixState['status']; problems?: string[] }
  | { type: 'error'; message: string | null };

export const initialState = (mapId: string): State => ({
  mapId,
  phase: 'loading',
  meta: null,
  map: null,
  report: null,
  job: null,
  error: null,
  answers: [],
  shown: null,
  selection: emptySel(),
  tour: null,
  peek: false,
  views: [],
  viewIndex: -1,
  fixes: {},
  fresh: [],
  hidden: [],
  connected: false,
  agent: DEFAULT_AGENT,
  insides: null,
  compiler: null,
});

export const currentView = (s: State): View | null => s.views[s.viewIndex] ?? null;

/** What each answer added that is still on the map: the layers someone can show or hide. */
export function layersOf(s: State): { answerId: string; question: string; ids: string[]; ways: { id: string; branch: string }[]; visible: boolean }[] {
  if (!s.map) return [];
  const live = new Set([...s.map.areas, ...s.map.nodes, ...s.map.edges, ...s.map.absences].map((x) => x.id));
  return s.answers.flatMap((a) => {
    const ids = a.added.filter((id) => live.has(id));
    // The ways it drew through what was already on the map (explainer.ts): drawn only while the layer is shown.
    const ways = (a.ways ?? []).filter((w) => live.has(w.id));
    return ids.length || ways.length ? [{ answerId: a.id, question: a.question, ids, ways, visible: !s.hidden.includes(a.id) }] : [];
  });
}

/**
 * Boxes shown as their kinds, in their place, by answers whose layer is shown (an answer's `split`, explainer.ts): the
 * box is drawn as a frame around its kinds while the answer is shown, and as itself again when it is hidden (layout.ts,
 * graph.tsx). Null when no shown answer splits a box.
 */
export function splitsOf(s: State): Splits | null {
  if (!s.map) return null;
  const visible = new Set(layersOf(s).filter((l) => l.visible).map((l) => l.answerId));
  const live = new Set(s.map.nodes.map((n) => n.id));
  const into: Record<string, string[]> = {};
  for (const a of s.answers) {
    if (!a.split || !visible.has(a.id) || into[a.split.box] || !live.has(a.split.box)) continue;
    const kinds = a.split.into.filter((id) => live.has(id));
    if (kinds.length) into[a.split.box] = kinds;
  }
  return Object.keys(into).length ? { into } : null;
}

/**
 * Answers showing a box's variations that a later one for the same box replaces: the newest wins the map, so asking
 * again replaces what was drawn instead of piling it up. They stay in the conversation, where showing one again hides
 * the others for that box (`sameBoxKinds`).
 */
export function supersededKinds(answers: readonly Answer[]): string[] {
  const latest = new Map<string, string>();
  for (const a of answers) if (a.kindsOf) latest.set(a.kindsOf, a.id);
  return answers.filter((a) => a.kindsOf && latest.get(a.kindsOf) !== a.id).map((a) => a.id);
}

/** The other answers showing the variations of the same box as answer `id`. */
function sameBoxKinds(answers: readonly Answer[], id: string): string[] {
  const box = answers.find((a) => a.id === id)?.kindsOf;
  return box ? answers.filter((a) => a.kindsOf === box && a.id !== id).map((a) => a.id) : [];
}

/** Everything answers added (shown or not): the layout keeps the original map's boxes in place around these. */
export const addedIds = (s: State): string[] => layersOf(s).flatMap((l) => l.ids);

/**
 * The map as drawn: without hidden layers, or arrows and gaps that lost an end, and with the ways through that shown
 * answers drew over boxes and arrows already there (a box keeps a way it already had).
 */
export function visibleMap(s: State): CodeMap | null {
  if (!s.map) return null;
  const layers = layersOf(s);
  const hide = new Set(layers.filter((l) => !l.visible).flatMap((l) => l.ids));
  const way = new Map<string, string>();
  for (const l of layers) if (l.visible) for (const w of l.ways) if (!way.has(w.id)) way.set(w.id, w.branch);
  const splits = splitsOf(s);
  if (!hide.size && !way.size && !splits) return s.map;
  const onWay = <T extends { id: string; branch?: string }>(x: T): T => (!x.branch && way.has(x.id) ? { ...x, branch: way.get(x.id)! } : x);
  const nodes = s.map.nodes.filter((n) => !hide.has(n.id)).map(onWay);
  const kept = new Set(nodes.map((n) => n.id));
  const edges = s.map.edges.filter((e) => !hide.has(e.id) && kept.has(e.from) && kept.has(e.to)).map(onWay);
  return {
    ...s.map,
    areas: s.map.areas.filter((a) => !hide.has(a.id)),
    nodes,
    edges: splits ? sharedArrows(edges, splits) : edges,
    absences: s.map.absences.filter((a) => !hide.has(a.id) && (!a.between || (kept.has(a.between.from) && kept.has(a.between.to)))),
  };
}

/**
 * Arrows that two or more of a frame's variations share, drawn once, from the frame: those from them to the same box,
 * or to them from the same box. The first one stands for all (its code is what it shows), its label naming each
 * (a long one folds into a pill that shows its words when pointed at). Drawing only: the map keeps every arrow.
 */
export function sharedArrows(edges: readonly MapEdge[], splits: Splits): MapEdge[] {
  const out = [...edges];
  for (const [box, into] of Object.entries(splits.into)) {
    const kinds = new Set(into);
    const groups = new Map<string, MapEdge[]>();
    for (const e of edges) {
      const key = kinds.has(e.from) && !kinds.has(e.to) && e.to !== box ? `to:${e.to}` : kinds.has(e.to) && !kinds.has(e.from) && e.from !== box ? `from:${e.from}` : null;
      if (key) groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    for (const [key, group] of groups) {
      if (group.length < 2) continue;
      const first = group[0]!;
      const labels = [...new Set(group.map((e) => e.label))];
      const one: MapEdge = { ...first, ...(key.startsWith('to:') ? { from: box } : { to: box }), label: labels.join(' · '), branch: undefined };
      for (const e of group) out.splice(out.indexOf(e), 1, ...(e === first ? [one] : []));
    }
  }
  return out;
}

/** The selection, minus anything not drawn. */
function keepDrawn(selection: Sel, map: CodeMap | null): Sel {
  if (!map) return selection;
  const on = (ids: string[], list: readonly { id: string }[]) => ids.filter((id) => list.some((x) => x.id === id));
  return { nodes: on(selection.nodes, map.nodes), edges: on(selection.edges, map.edges), absences: on(selection.absences, map.absences), areas: on(selection.areas, map.areas) };
}

/** What a tour stop lights up: its boxes, arrows and gaps, and every box in the areas it names. */
export function stopView(map: CodeMap, stop: number): View | null {
  const t = map.tour[stop];
  if (!t) return null;
  const inAreas = map.nodes.filter((n) => t.focus.areas?.includes(n.area)).map((n) => n.id);
  const highlight = [...(t.focus.nodes ?? []), ...(t.focus.edges ?? []), ...(t.focus.absences ?? []), ...inAreas];
  const between = (t.focus.edges ?? []).length || (t.focus.absences ?? []).length ? [] : edgesWithin(map, new Set(highlight));
  return { focus: t.focus.nodes?.[0] ?? t.focus.edges?.[0] ?? t.focus.absences?.[0] ?? null, highlight: [...new Set([...highlight, ...between])] };
}

/** Arrows whose both ends are in `ids` (so a highlighted path shows its arrows too). */
export function edgesWithin(map: CodeMap, ids: ReadonlySet<string>): string[] {
  return map.edges.filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => e.id);
}

/** What a reply is about on the map: its path and what it added (with the arrows between them), or nothing to move to. */
/**
 * What a reply lights on the map. A reply about nothing in particular lights nothing and shows the whole map: the map
 * follows the conversation, so an earlier reply's path doesn't stay lit under a later one.
 */
function answerView(map: CodeMap | null, answer: Answer): View {
  const ids = [...answer.moves.highlight, ...answer.added];
  const highlight = map ? [...new Set([...ids, ...edgesWithin(map, new Set(ids))])] : ids;
  return { focus: answer.moves.focus ?? highlight[0] ?? null, highlight };
}

function pushView(s: State, view: View | null): State {
  if (!view) return s;
  const views = [...s.views.slice(0, s.viewIndex + 1), view].slice(-50);
  return { ...s, views, viewIndex: views.length - 1 };
}

/** Fix states for answers' proposals. `known` is the server's view (on load); new answers' fixes start as proposed. */
function fixesFrom(answers: Answer[], prev: Record<string, FixState>, known: MapPayload['fixes'] | undefined): Record<string, FixState> {
  const out = { ...prev };
  for (const a of answers) {
    if (!a.fix || (out[a.fix.id] && !known)) continue;
    const k = known ? known[a.fix.id] : { status: 'proposed' as const };
    out[a.fix.id] = { proposal: a.fix, answerId: a.id, status: k?.status ?? 'rejected', problems: [], edgeId: k?.edgeId ?? null, closed: k?.closed ?? [], undoable: k?.undoable ?? true };
  }
  return out;
}

export function reducer(s: State, a: Action): State {
  switch (a.type) {
    case 'loaded': {
      const p = a.payload;
      const phase = p.map ? 'ready' : p.job ? 'making' : p.failure ? 'failed' : 'missing';
      return {
        ...s,
        phase,
        meta: p.meta,
        map: p.map,
        report: p.report,
        job: p.job,
        error: p.failure?.error ?? null,
        answers: p.answers,
        hidden: [...new Set([...s.hidden, ...supersededKinds(p.answers)])],
        // A reopened map starts at its overview (and walkthrough), not at the last answer.
        shown: null,
        fixes: fixesFrom(p.answers, s.fixes, p.fixes ?? {}),
        agent: updatedAgent(s.agent, p.agent),
        insides: p.insides ?? null,
        compiler: p.compiler ?? null,
      };
    }
    case 'missing':
      return { ...s, phase: 'missing' };
    case 'connected':
      return { ...s, connected: a.value };
    case 'event': {
      const e = a.event;
      if (e.type === 'agent') return { ...s, agent: e.agent };
      if (e.type === 'compiler') return s.compiler ? { ...s, compiler: { ...s.compiler, building: e.building, last: e.last, lastShaders: e.lastShaders } } : s;
      if (e.mapId !== s.mapId) return s;
      if (e.type === 'job') {
        if (e.status === 'started') return { ...s, job: { kind: e.job, question: e.question, progress: [], startedAt: e.at ?? Date.now() }, error: null, phase: e.job === 'make' ? 'making' : s.phase };
        if (e.status === 'failed') return { ...s, job: null, error: e.error ?? 'Something went wrong.', phase: e.job === 'make' && !s.map ? 'failed' : s.phase };
        return { ...s, job: null };
      }
      if (e.type === 'progress') return s.job ? { ...s, job: { ...s.job, progress: [...s.job.progress, e.text].slice(-200) } } : s;
      if (e.type === 'map') {
        const keep = (ids: string[]) => ids.filter((id) => e.map.nodes.some((n) => n.id === id) || e.map.edges.some((x) => x.id === id) || e.map.absences.some((x) => x.id === id));
        const selection = { nodes: keep(s.selection.nodes), edges: keep(s.selection.edges), absences: keep(s.selection.absences), areas: s.selection.areas.filter((id) => e.map.areas.some((a) => a.id === id)) };
        return { ...s, phase: 'ready', meta: e.meta, map: e.map, report: e.report, selection, insides: e.insides ?? s.insides, compiler: e.compiler === undefined ? s.compiler : e.compiler };
      }
      if (e.type === 'insides') return { ...s, insides: e.insides };
      if (e.type === 'answer') {
        const answers = [...s.answers, e.answer];
        const hidden = [...new Set([...s.hidden, ...supersededKinds(answers)])];
        const next: State = { ...s, answers, hidden, shown: e.answer.id, tour: null, peek: false, fresh: e.answer.added, fixes: fixesFrom([e.answer], s.fixes, undefined) };
        return pushView(next, answerView(s.map, e.answer));
      }
      if (e.type === 'answerUpdate') return { ...s, answers: s.answers.map((x) => (x.id === e.answer.id ? e.answer : x)) };
      if (e.type === 'fix') {
        const f = s.fixes[e.fixId];
        if (!f) return s;
        const status: FixState['status'] = e.status;
        const fixes = { ...s.fixes, [e.fixId]: { ...f, status, problems: e.problems ?? [], edgeId: e.edgeId ?? f.edgeId, closed: e.closed ?? f.closed, undoable: e.status === 'applied' ? true : f.undoable } };
        const next = { ...s, fixes };
        if (e.status === 'applied' && e.edgeId) {
          const c = f.proposal.connects;
          return pushView(next, { focus: e.edgeId, highlight: [e.edgeId, ...(c ? [c.from, c.to] : [])] });
        }
        return next;
      }
      return s;
    }
    case 'select': {
      const list = s.selection[a.kind];
      const has = list.includes(a.id);
      const selection = a.additive
        ? { ...s.selection, [a.kind]: has ? list.filter((x) => x !== a.id) : [...list, a.id] }
        : { ...emptySel(), [a.kind]: has && selSize(s.selection) === 1 ? [] : [a.id] };
      return { ...s, selection };
    }
    case 'selectMany':
      return { ...s, selection: a.selection };
    case 'clearSelection':
      return { ...s, selection: emptySel() };
    case 'tour': {
      if (!s.map) return { ...s, tour: null, peek: false };
      // Leaving the walkthrough leaves nothing of it lit: the last stop's highlight goes with it.
      if (a.stop === null) return s.tour === null ? s : pushView({ ...s, tour: null, peek: false }, { focus: null, highlight: [] });
      const stop = Math.max(0, Math.min(a.stop, s.map.tour.length - 1));
      return pushView({ ...s, tour: stop, selection: emptySel() }, stopView(s.map, stop));
    }
    case 'peek': {
      // Only the panel changes: the latest reply is the one it opens at, but the map isn't moved to it (that's what
      // "Show on the map" is for, and it ends the walkthrough).
      if (!a.open) return { ...s, peek: false };
      const last = s.answers[s.answers.length - 1];
      return last ? { ...s, peek: true, shown: s.shown ?? last.id } : s;
    }
    case 'focus': {
      if (!s.map) return s;
      const kind: keyof Sel | null = s.map.nodes.some((n) => n.id === a.id) ? 'nodes' : s.map.edges.some((e) => e.id === a.id) ? 'edges' : s.map.absences.some((x) => x.id === a.id) ? 'absences' : null;
      if (!kind) return s;
      return pushView({ ...s, tour: null, peek: false, selection: { ...emptySel(), [kind]: [a.id] } }, { focus: a.id, highlight: [a.id] });
    }
    case 'back':
      return s.viewIndex > 0 ? { ...s, viewIndex: s.viewIndex - 1 } : s.viewIndex === 0 ? { ...s, viewIndex: -1 } : s;
    case 'forward':
      return s.viewIndex < s.views.length - 1 ? { ...s, viewIndex: s.viewIndex + 1 } : s;
    case 'show': {
      // Going back to an earlier reply lights up what it was about again.
      const answer = s.answers.find((x) => x.id === a.answerId);
      return pushView({ ...s, shown: a.answerId, tour: null, peek: false }, answer ? answerView(s.map, answer) : null);
    }
    case 'overview':
      return pushView({ ...s, shown: null, tour: null, peek: false, selection: emptySel(), fresh: [] }, { focus: null, highlight: [] });
    case 'layer':
    case 'allLayers': {
      const ids = a.type === 'layer' ? [a.answerId] : layersOf(s).map((l) => l.answerId);
      // Showing one answer's variations of a box hides the others for that box.
      const others = a.type === 'layer' && a.visible ? sameBoxKinds(s.answers, a.answerId) : [];
      const hidden = a.visible ? [...new Set([...s.hidden.filter((id) => !ids.includes(id)), ...others])] : [...new Set([...s.hidden, ...ids])];
      const next = { ...s, hidden };
      return { ...next, selection: keepDrawn(s.selection, visibleMap(next)) };
    }
    case 'fixStatus': {
      const f = s.fixes[a.fixId];
      return f ? { ...s, fixes: { ...s.fixes, [a.fixId]: { ...f, status: a.status, problems: a.problems ?? f.problems } } } : s;
    }
    case 'error':
      return { ...s, error: a.message };
  }
}

/** The selection as the server wants it. */
export const toSelection = (s: Sel): Selection => ({ nodes: s.nodes, edges: s.edges, absences: s.absences, ...(s.areas.length ? { areas: s.areas } : {}) });
