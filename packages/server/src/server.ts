// The local illuminate server: stores maps, runs the map maker and the explainer, applies approved fixes, serves the viewer,
// and streams progress over a WebSocket. Binds to 127.0.0.1 only. Every API call needs the random token from the page
// URL, and requests whose Host or Origin isn't this server are refused (so other sites in the browser can't drive it).
// With `autoStop` it stops itself once no illuminate tab is open and Claude isn't working, so it doesn't linger.
// Each map page tells it what is selected there (kept in memory only), so a question asked in an agent's own chat
// (Codex, see host.ts) can be about what the person is pointing at.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { QUESTION_MAX, capturePaths, check, codeForNotes, codeOf, createRepoReader, openable, openableAreas, readCapture, readCompiled, repoImage, variantsOf, type CheckReport, type CodeMap, type Inside, type OpenableOptions, type VariantCandidates } from '@illuminate/core';
import { holdsMetal, initTreeSitter, isCompiled, isMetal } from '@illuminate/facts';
import { sdkAgent, type Agent, type Progress } from './agent';
import { realCompiler, type Build, type Compiler, type CompileResult } from './compiler';
import { answer, type Answer, type Selection } from './explainer';
import { applyFix, connectAfterFix, undoFix, type AppliedFix, type FixProposal } from './fixes';
import { headCommit } from './git';
import { stillCurrent } from './fresh';
import { askAboutStep } from './step';
import { makeMap, type Status } from './maker';
import { MAP_KINDS, type MapKind } from './kinds';
import { areaInsideQuestion, areaInsideSection, insideQuestion, insideSection } from './prompts';
import { createStore, type MapMeta, type SavedFix, type StoredMap } from './store';

export type JobKind = 'make' | 'ask';
/**
 * Who does the model work, as the page shows it: `name` in "… is working", and where questions are asked. `page`: in
 * the map's own question box. `chat`: in the agent's chat, which then asks illuminate.
 */
export type PageAgent = {
  name: string;
  asks: 'page' | 'chat';
  /** The agent also takes questions in its own chat (Codex), so the page tells illuminate what is selected on it. */
  sharesSelection?: boolean;
  /** Why questions go to the chat, when the person can change it (their Codex is too old to be asked from the page). */
  whyChat?: string;
};
/** What a map page last reported: what is selected on it, and the walkthrough stop on screen. */
export type PageSelection = { selection: Selection; step: string | null; at: number };
/** `inside`: a map being made of the inside of a box or an area on another map (Go inside). */
export type JobState = { kind: JobKind; question: string; progress: string[]; /** When it started (epoch ms), for the page's timer. */ startedAt: number; inside?: { mapId: string; box?: string; area?: string } };
/** Of the boxes (or areas) of a map: which open (`openable` in core), whose inside is drawn (its map), and which are being drawn now. */
export type InsideSet = { open: Record<string, Inside>; made: Record<string, string>; making: Record<string, string> };
/** The boxes of a map that open into a map of their inside, and its areas (`areas`, missing from servers before areas opened). */
export type Insides = InsideSet & {
  areas?: InsideSet;
  /**
   * Boxes whose code looks like it picks between several like things, with what the code calls them (`variantsOf`): the
   * box's bubble offers Show variations. A guess, not a claim: Claude decides when asked. Missing from servers before kinds existed.
   */
  variants?: Record<string, VariantCandidates>;
  /**
   * Maps made from this one, not as its insides: doorways at the map's right edge. `near` names the boxes on this map
   * each starts from or carries on from (from the suggestion it was made from), lit when its doorway is pointed at.
   */
  grown?: { id: string; question: string; title?: string; near?: string[] }[];
};
type LastBuild = { /** Epoch ms. */ at: number } & Partial<CompileResult>;
/**
 * The compiler, for calls the code alone can't settle: the build running now, and how the last one ended (after a
 * restart, only when it was). One build at a time, for the whole repo.
 */
export type CompilerNow = {
  building: { label: string; text: string; /** Epoch ms. */ startedAt: number } | null;
  last: LastBuild | null;
  /** The same for the Metal compiler, which says nothing of the app's own calls, nor the app's build of the shaders'. */
  lastShaders: LastBuild | null;
};
/** What a map's page needs to offer a build: `builds` are what it may ask for. */
export type CompilerState = CompilerNow & { builds: Build[] };
/** Whether an answer changed the map itself (drew on it, put a screen on a box, marked a proposal). */
const drewOnMap = (a: Answer): boolean => !!(a.added.length || a.screens?.length || a.proposed?.length);

export type ServerEvent =
  | { type: 'agent'; agent: PageAgent }
  /** A build the person asked for started, got further, or ended (then every map may check out differently). */
  | ({ type: 'compiler' } & CompilerNow)
  | { type: 'job'; mapId: string; job: JobKind; status: 'started' | 'done' | 'failed'; question: string; error?: string; fromChat?: boolean; /** When it started (epoch ms), on `started`. */ at?: number }
  | { type: 'progress'; mapId: string; job: JobKind; kind: string; text: string }
  | { type: 'map'; mapId: string; meta: MapMeta; map: CodeMap; report: CheckReport; insides?: Insides; compiler?: CompilerState | null }
  /** Which of a map's boxes have an inside drawn, or being drawn, changed. */
  | { type: 'insides'; mapId: string; insides: Insides }
  | { type: 'answer'; mapId: string; answer: Answer }
  /** An answer already sent changed: its offer of a new map was taken up or turned down. */
  | { type: 'answerUpdate'; mapId: string; answer: Answer }
  | { type: 'fix'; mapId: string; fixId: string; status: 'applied' | 'rejected' | 'undone' | 'failed'; problems?: string[]; edgeId?: string | null; closed?: string[] };

