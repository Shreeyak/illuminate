// Talking to the local illuminate server. The token comes from the link illuminate printed (`?t=…`) and goes on every call.
import type { Answer, CheckReport, CodeMap, CodeView, CompilerState, Insides, MapKind, MapMeta, PageAgent, Selection, ServerEvent, SwiftBuild } from './types';

function readToken(): string {
  const fromUrl = new URLSearchParams(location.search).get('t');
  try {
    if (fromUrl) sessionStorage.setItem('illuminate-token', fromUrl);
    return fromUrl ?? sessionStorage.getItem('illuminate-token') ?? '';
  } catch {
    return fromUrl ?? '';
  }
}

export const token = readToken();
export const pageUrl = (mapId?: string) => `/${mapId ? `m/${encodeURIComponent(mapId)}` : ''}?t=${encodeURIComponent(token)}`;

/** Where a confirmed screen's picture is served. <img> can't send the token header, so it goes in the URL. */
export const screenUrl = (show: { kind: 'capture'; capture: string } | { kind: 'image'; file: string }) =>
  show.kind === 'capture'
    ? `/api/screens/${encodeURIComponent(show.capture)}.png?t=${encodeURIComponent(token)}`
    : `/api/repo-image?file=${encodeURIComponent(show.file)}&t=${encodeURIComponent(token)}`;

export class ApiError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'x-illuminate-token': token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; problems?: string[] };
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status})`, data.problems ?? []);
  return data as T;
}

export type JobInfo = { kind: 'make' | 'ask'; question: string; progress: string[]; /** When it started (epoch ms; missing from older servers). */ startedAt?: number };
export type MapPayload = {
  meta: MapMeta | null;
  map: CodeMap | null;
  report: CheckReport | null;
  job: JobInfo | null;
  failure: { question: string; error: string } | null;
  answers: Answer[];
  /** Fixes that are waiting for approval or applied; any other fix was rejected. */
  fixes?: Record<string, { status: 'proposed' | 'applied'; edgeId?: string | null; closed?: string[]; undoable?: boolean }>;
  /** Who does the model work, and where questions are asked (missing from an older server: Claude, on the page). */
  agent?: PageAgent;
  /** Which boxes open into a map of their inside, and which insides are drawn or being drawn (missing from an older server). */
  insides?: Insides;
  /** What could be built to ask the Swift compiler about this map's calls (null or missing: nothing). */
  compiler?: CompilerState | null;
};

export const api = {
  list: () => call<{ repo: string; maps: MapMeta[]; making: { id: string; question: string }[]; agent?: PageAgent }>('GET', '/api/maps'),
  get: (id: string) => call<MapPayload>('GET', `/api/maps/${encodeURIComponent(id)}`),
  /** `parent`: the map whose question this new map grew out of. */
  make: (question: string, parent?: string) => call<{ id: string }>('POST', '/api/maps', { question, parent }),
  /** Go inside a box: the map of its inside, made now unless it is drawn or being drawn already. */
  /** Draw (or find) the map inside a box or an area: their question, if they typed one, and the kind of map they chose. */
  inside: (id: string, what: { box?: string; area?: string; question?: string; kind?: MapKind }) => call<{ id: string }>('POST', `/api/maps/${encodeURIComponent(id)}/inside`, what),
  /** Their choice for a question about a different part of the app: a new map, or an answer in words. */
  offer: (id: string, answerId: string, choice: 'map' | 'words') =>
    call<{ id?: string; ok: true }>('POST', `/api/maps/${encodeURIComponent(id)}/answers/${encodeURIComponent(answerId)}/offer`, { choice }),
  /** What is selected on this page and the walkthrough stop on screen, for questions asked in the agent's chat. */
  selection: (id: string, selection: Selection, step: string | null) => call<{ ok: true }>('PUT', `/api/maps/${encodeURIComponent(id)}/selection`, { selection, step }),
  /** `expand: 'kinds'`: asked with a box's Kinds pill, so Claude shows its kinds in the form that reads best. */
  ask: (id: string, question: string, selection: Selection, expand?: 'kinds') => call<{ ok: true }>('POST', `/api/maps/${encodeURIComponent(id)}/ask`, { question, selection, ...(expand ? { expand } : {}) }),
  approve: (id: string, fixId: string) =>
    call<{ edgeId: string | null; closed: string[]; files: string[] }>('POST', `/api/maps/${encodeURIComponent(id)}/fixes/${encodeURIComponent(fixId)}/approve`),
  reject: (id: string, fixId: string) => call<{ ok: true }>('POST', `/api/maps/${encodeURIComponent(id)}/fixes/${encodeURIComponent(fixId)}/reject`),
  undo: (id: string, fixId: string) => call<{ ok: true }>('POST', `/api/maps/${encodeURIComponent(id)}/fixes/${encodeURIComponent(fixId)}/undo`),
  /** The code behind a box or arrow, as it is now or (on a map of a change) as it was. `root` is the repo's folder, for editor links. */
  code: (id: string, item: string, when: 'now' | 'before' = 'now') =>
    call<CodeView & { root: string }>('GET', `/api/maps/${encodeURIComponent(id)}/code?item=${encodeURIComponent(item)}${when === 'before' ? '&when=before' : ''}`),
  /** The code an answer's notes point at. */
  answerCode: (id: string, answerId: string) => call<CodeView & { root: string }>('GET', `/api/maps/${encodeURIComponent(id)}/answers/${encodeURIComponent(answerId)}/code`),
  /** Check the map against the code again; the result comes as a `map` event. */
  recheck: (id: string) => call<{ report: CheckReport }>('POST', `/api/maps/${encodeURIComponent(id)}/recheck`),
  /** Build the project to ask the Swift compiler what calls reach: only ever from the person's click. */
  compile: ({ path, scheme }: SwiftBuild) => call<{ ok: true }>('POST', '/api/compiler', { path, scheme }),
  stopCompile: () => call<{ ok: true }>('DELETE', '/api/compiler'),
  /** Stop the local illuminate server. Refused while Claude is working on a map. */
  stop: () => call<{ ok: true }>('POST', '/api/stop'),
};

/** The close code the server sends when it stops on purpose (STOPPED_CLOSE_CODE in the server). */
const STOPPED_CLOSE_CODE = 4000;

/**
 * Live events from the server. Reconnects after a drop, except when illuminate stopped on purpose (`onStopped`). An open
 * connection is also what tells the server a tab is still open, and (with `mapId`) which map it shows. Returns a
 * function that stops listening.
 */
export function connect(onEvent: (e: ServerEvent) => void, onStatus: (connected: boolean) => void, onStopped: () => void, mapId?: string): () => void {
  let ws: WebSocket | null = null;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  const open = () => {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?t=${encodeURIComponent(token)}${mapId ? `&m=${encodeURIComponent(mapId)}` : ''}`);
    ws.onopen = () => onStatus(true);
    ws.onmessage = (m) => {
      try {
        onEvent(JSON.parse(String(m.data)) as ServerEvent);
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = (e) => {
      onStatus(false);
      if (e.code === STOPPED_CLOSE_CODE) {
        stopped = true;
        onStopped();
      } else if (!stopped) retry = setTimeout(open, 1000);
    };
  };
  open();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    ws?.close();
  };
}
