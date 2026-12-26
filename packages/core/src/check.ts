// The checker: decides which claims in a map the code actually backs. It reads the repo and never writes. One function,
// used everywhere a map reaches a person: when it's published, on every answer, when a saved map is reopened, after a fix.
// No model calls. Every language but TS/JS needs `initTreeSitter()` to have been awaited once.
import {
  DEFAULT_IGNORE,
  calledAs, namesAcross,
  carryResolver,
  createFactsIndex,
  fileExistsIn,
  findFetchSites,
  isCompiled,
  listRepoFiles,
  matchRoute,
  matchesAny,
  settleCalls,
  squash,
  symbolNames,
  type CallFact,
  type Exists,
  type FileFacts,
  type SymbolFact,
} from '@illuminate/facts';
import { commitInfo, createBaseReader, lineDiff, type BaseReader } from './base';
import { compiledFor } from './compiled';
import { isAddition, type CodeMap, type Evidence, type MapAbsence, type MapEdge, type MapNode, type Proposal } from './format';
import { createRepoReader, isSecretPath, type RepoReader } from './repo';
import { checkPage, checkScreen, type PageCheck, type ScreenCheck } from './screens';

/**
 * Whether the code backs a claim. `proposed` is only for a box or arrow that carries a proposal: it isn't in the code,
 * and the proposal says it shouldn't be (an addition not built yet, or a change or removal already made).
 */
export type Status = 'confirmed' | 'unconfirmed' | 'proposed';
/**
 * Where a proposal stands, computed from the repo like everything else. `pending`: still to do (an addition the code
 * doesn't have, a change or removal whose cited code is still there). `done`: the code now has the addition, or no
 * longer has what was to change or go.
 */
export type ProposalCheck = { kind: Proposal['kind']; state: 'pending' | 'done' };
/**
 * `fact`: the extracted code facts back the claim. `text`: the cited lines say what the claim says. `name`: the cited
 * line calls something of that name, and the facts can't tell for certain that it is this one. `compiler`: only the
 * compiler shows it, from the last build the person asked for (`compiled.ts`).
 */
export type Proof = 'fact' | 'text' | 'name' | 'compiler';
export type EvidenceCheck = { file: string; line: number; ok: boolean; foundAt: number | null; reason: string | null };
/**
 * On a map of a change (`since`): how this box or arrow differs from that commit, worked out from the two versions of
 * the code. `added`: it wasn't there. `changed`: the function is there in both and its code differs (`diff` holds the
 * lines, see `lineDiff`). `removed`: the map says it has gone, and it was there then and isn't now.
 */
export type ChangeCheck = { kind: 'added' | 'changed' | 'removed'; diff?: string[] };
export type ClaimCheck = {
  status: Status;
  proof: Proof | null;
  evidence: EvidenceCheck[];
  reasons: string[];
  proposal?: ProposalCheck;
  change?: ChangeCheck;
  /** A Swift, C, C++ or Objective-C call the facts can't settle, and the compiler could if the person lets illuminate build the code as it is now. */
  askCompiler?: true | /** The Metal compiler: the call is from one shader's code to another's. */ 'metal';
  /** Matched by name, and what has the name is a string: the app's code says which Metal function to run that way. */
  shader?: true;
  /**
   * With `shader`: where the caller's file runs that function and the numbers it sets (`buffer 1`) aren't the ones the
   * function has. A likely bug in the code, not in the map, so it changes nothing about the arrow's status.
   */
  slots?: { file: string; line: number; /** The function that runs it. */ in: string; extra: string[]; unset: string[] }[];
};
/** What a map of a change is compared with. `commit` is null when `ref` names no commit in this repo. */
export type SinceCheck = { ref: string; commit: string | null; date: string | null; subject: string | null };
/** `searched` is how many files the search covered, so a person can judge whether it looked widely enough. */
export type AbsenceCheck = { status: Exclude<Status, 'proposed'>; found: number; searched: number; locations: { file: string; line: number }[]; reasons: string[] };
export type TourCheck = { status: 'ok' | 'mentions-unconfirmed'; unconfirmed: string[] };
export type CheckReport = {
  nodes: Record<string, ClaimCheck>;
  edges: Record<string, ClaimCheck>;
  absences: Record<string, AbsenceCheck>;
  tour: Record<string, TourCheck>;
  /** By box id, for boxes that carry a screen. Not counted as claims: a screen that fails is simply not shown. */
  screens: Record<string, ScreenCheck>;
  /** `claims` counts what the map says about the code as it is; what is only proposed is counted under `proposals`. */
  summary: { claims: number; confirmed: number; unconfirmed: number; proposals: { pending: number; done: number }; changes?: { added: number; changed: number; removed: number } };
  /** Only on a map of a change. */
  since?: SinceCheck;
};
export type CheckOptions = {
  /** Extra globs to leave out of searches (build output and `.illuminate/` are always left out). */
  ignore?: readonly string[];
  /** How far a cited line may have moved and still count (default 3). */
  lineWindow?: number;
};