export type ServerOptions = {
  /** The repo to map. */
  root: string;
  /** 0 picks a free port. */
  port?: number;
  agent?: Agent;
  model?: string;
  token?: string;
  viewerDir?: string;
  /** How much a box must have inside it to open (`openable` in core); its defaults otherwise. Tests use a small app. */
  openable?: OpenableOptions;
  /** Builds the code when the person asks (default: the toolchain on this machine). */
  compiler?: Compiler;
  /**
   * Stop on its own when nobody is looking: no illuminate tab open and no job running, for `afterLastTabMs` (default 30 s,
   * long enough for a reload) once a tab has connected, or `beforeFirstTabMs` (default 10 min) if none ever has.
   * Off unless set; the CLI turns it on.
   */
  autoStop?: { afterLastTabMs?: number; beforeFirstTabMs?: number };
  /** Called after the server stopped itself: `idle` (autoStop) or `requested` (the page's Stop button). */
  onStop?: (reason: 'idle' | 'requested') => void;
  /** Every event sent to the open tabs, also handed here (the Claude Code channel uses it to know when work is done). */
  onEvent?: (event: ServerEvent) => void;
  /** Who does the model work, for the page (default: Claude, asked on the page). */
  page?: PageAgent;
};
export type IlluminateServer = {
  url: string;
  port: number;
  token: string;
  pageUrl(mapId?: string): string;
  setPageAgent(agent: PageAgent): void;
  startMap(question: string): string;
  /**
   * A question asked in the agent's chat about a map open in the browser: the map named, else the one whose page was
   * used last. It is asked about what is selected on that page, as if typed into the map's question box.
   */
  askFromChat(question: string, mapId?: string | null): { mapId: string; question: string; selected: string[] };
  /** The map whose page last connected or reported its selection, and when. */
  lastSeen(): { mapId: string; at: number } | null;
  /** Whether a map is being made or a question answered right now. */
  working(): boolean;
  close(): Promise<void>;
};