const MAX_LOCATIONS = 20;
const fileOf = (symbol: string) => symbol.slice(0, symbol.indexOf('#'));
const within = (from: string, symbol: string) => from === symbol || from.startsWith(`${symbol}.`);
const short = (text: string) => (text.length > 60 ? `${text.slice(0, 57)}…` : text);

export function check(map: CodeMap, root: string, options: CheckOptions = {}): CheckReport {
  const window = options.lineWindow ?? DEFAULT_LINE_WINDOW;
  const { now, base } = sidesOf(map, root);
  const repo = now.repo;
  const baseRepo = base?.repo ?? null;
  const cmp: Compare | null = map.since ? { ref: map.since, base } : null;
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  let repoFiles: string[] | null = null;
  const files = () => (repoFiles ??= listRepoFiles(repo.root, [...DEFAULT_IGNORE, ...(options.ignore ?? [])]).filter((f) => !isSecretPath(f)));

  const nodes: Record<string, ClaimCheck> = {};
  for (const n of map.nodes) nodes[n.id] = checkNode(n, now, cmp, window);
  const edges: Record<string, ClaimCheck> = {};
  for (const e of map.edges) edges[e.id] = checkEdge(e, byId, now, cmp, window);
  const absences: Record<string, AbsenceCheck> = {};
  for (const a of map.absences) absences[a.id] = checkAbsence(a, repo, files());

  const screens: Record<string, ScreenCheck> = {};
  // A page is checked once, however many boxes show it.
  const pageChecks = new Map<string, PageCheck | null>();
  const pageOf = (id: string): PageCheck | null => {
    if (!pageChecks.has(id)) {
      const page = map.pages?.find((p) => p.id === id);
      pageChecks.set(id, page ? checkPage(page, repo, (file) => now.facts.get(file)?.imports.map((i) => i.to).filter((to) => !to.startsWith('vendor:')) ?? []) : null);
    }
    return pageChecks.get(id) ?? null;
  };
  for (const n of map.nodes) {
    const sc = checkScreen(n, repo, pageOf);
    if (sc) screens[n.id] = sc;
  }

  const tour: Record<string, TourCheck> = {};
  for (const t of map.tour) {
    const unconfirmed = [
      ...(t.focus.nodes ?? []).filter((id) => nodes[id]?.status === 'unconfirmed'),
      ...(t.focus.edges ?? []).filter((id) => edges[id]?.status === 'unconfirmed'),
      ...(t.focus.absences ?? []).filter((id) => absences[id]?.status !== 'confirmed'),
    ];
    tour[t.id] = { status: unconfirmed.length ? 'mentions-unconfirmed' : 'ok', unconfirmed };
  }

  const all = [...Object.values(nodes), ...Object.values(edges), ...Object.values(absences)];
  const count = (status: Status) => all.filter((c) => c.status === status).length;
  const proposals = [...Object.values(nodes), ...Object.values(edges)].flatMap((c) => (c.proposal ? [c.proposal] : []));
  const confirmed = count('confirmed');
  const unconfirmed = count('unconfirmed');
  const changes = [...Object.values(nodes), ...Object.values(edges)].flatMap((c) => (c.change ? [c.change.kind] : []));
  return {
    nodes, edges, absences, tour, screens,
    summary: {
      claims: confirmed + unconfirmed,
      confirmed,
      unconfirmed,
      proposals: { pending: proposals.filter((p) => p.state === 'pending').length, done: proposals.filter((p) => p.state === 'done').length },
      ...(cmp && { changes: { added: changes.filter((k) => k === 'added').length, changed: changes.filter((k) => k === 'changed').length, removed: changes.filter((k) => k === 'removed').length } }),
    },
    ...(cmp && { since: { ref: cmp.ref, commit: baseRepo?.commit ?? null, ...(baseRepo ? commitInfo(repo.root, baseRepo.commit) : { date: null, subject: null }) } }),
  };
}

/**
 * Proposals the code has already settled: an addition it has, or a change or removal whose cited code isn't there.
 * On a map made earlier that is the proposal carried out. In a map being written it is a mistake (the code was misread),
 * so the maker and the explainer send these back instead of drawing them.
 */
export function settledProposals(report: CheckReport): { id: string; what: 'box' | 'arrow'; kind: Proposal['kind']; reasons: string[] }[] {
  const of = (what: 'box' | 'arrow', group: Record<string, ClaimCheck>) =>
    Object.entries(group).flatMap(([id, c]) => (c.proposal?.state === 'done' ? [{ id, what, kind: c.proposal.kind, reasons: c.reasons }] : []));
  return [...of('box', report.nodes), ...of('arrow', report.edges)];
}

/**
 * Facts per file, extracted on demand and cached for one check. What the compiler said is part of them wherever
 * the source is still what it compiled, in either version.
 */
function factsFor(repo: RepoReader, exists: Exists, base?: BaseReader) {
  const compiled = compiledFor(repo.root, repo.text);
  const index = createFactsIndex(repo.root, exists, repo.text, [], base && { files: () => base.files().filter((f) => !matchesAny(DEFAULT_IGNORE, f)), preload: base.preload });
  const cache = new Map<string, FileFacts | null>();
  const get = (file: string): FileFacts | null => {
    if (!cache.has(file)) {
      const text = repo.text(file);
      cache.set(file, text === null ? null : compiled.merge(index.extract(file, text).facts));
    }
    return cache.get(file) ?? null;
  };
  /** Calls made in `file`, settled against the symbols of `file` and `others`. */
  const calls = (file: string, others: readonly string[]): CallFact[] => {
    const own = get(file);
    if (!own) return [];
    const known: Record<string, FileFacts> = {};
    for (const p of [file, ...others]) {
      const f = get(p);
      if (f) known[p] = f;
    }
    return settleCalls(own.calls, symbolNames(known));
  };
  /** The symbol that is a symbol's code: another one for a declaration in a C, C++ or Objective-C header, else itself. */
  const bodyOf = (symbol: string): string => get(fileOf(symbol))?.symbols.find((s) => s.id === symbol)?.body ?? symbol;
  /** Every symbol whose code is a symbol's: its own, and what is declared in it and written elsewhere (a class's methods). */
  const partsOf = (symbol: string): string[] => {
    const bodies = [...new Set((get(fileOf(symbol))?.symbols ?? []).flatMap((s) => (s.body && within(s.id, symbol) ? [s.body] : [])))];
    return [symbol, ...bodies.filter((b) => !bodies.some((o) => o !== b && within(b, o)))];
  };
  return {
    get,
    compiled,
    bodyOf,
    partsOf,
    /** Calls made in a symbol's code, settled against the symbols of `others` (by default, the files it calls into). */
    callsFrom(symbol: string, others?: readonly string[]): CallFact[] {
      const parts = partsOf(symbol);
      return [...new Set(parts.map(fileOf))].flatMap((file) => {
        const mine = (list: readonly CallFact[]) => list.filter((c) => parts.some((p) => within(c.from, p)));
        return mine(calls(file, others ?? [...new Set(mine(get(file)?.calls ?? []).flatMap((c) => (c.to.includes('#') && !c.to.startsWith('vendor:') ? [fileOf(c.to)] : [])))]));
      });
    },
  };
}
type Facts = ReturnType<typeof factsFor>;
/** One version of the code: the working tree, or the commit a map of a change is compared with. */
export type Side = { repo: RepoReader; facts: Facts };
/** Set for a map of a change. `base` is null when its `since` names no commit here, so nothing can be compared. */
export type BaseSide = { repo: BaseReader; facts: Facts };
type Compare = { ref: string; base: BaseSide | null };

/** How far a cited line may have moved and still count, unless a caller says otherwise. */
export const DEFAULT_LINE_WINDOW = 3;

/**
 * The versions of the code a map is read against: as it is now, and, for a map of a change, as it was at the commit
 * it is compared with (null when the map has no `since`, or it names no commit here).
 */