/** The built viewer: next to this file in the published package (`viewer/`), or the viewer workspace's `dist/` here. */
const DEFAULT_VIEWER = [new URL('../viewer/', import.meta.url), new URL('../../viewer/dist/', import.meta.url)]
  .map((u) => fileURLToPath(u))
  .find((dir) => fs.existsSync(path.join(dir, 'index.html'))) ?? fileURLToPath(new URL('../../viewer/dist/', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json',
};
const MAX_BODY = 1_000_000;
/** WebSocket close code that tells open tabs illuminate stopped on purpose, so they say so instead of reconnecting. */
export const STOPPED_CLOSE_CODE = 4000;

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export async function startServer(o: ServerOptions): Promise<IlluminateServer> {
  const root = fs.realpathSync(o.root);
  // A saved map is checked as soon as it is opened, which can be before anything was mapped (and loaded them) here.
  await initTreeSitter().catch((err: unknown) => console.error(`Only TypeScript and JavaScript files can be read: ${err instanceof Error ? err.message : String(err)}`));
  const agent = o.agent ?? sdkAgent;
  const token = o.token ?? crypto.randomBytes(18).toString('base64url');
  const viewerDir = o.viewerDir ?? DEFAULT_VIEWER;
  const store = createStore(root);
  const jobs = new Map<string, JobState>();
  const failures = new Map<string, { question: string; error: string }>();
  // Answers and where each fix stands are saved with the map. Undo works from what is
  // kept here, so after a restart an applied fix shows as applied, without Undo. (The copy applyFix leaves on disk is
  // for putting files back by hand.)
  const applied = new Map<string, { mapId: string; applied: AppliedFix; mapBefore: CodeMap }>();
  /** The proposal behind a fix that is still waiting for approval, or null. */
  const pending = (stored: StoredMap, fixId: string): FixProposal | null =>
    stored.fixes?.[fixId]?.status === 'proposed' ? (stored.answers ?? []).find((a) => a.fix?.id === fixId)?.fix ?? null : null;
  const withFix = (stored: StoredMap, fixId: string, state: SavedFix): Record<string, SavedFix> => ({ ...stored.fixes, [fixId]: state });
  /** Where each fix on a map stands (fixes not listed were rejected), so a reloaded page shows Approve or Undo. */
  type FixStatus = { status: 'proposed' | 'applied'; edgeId?: string | null; closed?: string[]; undoable?: boolean };
  const fixStates = (stored: StoredMap): Record<string, FixStatus> => {
    const out: Record<string, FixStatus> = {};
    for (const [id, f] of Object.entries(stored.fixes ?? {})) {
      if (f.status === 'proposed') out[id] = { status: 'proposed' };
      if (f.status === 'applied') out[id] = { status: 'applied', edgeId: f.edgeId ?? null, closed: f.closed ?? [], undoable: applied.get(id)?.mapId === stored.meta.id };
    }
    return out;
  };
  const clients = new Set<WebSocket>();
  let port = 0;
  const initialPage: PageAgent = o.page ?? { name: 'Claude', asks: 'page' };
  let page = initialPage;
  const busy = `${page.name} is still working on this map. Try again when it finishes.`;
  const selections = new Map<string, PageSelection>();
  let seen: { mapId: string; at: number } | null = null;
  const sawPage = (mapId: string) => {
    seen = { mapId, at: Date.now() };
  };

  const compiler = o.compiler ?? realCompiler;
  /** The build running now: only ever one the person started, and Stop on the page or closing illuminate ends it. */
  let build: { now: NonNullable<CompilerNow['building']>; stop: AbortController; done: Promise<void> } | null = null;
  const ended: Pick<CompilerNow, 'last' | 'lastShaders'> = { last: null, lastShaders: null };

  // ---------------------------------------------------------------- stopping
  let closing: Promise<void> | null = null;
  let visited = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** (Re)start the countdown to stopping, if nothing is keeping the server busy. */
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    if (!o.autoStop || closing || clients.size || jobs.size || build) return;
    const ms = visited ? (o.autoStop.afterLastTabMs ?? 30_000) : (o.autoStop.beforeFirstTabMs ?? 600_000);
    idleTimer = setTimeout(() => {
      if (!clients.size && !jobs.size && !build) void stopSelf('idle');
    }, ms);
  };
  const endJob = (mapId: string) => {
    jobs.delete(mapId);
    armIdle();
  };

  const broadcast = (event: ServerEvent) => {
    o.onEvent?.(event);
    const data = JSON.stringify(event);
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data);
  };
  const progress = (mapId: string, job: JobKind) => (p: Progress | Status) => {
    jobs.get(mapId)?.progress.push(p.text);
    broadcast({ type: 'progress', mapId, job, kind: p.kind, text: p.text });
  };
  /**
   * Which boxes and areas of a saved map open, and which insides are drawn or being drawn (a box or area no longer on
   * the map has none).
   */
  const insidesOf = (stored: StoredMap): Insides => {
    const id = stored.meta.id;
    const boxes = new Set(stored.map.nodes.map((n) => n.id));
    const areas = new Set(stored.map.areas.map((a) => a.id));
    const made: Record<string, string> = {};
    const areaMade: Record<string, string> = {};
    const grown: NonNullable<Insides['grown']> = [];
    for (const meta of store.list()) {
      if (meta.parent?.mapId !== id) continue;
      const near = (meta.parent.near ?? []).map((n) => n.id).filter((n) => boxes.has(n));
      if (!meta.parent.box && !meta.parent.area) grown.push({ id: meta.id, question: meta.question, ...(meta.parent.title ? { title: meta.parent.title } : {}), ...(near.length ? { near } : {}) });
      const box = meta.parent.box?.id;
      const area = meta.parent.area?.id;
      if (box && boxes.has(box) && !made[box]) made[box] = meta.id;
      if (area && areas.has(area) && !areaMade[area]) areaMade[area] = meta.id;
    }
    const making: Record<string, string> = {};
    const areaMaking: Record<string, string> = {};
    for (const [jobId, j] of jobs) {
      if (j.inside?.mapId !== id) continue;
      if (j.inside.box && boxes.has(j.inside.box)) making[j.inside.box] = jobId;
      if (j.inside.area && areas.has(j.inside.area)) areaMaking[j.inside.area] = jobId;
    }
    return { open: openable(stored.map, root, o.openable), made, making, areas: { open: openableAreas(stored.map, root, o.openable), made: areaMade, making: areaMaking }, variants: variantsOf(stored.map, root, o.openable), grown };
  };
  const tellInsides = (mapId: string) => {
    const stored = store.get(mapId);
    if (stored) broadcast({ type: 'insides', mapId, insides: insidesOf(stored) });
  };
  const publishMap = (stored: StoredMap) => {
    const report = check(stored.map, root);
    broadcast({ type: 'map', mapId: stored.meta.id, meta: stored.meta, map: stored.map, report, insides: insidesOf(stored), compiler: compilerFor(stored.map) });
    return report;
  };
  const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const compilerNow = (): CompilerNow => {
    const saved = ended.last && ended.lastShaders ? null : readCompiled(root);
    const from = (said: object | undefined) => (saved && Object.keys(said ?? {}).length ? { at: Date.parse(saved.builtAt) } : null);
    return { building: build?.now ?? null, last: ended.last ?? from(saved?.files), lastShaders: ended.lastShaders ?? from(saved?.shaders) };
  };
  /** What can be built here: looked up as the server starts, and again whenever a map is opened. */
  let builds: Build[] = [];
  const findBuilds = async () => (builds = await compiler.builds(root).catch(() => []));
  void findBuilds();
  /** Null for a map without code a compiler here can read, or where nothing can be built. */
  function compilerFor(map: CodeMap): CompilerState | null {
    const cited = map.edges.flatMap((e) => e.evidence.map((x) => x.file).filter(isCompiled));
    const repo = createRepoReader(root);
    const inMetal = cited.some((f) => isMetal(f) || holdsMetal(repo.text(f) ?? ''));
    const offered = builds.filter((b) => (b.metal ? inMetal : !(b.cOnly && cited.every((f) => f.endsWith('.swift') || isMetal(f)))));
    return cited.length && offered.length ? { ...compilerNow(), builds: offered } : null;
  }
  /** Builds what the person said yes to. The pages check their maps again when it ends (`recheck`). */
  function startBuild(what: Build) {
    if (build) throw new HttpError(409, 'A build is already running.');
    const stop = new AbortController();
    const now = { label: what.label, text: 'Starting the build', startedAt: Date.now() };
    const tell = () => broadcast({ type: 'compiler', ...compilerNow() });
    const kind = what.metal ? 'lastShaders' : 'last';
    const done = (async () => {
      try {
        const r = await compiler.compile(root, what, {
          signal: stop.signal,
          onProgress: (text) => {
            if (!build || build.now.text === text) return;
            build.now = { ...build.now, text };
            tell();
          },
        });
        ended[kind] = { at: Date.now(), ...r };
      } catch (err) {
        // One the person stopped didn't fail: things are as they were.
        if (!stop.signal.aborted) ended[kind] = { at: Date.now(), error: errorText(err) };
      }
      build = null;
      tell();
      armIdle();
    })();
    build = { now, stop, done };
    tell();
  }

  function startMap(question: string, parent: MapMeta['parent'] = null, inside?: readonly string[], kind: MapKind | null = null): string {
    const q = question.trim();
    if (!q) throw new HttpError(400, 'Ask a question to map.');
    // A map holds a question of up to QUESTION_MAX characters; a longer one would only fail once the map is drawn.
    if (q.length > QUESTION_MAX) throw new HttpError(400, `That question is ${q.length} characters long. Ask it in ${QUESTION_MAX} or fewer.`);
    const id = store.newId(q, new Set([...jobs.keys(), ...failures.keys()]));
    const inOf = parent?.box ? { mapId: parent.mapId, box: parent.box.id } : parent?.area ? { mapId: parent.mapId, area: parent.area.id } : null;
    jobs.set(id, { kind: 'make', question: q, progress: [], startedAt: Date.now(), ...(inOf ? { inside: inOf } : {}) });
    broadcast({ type: 'job', mapId: id, job: 'make', status: 'started', question: q, at: jobs.get(id)!.startedAt });
    // The map it is the inside of hears that its box or area is being drawn, and again once it's drawn or failed (and
    // any map it grew out of, so its boxes or its edge link to it).
    const outer = inOf ? inOf.mapId : parent?.mapId ?? null;
    if (outer) tellInsides(outer);
    void (async () => {
      try {
        const r = await makeMap({ root, question: q, agent, model: o.model, agentName: page.name, onProgress: progress(id, 'make'), ...(inside?.length ? { inside } : {}), kind });
        const now = new Date().toISOString();
        const stored: StoredMap = {
          meta: { id, question: q, createdAt: now, updatedAt: now, commit: headCommit(root), makerSession: r.sessionId, explainerSession: null, cost: r.cost, parent },
          map: r.map,
        };
        store.save(stored);
        endJob(id);
        publishMap(stored);
        broadcast({ type: 'job', mapId: id, job: 'make', status: 'done', question: q });
        if (outer) tellInsides(outer);
      } catch (err) {
        endJob(id);
        failures.set(id, { question: q, error: errorText(err) });
        broadcast({ type: 'job', mapId: id, job: 'make', status: 'failed', question: q, error: errorText(err) });
        if (outer) tellInsides(outer);
      }
    })();
    return id;
  }

  function startAsk(mapId: string, question: string, selection: Selection, opts: { wordsOnly?: boolean; fromChat?: boolean; expand?: 'kinds' } = {}) {
    const stored = store.get(mapId);
    if (!stored) throw new HttpError(404, 'No such map.');
    if (jobs.has(mapId)) throw new HttpError(409, busy);
    const q = question.trim();
    if (!q) throw new HttpError(400, 'Ask a question.');
    jobs.set(mapId, { kind: 'ask', question: q, progress: [], startedAt: Date.now() });
    broadcast({ type: 'job', mapId, job: 'ask', status: 'started', question: q, at: jobs.get(mapId)!.startedAt });
    void (async () => {
      try {
        // The conversation so far (the last few turns), so a follow-up can lean on what was just said.
        const earlier = (stored.answers ?? [])
          .map((a) => ({ question: a.question, concept: a.concept || (a.offer ? `(A different part of the app: offered a map for "${a.offer.question}".)` : '') }))
          .filter((a) => a.concept)
          .slice(-6);
        const otherMaps = store.list().filter((m) => m.id !== mapId).slice(0, 30).map((m) => ({ id: m.id, question: m.question }));
        const r = await answer({
          root, map: stored.map, selection, question: q, agent, session: stored.meta.explainerSession, model: o.model,
          earlier, otherMaps, wordsOnly: opts.wordsOnly, ...(opts.expand ? { expand: opts.expand } : {}), onProgress: progress(mapId, 'ask'), ...(o.openable ? { openable: o.openable } : {}),
        });
        // A saved map Claude says covers it is offered only while it is still current (fresh.ts); otherwise the
        // suggestion is a new map, which it already describes.
        const covers = r.answer.offer?.existing;
        if (covers) {
          const saved = store.get(covers.id);
          if (!saved || !stillCurrent(root, saved)) r.answer.offer = { ...r.answer.offer!, existing: null };
        }
        const latest = store.get(mapId) ?? stored;
        const next: StoredMap = {
          ...latest,
          meta: { ...latest.meta, explainerSession: r.sessionId, cost: latest.meta.cost + r.answer.cost, updatedAt: new Date().toISOString() },
          map: drewOnMap(r.answer) ? r.map : latest.map,
          answers: [...(latest.answers ?? []), r.answer],
          fixes: r.answer.fix ? withFix(latest, r.answer.fix.id, { status: 'proposed' }) : latest.fixes,
        };
        store.save(next);
        endJob(mapId);
        if (drewOnMap(r.answer)) publishMap(next);
        broadcast({ type: 'answer', mapId, answer: r.answer });
        broadcast({ type: 'job', mapId, job: 'ask', status: 'done', question: q, fromChat: opts.fromChat });
      } catch (err) {
        endJob(mapId);
        broadcast({ type: 'job', mapId, job: 'ask', status: 'failed', question: q, error: errorText(err) });
      }
    })();
  }

  function askFromChat(question: string, named?: string | null) {
    const mapId = named ?? seen?.mapId ?? null;
    const stored = mapId ? store.get(mapId) : null;
    if (!mapId || !stored) throw new HttpError(404, named ? `There is no map "${named}" in this repo.` : 'No illuminate map has been open in the browser yet.');
    const got = selections.get(mapId);
    const selection = got?.selection ?? {};
    const map = stored.map;
    const name = (id: string): string => {
      const node = map.nodes.find((n) => n.id === id);
      if (node) return node.name;
      const edge = map.edges.find((e) => e.id === id);
      if (edge) return `${name(edge.from)} → ${name(edge.to)}`;
      return map.absences.find((a) => a.id === id)?.claim ?? id;
    };
    const picked = [...(selection.nodes ?? []), ...(selection.edges ?? []), ...(selection.absences ?? [])];
    // Like the page's own box: a walkthrough stop on screen, with nothing picked, is what the question is about.
    const q = got?.step && !picked.length && question.trim() ? askAboutStep(got.step, question.trim()) : question;
    startAsk(mapId, q, selection, { fromChat: true });
    return { mapId, question: q.trim(), selected: picked.map(name) };
  }

  /**
   * Their answer to "this looks like a different part of the app": `map` starts a new map for the question (linked back
   * to this one), `words` answers it from the code without drawing anything here.
   */
  function takeOffer(mapId: string, answerId: string, choice: 'map' | 'words' | null): { id?: string; ok: true } {
    if (!choice) throw new HttpError(400, 'Choose a new map or an answer in words.');
    const stored = store.get(mapId);
    const a = stored?.answers?.find((x) => x.id === answerId);
    if (!stored || !a?.offer || a.offer.status !== 'pending') throw new HttpError(404, 'No such question waiting for a choice.');
    if (choice === 'words' && jobs.has(mapId)) throw new HttpError(409, busy);
    const near = (a.offer.near ?? []).flatMap((id) => {
      const n = stored.map.nodes.find((x) => x.id === id);
      return n ? [{ id, name: n.name }] : [];
    });
    const newId = choice === 'map' ? startMap(a.offer.question, { mapId, question: stored.map.question, ...(near.length ? { near, ...(a.offer.title ? { title: a.offer.title } : {}) } : {}) }, undefined, a.kind ?? null) : null;
    const updated: Answer = { ...a, offer: { ...a.offer, status: choice === 'map' ? 'mapped' : 'answered', mapId: newId } };
    store.save({ ...stored, answers: (stored.answers ?? []).map((x) => (x.id === answerId ? updated : x)) });
    broadcast({ type: 'answerUpdate', mapId, answer: updated });
    if (choice === 'words') startAsk(mapId, a.question, {}, { wordsOnly: true });
    return newId ? { id: newId, ok: true } : { ok: true };
  }

  function approveFix(mapId: string, fixId: string) {
    const stored = store.get(mapId);
    const proposal = stored && pending(stored, fixId);
    if (!stored || !proposal) throw new HttpError(404, 'No such fix waiting for approval.');
    if (jobs.has(mapId)) throw new HttpError(409, busy);
    const r = applyFix(root, proposal);
    if (!r.ok) {
      broadcast({ type: 'fix', mapId, fixId, status: 'failed', problems: r.problems });
      throw new HttpError(409, 'The fix could not be applied.', { problems: r.problems });
    }
    const c = connectAfterFix(root, stored.map, proposal);
    applied.set(fixId, { mapId, applied: r.applied, mapBefore: stored.map });
    const next: StoredMap = {
      ...stored,
      meta: { ...stored.meta, updatedAt: new Date().toISOString() },
      map: c.map,
      fixes: withFix(stored, fixId, { status: 'applied', edgeId: c.edgeId, closed: c.closed }),
    };
    store.save(next);
    const report = publishMap(next);
    broadcast({ type: 'fix', mapId, fixId, status: 'applied', edgeId: c.edgeId, closed: c.closed });
    return { edgeId: c.edgeId, closed: c.closed, files: r.applied.written.map((w) => w.file), summary: report.summary };
  }

  function undo(mapId: string, fixId: string) {
    const a = applied.get(fixId);
    if (!a || a.mapId !== mapId) throw new HttpError(404, 'No applied fix to undo.');
    const r = undoFix(root, a.applied);
    if (!r.ok) throw new HttpError(409, 'The fix could not be undone.', { problems: r.problems });
    applied.delete(fixId);
    const stored = store.get(mapId);
    if (stored) {
      const next: StoredMap = {
        ...stored,
        meta: { ...stored.meta, updatedAt: new Date().toISOString() },
        map: a.mapBefore,
        fixes: withFix(stored, fixId, { status: 'proposed' }),
      };
      store.save(next);
      publishMap(next);
    }
    broadcast({ type: 'fix', mapId, fixId, status: 'undone' });
  }

  // ---------------------------------------------------------------- HTTP

  const hosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const hostOk = (req: http.IncomingMessage) => hosts().has(req.headers.host ?? '');
  const originOk = (req: http.IncomingMessage) => !req.headers.origin || [...hosts()].some((h) => req.headers.origin === `http://${h}`);
  const tokenOk = (given: unknown) => typeof given === 'string' && given.length === token.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: http.IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) reject(new HttpError(413, 'Request too large.'));
        else chunks.push(c);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
        } catch {
          reject(new HttpError(400, 'Request body must be JSON.'));
        }
      });
      req.on('error', reject);
    });
  const asSelection = (v: unknown): Selection => {
    const s = (v ?? {}) as Record<string, unknown>;
    const ids = (x: unknown) => (Array.isArray(x) ? x.filter((i): i is string => typeof i === 'string').slice(0, 30) : []);
    return { nodes: ids(s.nodes), edges: ids(s.edges), absences: ids(s.absences), areas: ids(s.areas) };
  };
  /** A kind of map named in a request body, or null. */
  const asKind = (v: unknown): MapKind | null => (MAP_KINDS as readonly unknown[]).includes(v) ? (v as MapKind) : null;

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // after "api"
    const m = req.method ?? 'GET';
    if (parts[0] === 'stop' && parts.length === 1 && m === 'POST') {
      if (jobs.size) throw new HttpError(409, `${page.name} is still working on a map. Stop illuminate once it finishes, so the map gets saved.`);
      res.on('finish', () => void stopSelf('requested'));
      return json(res, 200, { ok: true });
    }
    // A build runs the project's own code, so it starts only here, from the person's click on the page, and only as one
    // of the builds the page showed them. Agents get no tool for it.
    if (parts[0] === 'compiler' && parts.length === 1 && m === 'POST') {
      const body = await readBody(req);
      const what = (await findBuilds()).find((b) => b.path === body.path && b.scheme === (body.scheme ?? undefined));
      if (!what) throw new HttpError(400, 'There is no such project or scheme here.');
      startBuild(what);
      return json(res, 202, { ok: true });
    }
    if (parts[0] === 'compiler' && parts.length === 1 && m === 'DELETE') {
      const running = build;
      running?.stop.abort();
      await running?.done;
      return json(res, 200, { ok: true });
    }
    if (parts[0] === 'screens' && parts.length === 2 && m === 'GET') {
      const id = (parts[1] ?? '').replace(/\.png$/, '');
      const got = readCapture(root, id);
      if (!got.ok) throw new HttpError(404, 'No such capture.');
      return sendFile(res, capturePaths(root, id).image, 'image/png');
    }
    if (parts[0] === 'repo-image' && parts.length === 1 && m === 'GET') {
      const img = repoImage(root, url.searchParams.get('file') ?? '');
      if (!img.ok) throw new HttpError(404, 'No such image.');
      return sendFile(res, img.path, img.type);
    }
    if (parts[0] !== 'maps') throw new HttpError(404, 'Not found.');
    const mapId = parts[1];
    if (!mapId) {
      if (m === 'GET') {
        const active = [...jobs].filter(([, j]) => j.kind === 'make').map(([id, j]) => ({ id, question: j.question }));
        return json(res, 200, { repo: path.basename(root), maps: store.list(), making: active, agent: page });
      }
      if (m === 'POST') {
        const body = await readBody(req);
        const from = typeof body.parent === 'string' && /^[a-z0-9-]{1,80}$/.test(body.parent) ? store.get(body.parent) : null;
        return json(res, 202, { id: startMap(String(body.question ?? ''), from ? { mapId: from.meta.id, question: from.map.question } : null) });
      }
    }
    if (mapId && !/^[a-z0-9-]{1,80}$/.test(mapId)) throw new HttpError(404, 'No such map.');
    if (mapId && parts.length === 2 && m === 'GET') {
      const stored = store.get(mapId);
      const job = jobs.get(mapId) ?? null;
      if (!stored) {
        // The page also learns who asks here while the map is still being made, or it shows the wrong question box.
        if (job || failures.has(mapId)) return json(res, 200, { meta: null, map: null, report: null, job, failure: failures.get(mapId) ?? null, answers: [], agent: page });
        throw new HttpError(404, 'No such map.');
      }
      await findBuilds();
      return json(res, 200, { ...stored, report: check(stored.map, root), insides: insidesOf(stored), job, failure: null, answers: stored.answers ?? [], fixes: fixStates(stored), agent: page, compiler: compilerFor(stored.map) });
    }
    // Go inside a box or an area: the map of its inside, made now unless it's drawn or being drawn already (then it is
    // that one, whatever was asked). Only what the code finds has enough inside it opens (`openable` in core). The
    // question is theirs when they typed one, else written from the box; the kind of map is theirs to choose.
    if (mapId && parts[2] === 'inside' && parts.length === 3 && m === 'POST') {
      const stored = store.get(mapId);
      if (!stored) throw new HttpError(404, 'No such map.');
      const body = await readBody(req);
      const asked = typeof body.question === 'string' ? body.question.trim() : '';
      const kind = asKind(body.kind);
      const insides = insidesOf(stored);
      if (typeof body.area === 'string' && body.area) {
        const area = stored.map.areas.find((a) => a.id === body.area);
        if (!area) throw new HttpError(400, 'There is no such area on this map.');
        const set = insides.areas!;
        if (set.made[area.id]) return json(res, 200, { id: set.made[area.id] });
        if (set.making[area.id]) return json(res, 202, { id: set.making[area.id] });
        const open = set.open[area.id];
        if (!open) throw new HttpError(400, `There isn't enough in "${area.label}" to draw a map of it.`);
        const parent = { mapId, question: stored.map.question, area: { id: area.id, name: area.label } };
        return json(res, 202, { id: startMap(asked || areaInsideQuestion(stored.map, area.id), parent, areaInsideSection(stored.map, area.id, open.functions), kind) });
      }
      const box = String(body.box ?? '');
      const node = stored.map.nodes.find((n) => n.id === box);
      if (!node) throw new HttpError(400, 'There is no such box on this map.');
      if (insides.made[box]) return json(res, 200, { id: insides.made[box] });
      if (insides.making[box]) return json(res, 202, { id: insides.making[box] });
      const open = insides.open[box];
      if (!open) throw new HttpError(400, `There isn't enough inside "${node.name}" to draw a map of it.`);
      const parent = { mapId, question: stored.map.question, box: { id: box, name: node.name } };
      return json(res, 202, { id: startMap(asked || insideQuestion(stored.map, box), parent, insideSection(stored.map, box, open.functions), kind) });
    }
    // The code behind a box or arrow, or behind the notes on an answer: read and checked now, never stored.
    if (mapId && parts[2] === 'code' && parts.length === 3 && m === 'GET') {
      const stored = store.get(mapId);
      const view = stored && codeOf(stored.map, root, url.searchParams.get('item') ?? '', url.searchParams.get('when') === 'before' ? 'before' : 'now');
      if (!view) throw new HttpError(404, 'No code to show for that.');
      return json(res, 200, { ...view, root: root });
    }
    if (mapId && parts[2] === 'answers' && parts[3] && parts[4] === 'code' && m === 'GET') {
      const notes = store.get(mapId)?.answers?.find((a) => a.id === parts[3])?.notes;
      if (!notes?.length) throw new HttpError(404, 'No code to show for that.');
      return json(res, 200, { ...codeForNotes(root, notes), root: root });
    }
    if (mapId && parts[2] === 'answers' && parts[3] && parts[4] === 'offer' && m === 'POST') {
      const body = await readBody(req);
      return json(res, 200, takeOffer(mapId, parts[3], body.choice === 'map' ? 'map' : body.choice === 'words' ? 'words' : null));
    }
    // What is selected on a map's page, so a question asked in the agent's chat is about it. Memory only.
    if (mapId && parts[2] === 'selection' && parts.length === 3 && m === 'PUT') {
      if (!store.get(mapId)) throw new HttpError(404, 'No such map.');
      const body = await readBody(req);
      const step = typeof body.step === 'string' && body.step.trim() ? body.step.trim().slice(0, 200) : null;
      selections.set(mapId, { selection: asSelection(body.selection), step, at: Date.now() });
      sawPage(mapId);
      return json(res, 200, { ok: true });
    }
    if (mapId && parts[2] === 'ask' && m === 'POST') {
      const body = await readBody(req);
      startAsk(mapId, String(body.question ?? ''), asSelection(body.selection), body.expand === 'kinds' ? { expand: 'kinds' } : {});
      return json(res, 202, { ok: true });
    }
    if (mapId && parts[2] === 'recheck' && m === 'POST') {
      const stored = store.get(mapId);
      if (!stored) throw new HttpError(404, 'No such map.');
      return json(res, 200, { report: publishMap(stored) });
    }
    if (mapId && parts[2] === 'fixes' && parts[3] && m === 'POST') {
      const fixId = parts[3];
      if (parts[4] === 'approve') return json(res, 200, approveFix(mapId, fixId));
      if (parts[4] === 'undo') { undo(mapId, fixId); return json(res, 200, { ok: true }); }
      if (parts[4] === 'reject') {
        const stored = store.get(mapId);
        if (!stored || !pending(stored, fixId)) throw new HttpError(404, 'No such fix waiting for approval.');
        store.save({ ...stored, fixes: withFix(stored, fixId, { status: 'rejected' }) });
        broadcast({ type: 'fix', mapId, fixId, status: 'rejected' });
        return json(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, 'Not found.');
  }

  /** A picture from the repo. Never run as a page: no sniffing, and no scripts even if an SVG is opened directly. */
  function sendFile(res: http.ServerResponse, file: string, type: string) {
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
    fs.createReadStream(file).pipe(res);
  }

  function serveStatic(res: http.ServerResponse, pathname: string) {
    const index = path.join(viewerDir, 'index.html');
    if (!fs.existsSync(index)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><meta charset="utf-8"><title>illuminate</title><p style="font:16px system-ui;margin:40px">The viewer isn\'t built yet. Run <code>npm run build</code> in the illuminate repo, then reload.</p>');
    }
    const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
    const file = path.resolve(viewerDir, rel);
    const inside = file.startsWith(path.resolve(viewerDir) + path.sep);
    const target = inside && rel.startsWith('assets/') && fs.existsSync(file) && fs.statSync(file).isFile() ? file : index;
    res.writeHead(200, {
      'content-type': TYPES[path.extname(target)] ?? 'application/octet-stream',
      'cache-control': target === index ? 'no-store' : 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      ...(target === index ? { 'content-security-policy': "default-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'" } : {}),
    });
    fs.createReadStream(target).pipe(res);
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!hostOk(req)) throw new HttpError(403, 'Wrong host.');
        if (url.pathname.startsWith('/api/')) {
          // Pictures are loaded by <img>, which can't send a header, so these two read-only routes also take the token in the URL.
          const picture = req.method === 'GET' && /^\/api\/(screens|repo-image)(\/|$)/.test(url.pathname) && tokenOk(url.searchParams.get('t'));
          if (!picture && !tokenOk(req.headers['x-illuminate-token'])) throw new HttpError(401, 'Missing or wrong token. Open illuminate from the link it printed.');
          if (req.method !== 'GET' && !originOk(req)) throw new HttpError(403, 'Wrong origin.');
          return await api(req, res, url);
        }
        if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
        return serveStatic(res, url.pathname);
      } catch (err) {
        if (err instanceof HttpError) return json(res, err.status, { error: err.message, ...err.extra });
        return json(res, 500, { error: errorText(err) });
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws' || !hostOk(req) || !originOk(req) || !tokenOk(url.searchParams.get('t'))) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    // A map's page names its map when it connects, so the agent's chat knows which map is open.
    const onMap = url.searchParams.get('m');
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (closing) return ws.close(STOPPED_CLOSE_CODE, 'illuminate stopped');
      if (onMap && /^[a-z0-9-]{1,80}$/.test(onMap) && store.get(onMap)) sawPage(onMap);
      clients.add(ws);
      if (page !== initialPage) ws.send(JSON.stringify({ type: 'agent', agent: page }));
      visited = true;
      armIdle();
      ws.on('close', () => {
        clients.delete(ws);
        armIdle();
      });
    });
  });

  // Try the next few ports when the preferred one is taken, then any free port.
  await new Promise<void>((resolve, reject) => {
    let tries = 0;
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && o.port) {
        tries++;
        server.listen(tries <= 10 ? o.port + tries : 0, '127.0.0.1');
      } else {
        server.off('error', onError);
        reject(err);
      }
    };
    server.on('error', onError);
    server.listen(o.port ?? 0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;

  /** Tell open tabs illuminate stopped (they show that instead of reconnecting), then shut down. Safe to call twice. */
  const close = () =>
    (closing ??= (async () => {
      if (idleTimer) clearTimeout(idleTimer);
      build?.stop.abort();
      await build?.done;
      const goodbyes = [...clients].map((ws) => new Promise<void>((r) => {
        ws.once('close', () => r());
        ws.close(STOPPED_CLOSE_CODE, 'illuminate stopped');
      }));
      await Promise.race([Promise.all(goodbyes), new Promise((r) => setTimeout(r, 500))]);
      for (const ws of clients) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    })());
  async function stopSelf(reason: 'idle' | 'requested') {
    if (closing) return;
    await close();
    o.onStop?.(reason);
  }
  armIdle();

  return {
    url,
    port,
    token,
    pageUrl: (mapId?: string) => `${url}/${mapId ? `m/${mapId}` : ''}?t=${token}`,
    setPageAgent(agent) {
      page = agent;
      broadcast({ type: 'agent', agent });
    },
    startMap: (question: string) => {
      // From the agent's chat: a map for a suggestion still waiting under an answer (Codex asks the person in the chat,
      // then starts it) is that suggestion taken up, so it is linked back like one taken on the page.
      const q = question.trim().toLowerCase();
      for (const meta of store.list()) {
        const a = [...(store.get(meta.id)?.answers ?? [])].reverse().find((x) => x.offer?.status === 'pending' && x.offer.question.trim().toLowerCase() === q);
        if (a) return takeOffer(meta.id, a.id, 'map').id!;
      }
      return startMap(question);
    },
    askFromChat,
    lastSeen: () => seen,
    working: () => jobs.size > 0,
    close,
  };
}