export function sidesOf(map: Pick<CodeMap, 'since'>, root: string): { now: Side; base: BaseSide | null } {
  const repo = createRepoReader(root);
  const now: Side = { repo, facts: factsFor(repo, fileExistsIn(repo.root)) };
  const baseRepo = map.since ? createBaseReader(repo.root, map.since) : null;
  const base: BaseSide | null = baseRepo && { repo: baseRepo, facts: factsFor(baseRepo, carryResolver((p: string) => baseRepo.has(p), fileExistsIn(repo.root)), baseRepo) };
  return { now, base };
}

/** Whether a cited line is in that version of the code, and where: on its line, a few lines off, or the one line of the file that has its text. */
export function checkEvidence(repo: RepoReader, e: Evidence, window: number): EvidenceCheck {
  const base = { file: e.file, line: e.line };
  const read = repo.read(e.file);
  if (!read.ok) return { ...base, ok: false, foundAt: null, reason: read.reason };
  const lines = read.text.split('\n');
  const want = squash(e.text);
  for (let d = 0; d <= window; d++) {
    for (const at of d === 0 ? [e.line] : [e.line - d, e.line + d]) {
      const line = lines[at - 1];
      if (line !== undefined && squash(line).includes(want)) return { ...base, ok: true, foundAt: at, reason: null };
    }
  }
  // Code moves (a fix above it, a new import). Text that appears on exactly one line of the file is still that line.
  const hits = lines.flatMap((line, i) => (squash(line).includes(want) ? [i + 1] : []));
  if (hits.length === 1) return { ...base, ok: true, foundAt: hits[0]!, reason: null };
  const reason =
    hits.length > 1
      ? `"${short(e.text)}" isn't on line ${e.line} or near it, and appears ${hits.length} times elsewhere in the file`
      : e.line > lines.length
        ? `the file has only ${lines.length} lines`
        : `"${short(e.text)}" isn't on line ${e.line} or near it`;
  return { ...base, ok: false, foundAt: null, reason };
}

function evidenceReasons(evidence: readonly EvidenceCheck[]): string[] {
  return evidence.filter((x) => !x.ok).map((x) => `${x.file}:${x.line}: ${x.reason}`);
}

function result(evidence: EvidenceCheck[], reasons: string[], proof: Proof): ClaimCheck {
  return reasons.length ? { status: 'unconfirmed', proof: null, evidence, reasons } : { status: 'confirmed', proof, evidence, reasons };
}

/**
 * A box or arrow that carries a proposal, read from what the ordinary check found. An addition is checked without its
 * evidence (it has none): once the code has it, it is simply confirmed, and until then it is `proposed`, not a failed
 * claim. A change or removal is the other way round: its cited code must be there while it is pending, and once it
 * isn't, the proposal is done.
 */
function asProposal(kind: Proposal['kind'], c: ClaimCheck): ClaimCheck {
  const inCode = c.status === 'confirmed';
  if (kind === 'add') return inCode ? { ...c, proposal: { kind, state: 'done' } } : { ...c, status: 'proposed', proposal: { kind, state: 'pending' } };
  return inCode ? { ...c, proposal: { kind, state: 'pending' } } : { ...c, status: 'proposed', proposal: { kind, state: 'done' } };
}

function checkNode(n: MapNode, now: Side, cmp: Compare | null, window: number): ClaimCheck {
  if (n.removed) return checkGone(cmp, (side) => checkNodeNow(n, side.repo, side.facts, window), (base) => nodeStillThere(n, now, base));
  const c = checkNodeAsIs(n, now.repo, now.facts, window);
  // Only what is in the code and isn't a proposal can have changed since.
  if (!cmp?.base || n.proposed || c.status !== 'confirmed') return c;
  const change = nodeChange(n, c, now, cmp.base);
  return change ? { ...c, change } : c;
}

function checkNodeAsIs(n: MapNode, repo: RepoReader, facts: Facts, window: number): ClaimCheck {
  if (!n.proposed) return checkNodeNow(n, repo, facts, window);
  if (!isAddition(n)) return asProposal(n.proposed.kind, checkNodeNow(n, repo, facts, window));
  // An addition is in the code once the function it names exists. Without a name there is nothing to look for.
  if (!n.symbol) return asProposal('add', { status: 'unconfirmed', proof: null, evidence: [], reasons: ['it names no `symbol`, so the code can\'t show whether it has been built'] });
  return asProposal('add', checkNodeNow({ ...n, evidence: [] }, repo, facts, window));
}

/**
 * Code the map says was removed: it must check out against the commit the map is compared with (its lines are cited
 * as they were then), and no longer be in the code now. Anything else is a claim that doesn't hold.
 */
function checkGone(cmp: Compare | null, at: (side: Side) => ClaimCheck, stillThere: (base: Side) => boolean): ClaimCheck {
  const fail = (evidence: EvidenceCheck[], reasons: string[]): ClaimCheck => ({ status: 'unconfirmed', proof: null, evidence, reasons });
  if (!cmp) return fail([], ['the map names no commit (`since`) for this to have been removed after']);
  if (!cmp.base) return fail([], [`"${cmp.ref}" isn't a commit in this repo, so there is nothing to compare with`]);
  const was = at(cmp.base);
  if (was.status !== 'confirmed') return fail(was.evidence, was.reasons.map((r) => `in the code as it was: ${r}`));
  if (stillThere(cmp.base)) return fail(was.evidence, ['it is still in the code, so it wasn\'t removed (drop `removed`)']);
  const { askCompiler: _, slots: __, ...then } = was; // a build now says nothing about the code then, nor is a bug in it one now
  return { ...then, change: { kind: 'removed' } };
}

/** Whether `text` is on some line of `file` in that version of the code. */
function hasLine(side: Side, file: string, text: string): boolean {
  const source = side.repo.text(file);
  if (source === null) return false;
  const want = squash(text);
  return source.split('\n').some((line) => squash(line).includes(want));
}

const symbolIn = (side: Side, symbol: string) => side.facts.get(fileOf(symbol))?.symbols.find((s) => s.id === symbol) ?? null;

/**
 * The function a symbol was in the other version. The first overload of a name in a file has it bare (`Oven.init`), so
 * one written above it takes that name over: overloads are paired by signature first, and only then by name.
 */
function symbolBefore(cur: SymbolFact, now: Side, base: Side): SymbolFact | null {
  const family = (side: Side) => {
    const bare = (s: SymbolFact) => s.name.replace(/~\d+$/, '').replace(/\([^)]*\)$/, '');
    return side.facts.get(cur.file)?.symbols.filter((s) => bare(s) === bare(cur) && s.kind === cur.kind) ?? [];
  };
  const [after, before] = [family(now), family(base)];
  const alike = before.filter((s) => s.sigHash === cur.sigHash);
  const same = alike.find((s) => s.bodyHash === cur.bodyHash) ?? alike[0];
  if (same || (after.length < 2 && before.length < 2)) return same ?? symbolIn(base, cur.id);
  const left = before.filter((s) => !after.some((a) => a.sigHash === s.sigHash));
  return left.find((s) => s.id === cur.id) ?? null;
}

/** A removed box is still there while its function exists, or (when it names none) while any line it cites does. */
function nodeStillThere(n: MapNode, now: Side, _base: Side): boolean {
  if (n.symbol && now.facts.get(fileOf(n.symbol))) return !!symbolIn(now, n.symbol);
  return n.evidence.some((e) => hasLine(now, e.file, e.text));
}

/**
 * How a box that is in the code differs from the commit the map is compared with. A box that names a function is
 * compared as that function: new if it wasn't there, changed if its signature or body differs. A box that names none
 * goes by its cited lines: unchanged if they were all there, changed if some were, or if a new one is inside a function
 * that was already there, and new otherwise (new files, a new function in an old file, new lines outside any function).
 */
function nodeChange(n: MapNode, c: ClaimCheck, now: Side, base: BaseSide): ChangeCheck | null {
  if (n.symbol) {
    const file = fileOf(n.symbol);
    const cur = symbolIn(now, n.symbol);
    if (cur && !base.repo.has(file)) return { kind: 'added' };
    if (cur && base.facts.get(file)) {
      if (!symbolBefore(cur, now, base)) return { kind: 'added' };
      // A declaration in a header is about its code, which is in another file.
      const parts = now.facts.partsOf(n.symbol).flatMap((id) => symbolIn(now, id) ?? []);
      const changed = parts.flatMap((s) => {
        const old = symbolBefore(s, now, base);
        if (old?.sigHash === s.sigHash && old.bodyHash === s.bodyHash) return [];
        const [was, is] = [old ? base.repo.text(s.file)!.slice(old.span.start, old.span.end) : '', now.repo.text(s.file)!.slice(s.span.start, s.span.end)];
        return [lineDiff(was, is)?.filter((l) => old || l.startsWith('+')) ?? []];
      });
      const diff = changed.flat();
      return changed.length ? { kind: 'changed', ...(diff.length && { diff }) } : null;
    }
  }
  const fresh = n.evidence.flatMap((e, i) => (hasLine(base, e.file, e.text) ? [] : [{ file: e.file, line: c.evidence[i]?.foundAt ?? e.line }]));
  if (!fresh.length) return null;
  if (fresh.length < n.evidence.length) return { kind: 'changed' };
  return fresh.some((x) => inOldCode(now, base, x.file, x.line)) ? { kind: 'changed' } : { kind: 'added' };
}

/**
 * Whether a line that is new sits inside code that was already there: in a function the commit had. Without facts for
 * the file (a language they don't read) there is no telling, and a new line in a file that was there counts as a change.
 */
function inOldCode(now: Side, base: BaseSide, file: string, line: number): boolean {
  if (!base.repo.has(file)) return false;
  const facts = now.facts.get(file);
  const text = now.repo.text(file);
  if (!facts || text === null) return true;
  const lines = text.split('\n');
  const at = lines.slice(0, Math.max(0, line - 1)).reduce((sum, l) => sum + l.length + 1, 0) + (lines[line - 1]?.search(/\S/) ?? 0);
  let inner: (typeof facts.symbols)[number] | null = null;
  for (const s of facts.symbols) if (s.span.start <= at && at < s.span.end && (!inner || s.span.end - s.span.start < inner.span.end - inner.span.start)) inner = s;
  return !!inner && !!symbolIn(base, inner.id);
}

function checkNodeNow(n: MapNode, repo: RepoReader, facts: Facts, window: number): ClaimCheck {
  const evidence = n.evidence.map((e) => checkEvidence(repo, e, window));
  const reasons = evidenceReasons(evidence);
  if (reasons.length || !n.symbol) return result(evidence, reasons, 'text');
  const found = facts.get(fileOf(n.symbol))?.symbols.some((s) => s.id === n.symbol);
  if (!found) reasons.push(`the code has no symbol ${n.symbol}`);
  return result(evidence, reasons, 'fact');
}

/**
 * Whether the code facts alone can show an arrow: a call, request or import between boxes that name their code. A
 * `then` arrow, or one between boxes that name no function, is proven only by the lines it cites.
 */
function factBacked(e: MapEdge, byId: ReadonlyMap<string, MapNode>): boolean {
  const from = byId.get(e.from);
  const to = byId.get(e.to);
  return e.kind !== 'then' && !!from && !!to && (e.kind !== 'calls' || (!!from.symbol && !!to.symbol)) && [from, to].every((n) => n.symbol || n.evidence.length);
}

function checkEdge(e: MapEdge, byId: ReadonlyMap<string, MapNode>, now: Side, cmp: Compare | null, window: number): ClaimCheck {
  const proofIn = (side: Side) => (factBacked(e, byId) ? checkEdgeNow({ ...e, evidence: [] }, byId, side.repo, side.facts, window).proof : null);
  const may = (side: Side) => factBacked(e, byId) && e.kind === 'calls' && mayCall(side.facts, byId.get(e.from)!.symbol!, byId.get(e.to)!.symbol!);
  // A shader's name in quotes is there or it isn't, and which shader it means can change while its line stays the same.
  const inFacts = (side: Side) => proofIn(side) !== null || may(side) === 'shader';
  // A call matched by name in either version goes by its lines: the facts can lose or find one that hasn't changed. So
  // does one that only the compiler shows, since it compiled one version of the code and not the other.
  const byLines = (side: Side) => !factBacked(e, byId) || proofIn(side) === 'compiler' || may(side) === 'call';
  if (e.removed) {
    // Gone when the facts no longer show it, or (for an arrow only its lines prove) when a line it cites has gone.
    const stillThere = (base: Side) => inFacts(now) || ((byLines(now) || byLines(base)) && e.evidence.every((x) => hasLine(now, x.file, x.text)));
    return checkGone(cmp, (side) => checkEdgeNow(e, byId, side.repo, side.facts, window), stillThere);
  }
  const c = checkEdgeAsIs(e, byId, now.repo, now.facts, window);
  if (!cmp?.base || e.proposed || c.status !== 'confirmed') return c;
  // An arrow is new, or it isn't: new when the facts didn't show it then, or when a line that proves it wasn't there.
  const base = cmp.base;
  const added = !inFacts(base) && (!(byLines(now) || byLines(base)) || e.evidence.some((x) => !hasLine(base, x.file, x.text)));
  return added ? { ...c, change: { kind: 'added' } } : c;
}

/**
 * Whether `from` makes a call that could reach `to`, where the code doesn't say which declaration it reaches. `shader`:
 * it has the name of a Metal function in a string, and nothing else that could be a call of it.
 */
function mayCall(facts: Facts, from: string, to: string): false | 'call' | 'shader' {
  const body = facts.bodyOf(to);
  const found = facts.partsOf(from).flatMap((p) => facts.get(fileOf(p))?.maybe?.filter((m) => within(m.from, p) && (m.to === to || m.to === body)) ?? []);
  return !!found.length && (found.every((m) => m.shader) ? 'shader' : 'call');
}

/** Whether a line cited in the caller's code has a word that a call to that function is written with, or a shader's name in quotes. */
function namesCall(repo: RepoReader, facts: Facts, evidence: readonly EvidenceCheck[], from: string, to: string, shader: boolean): boolean {
  const files = facts.partsOf(from).map(fileOf);
  const isSwift = (file: string) => file.endsWith('.swift');
  const names = calledAs(to);
  const across = files.some(isSwift) !== isSwift(fileOf(to)); // each language writes the other's names its own way
  return evidence.some((x) => {
    if (!files.includes(x.file) || x.foundAt === null) return false;
    const line = repo.text(x.file)?.split('\n')[x.foundAt - 1] ?? '';
    if (shader) return names.some((n) => line.includes(`"${n}"`));
    const words = line.split(/[^\p{L}\p{N}_]+/u);
    return names.some((n) => words.includes(n)) || (across && words.some((w) => namesAcross(w, to)));
  });
}

function checkEdgeAsIs(e: MapEdge, byId: ReadonlyMap<string, MapNode>, repo: RepoReader, facts: Facts, window: number): ClaimCheck {
  if (!e.proposed) return checkEdgeNow(e, byId, repo, facts, window);
  if (!isAddition(e)) return asProposal(e.proposed.kind, checkEdgeNow(e, byId, repo, facts, window));
  // An added arrow is in the code once the facts show the call, request or import it stands for.
  if (!factBacked(e, byId)) return asProposal('add', { status: 'unconfirmed', proof: null, evidence: [], reasons: ['the code facts can\'t show whether this arrow has been built (it isn\'t a call, request or import between named functions)'] });
  return asProposal('add', checkEdgeNow({ ...e, evidence: [] }, byId, repo, facts, window));
}

function checkEdgeNow(e: MapEdge, byId: ReadonlyMap<string, MapNode>, repo: RepoReader, facts: Facts, window: number): ClaimCheck {
  const evidence = e.evidence.map((x) => checkEvidence(repo, x, window));
  const reasons = evidenceReasons(evidence);
  const from = byId.get(e.from);
  const to = byId.get(e.to);
  if (reasons.length || !from || !to || e.kind === 'then') return result(evidence, reasons, 'text');

  if (e.kind === 'calls') {
    if (!from.symbol || !to.symbol) return result(evidence, reasons, 'text');
    const reaches = [to.symbol, facts.bodyOf(to.symbol)];
    const made = facts.callsFrom(from.symbol, reaches.map(fileOf)).filter((c) => reaches.includes(c.to));
    if (made.length) return result(evidence, reasons, made.every((c) => c.confidence === 'typed') ? 'compiler' : 'fact');
    const goes = facts.compiled.ruledOut(facts.bodyOf(from.symbol), reaches[1]!);
    if (goes) {
      reasons.push(`the compiler says ${from.symbol} calls ${goes.length ? goes.join(' and ') : 'something outside this repo'} by that name, not ${to.symbol}`);
      return result(evidence, reasons, 'compiler');
    }
    // A call the facts can't follow is not a missing call: the cited line has to show it instead.
    const may = mayCall(facts, from.symbol, to.symbol);
    const [fromFile, toFile] = [fileOf(facts.bodyOf(from.symbol)), fileOf(reaches[1]!)];
    // An addition that nothing hints at isn't built yet: there is nothing to ask the compiler. Nor is
    // there between the app's code and a shader: no compiler knows which one a string names.
    const [inMetal, toMetal] = [facts.bodyOf(from.symbol), reaches[1]!].map((id) => !!facts.get(fileOf(id))?.symbols.find((s) => s.id === id)?.metal);
    // A shader can also call into a header written for both, which isn't Metal by itself.
    const ask = (inMetal === toMetal || (inMetal && !!may)) && (may || !isAddition(e)) && [fromFile, toFile].every((f) => isCompiled(f) && facts.get(f)) && facts.compiled.couldTell(fromFile, toFile, inMetal!);
    const unsure = (proof: Proof): ClaimCheck => ({ ...result(evidence, reasons, proof), ...(ask && { askCompiler: inMetal ? 'metal' as const : true as const }), ...(may === 'shader' && proof === 'name' && { shader: true as const }) });
    if (may && namesCall(repo, facts, evidence, from.symbol, to.symbol, may === 'shader')) {
      const files = may === 'shader' ? [...new Set(facts.partsOf(from.symbol).map(fileOf))] : [];
      const slots = files.flatMap((file) => (facts.get(file)?.slots ?? []).filter((s) => reaches.includes(s.shader)).map(({ shader: _, ...s }) => ({ file, ...s })));
      return { ...unsure('name'), ...(slots.length && { slots }) };
    }
    reasons.push(may === 'shader' ? `the cited lines don't name the shader ${to.symbol}; cite the line in ${from.symbol} with its name in quotes` : may ? `the cited lines don't show the call from ${from.symbol} to ${to.symbol}; cite the line that makes it` : `found no call from ${from.symbol} to ${to.symbol}`);
    return unsure('fact');
  }

  const fromFile = from.symbol ? fileOf(from.symbol) : from.evidence[0]!.file;
  const toFile = to.symbol ? fileOf(to.symbol) : to.evidence[0]!.file;
  const fromFacts = facts.get(fromFile);
  if (!fromFacts) {
    reasons.push(`${fromFile} can't be read`);
    return result(evidence, reasons, 'fact');
  }

  if (e.kind === 'imports') {
    // Importing a header is importing the file with its code.
    if (!fromFacts.imports.some((i) => i.to === toFile || facts.get(i.to)?.symbols.some((s) => s.body && fileOf(s.body) === toFile))) reasons.push(`${fromFile} doesn't import ${toFile}`);
    return result(evidence, reasons, 'fact');
  }

  // request: a fetch in the `from` box (direct, or through a wrapper it imports) that matches a route in the `to` box.
  const neighbours = [fromFile, ...fromFacts.imports.filter((i) => !i.to.startsWith('vendor:')).map((i) => i.to)];
  const sources = neighbours.flatMap((path) => {
    const source = repo.text(path);
    const f = facts.get(path);
    return source !== null && f ? [{ path, source, symbols: f.symbols }] : [];
  });
  const routes = facts.get(toFile)?.routes ?? [];
  const matched = findFetchSites(sources).some((site) => {
    if (site.file !== fromFile || (from.symbol && !within(site.from, from.symbol))) return false;
    const m = matchRoute(site, routes);
    return !!m && (to.symbol ? m.route.handler === to.symbol : true);
  });
  if (!matched) reasons.push(`no request from ${from.symbol ?? fromFile} matches a route handled by ${to.symbol ?? toFile}`);
  return result(evidence, reasons, 'fact');
}

function checkAbsence(a: MapAbsence, repo: RepoReader, files: readonly string[]): AbsenceCheck {
  let pattern: RegExp;
  try {
    pattern = new RegExp(a.search.regex ? a.search.pattern : a.search.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  } catch {
    return { status: 'unconfirmed', found: 0, searched: 0, locations: [], reasons: ['the search pattern is not a valid regular expression'] };
  }
  let found = 0;
  let searched = 0;
  const locations: { file: string; line: number }[] = [];
  for (const file of files) {
    if (a.search.paths && !matchesAny(a.search.paths, file)) continue;
    const text = repo.text(file);
    if (text === null) continue;
    searched++;
    text.split('\n').forEach((line, i) => {
      const n = line.match(pattern)?.length ?? 0;
      if (!n) return;
      found += n;
      if (locations.length < MAX_LOCATIONS) locations.push({ file, line: i + 1 });
    });
  }
  const reasons = found === a.matches ? [] : [`the search finds ${found} ${found === 1 ? 'match' : 'matches'}; the map says ${a.matches}`];
  // A search that read no files proves nothing, whatever it claims to have found.
  if (!searched) reasons.push(a.search.paths ? `no files match ${a.search.paths.join(', ')}, so nothing was searched` : 'there were no files to search');
  return { status: reasons.length ? 'unconfirmed' : 'confirmed', found, searched, locations, reasons };
}
