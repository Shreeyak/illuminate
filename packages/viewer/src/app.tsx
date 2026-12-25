// The two screens: the list of maps (with a box to ask a new question), and a map with its panel and input bar. Moving
// between them doesn't reload the page.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { ApiError, api, connect, pageUrl, token } from './api';
import { answersOnPage, asksInChat, selectionReport } from './asking';
import { ChatAsk, Composer } from './composer';
import { Dock } from './dock';
import { ConversationButton } from './history';
import { SelectionBubble } from './bubble';
import { BuildStatus, CompilerCard } from './compiler-card';
import { ExportMenu } from './export-menu';
import type { Version } from './views';
import { hintSeen, useHint } from './hint';
import { stored } from './code';
import { parseToured, startsTour, TOURED_KEY } from './toured';
import { MapGraph } from './graph';
import { Home } from './home';
import { navigate, usePath } from './nav';
import { StopButton, Stopped } from './stop';
import { Panel } from './panel';
import { PanelResizer, usePanelWidth } from './resize';
import { TourBubble } from './tour';
import { askAboutStep } from './step';
import { addedIds, currentView, initialState, layersOf, reducer, selSize, splitsOf, visibleMap, type Sel } from './state';
import { KindsCard, kindsQuestion, type KindsShown } from './variants';
import { arrivalAt, goInto, goOut, leftMap, noArrival, settle, type SubLink } from './submap';
import { EdgeContext, InsideCard, RelatedEdges, sideRoom } from './submap-view';
import type { CodeMap } from './types';
import type { CheckReport } from './types';

export function App() {
  if (!token) {
    return (
      <main className="home">
        <h1>Open illuminate from its link</h1>
        <p className="muted lede">Use the link illuminate printed in your terminal (it ends in <code>?t=…</code>).</p>
      </main>
    );
  }
  return <Screens />;
}

function Screens() {
  const [stopped, setStopped] = useState(false);
  // Stopping closes the tab. Browsers only let a page close itself in some cases (a tab with one page of history), so
  // when that's refused the tab says illuminate stopped instead.
  const onStopped = useCallback(() => {
    window.close();
    setStopped(true);
  }, []);
  const path = usePath();
  if (stopped) return <Stopped />;
  const m = /^\/m\/([a-z0-9-]{1,80})\/?$/.exec(path);
  return m ? <MapScreen key={m[1]} mapId={m[1]!} onStopped={onStopped} /> : <Home onStopped={onStopped} />;
}

/** Every map in this repo, to jump between, with the current one showing. */
function MapSwitcher({ mapId, question, making }: { mapId: string; question: string; making: boolean }) {
  const [maps, setMaps] = useState<{ id: string; question: string; making?: boolean }[]>([]);
  useEffect(() => {
    api.list().then(
      (r) => setMaps([...r.making.map((x) => ({ ...x, making: true })), ...r.maps.map((x) => ({ id: x.id, question: x.question }))]),
      () => {},
    );
    // Asked again when this map finishes, or the list keeps calling it "being made".
  }, [mapId, making]);
  const list = maps.some((x) => x.id === mapId) ? maps : [{ id: mapId, question }, ...maps];
  return (
    <select className="switcher" value={mapId} onChange={(e) => navigate(pageUrl(e.target.value))} aria-label="Switch to another map" title="Switch to another map in this repo">
      {list.map((x) => <option key={x.id} value={x.id}>{x.question || x.id}{x.making ? ' (being made)' : ''}</option>)}
    </select>
  );
}

/**
 * What the check found, in words, and no more than it found. The checker re-tests every box, arrow and gap against the
 * repo each time the map is shown: that proves each part is real code, not that the map is the whole story. Proposals
 * are counted apart, since they aren't claims about the code as it is.
 */
function MapStatus({ report }: { report: CheckReport | null }) {
  if (!report) return null;
  const off = report.summary.unconfirmed;
  const { pending, done } = report.summary.proposals ?? { pending: 0, done: 0 };
  const proposed = pending + done;
  const proposals = !proposed ? null : (
    <span className="map-status proposals" title="Parts of this map are a proposal, drawn in violet: they aren't in the code yet, or would change or go. illuminate checks the code to see which have been done.">
      {done === 0 ? `${proposed} proposed ${proposed === 1 ? 'change' : 'changes'}` : `${done} of ${proposed} proposed changes done`}
    </span>
  );
  const proposalsAndChanges = <>{proposals}<ChangeStatus report={report} /></>;
  if (!off) {
    return (
      <>
        <span className="map-status ok" title="Every box and arrow on this map was just re-checked and is really in the code, and every gap's search still finds nothing. That shows each part is real; it doesn't show the map covers everything.">✓ Every part is in the code</span>
        {proposalsAndChanges}
      </>
    );
  }
  return (
    <>
      <span
        className="map-status off"
        title="Every time the map is shown, illuminate re-checks it against the code. These parts no longer hold, usually because the code changed after the map was made. They're dashed and marked ? on the map; click one to see why."
      >
        {off === 1 ? '1 part of this map doesn’t match the code' : `${off} parts of this map don’t match the code`}
      </span>
      {proposalsAndChanges}
    </>
  );
}

/** On a map of a change: which commit the code is compared with, and how much on the map differs from it. */
function ChangeStatus({ report }: { report: CheckReport }) {
  const since = report.since;
  if (!since) return null;
  if (!since.commit) {
    return <span className="map-status off" title={`This map compares the code with "${since.ref}", but that isn't a commit in this repo, so nothing could be compared.`}>Can’t find the commit this map compares with</span>;
  }
  const { added, changed, removed } = report.summary.changes ?? { added: 0, changed: 0, removed: 0 };
  const when = since.date ? new Date(since.date).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : null;
  const counts = [added && `${added} added`, changed && `${changed} changed`, removed && `${removed} removed`].filter(Boolean).join(' · ');
  return (
    <span
      className="map-status changes"
      title={`This map shows the code as it is now, compared with commit ${since.commit.slice(0, 7)}${since.subject ? ` ("${since.subject}")` : ''}. illuminate works out from the two versions which boxes and arrows are new, different or gone. It can't tell who made a change.`}
    >
      Changes since {since.commit.slice(0, 7)}{when ? ` (${when})` : ''}{counts ? `: ${counts}` : ': nothing on this map differs'}
    </span>
  );
}

/** Which way the next map slides in, after going to a map next to this one (`goBeside` in MapScreen). */
const SLIDE_KEY = 'illuminate-slide';

function MapScreen({ mapId, onStopped }: { mapId: string; onStopped: () => void }) {
  const [s, dispatch] = useReducer(reducer, mapId, initialState);
  const [draft, setDraft] = useState('');
  const [panelWidth, setPanelWidth] = usePanelWidth();
  const wasConnected = useRef(false);
  // The walkthrough starts by itself the first time a map opens here (toured.ts), decided once, when the map and its
  // check are in. Once the person leaves it, a first-time hint (hint.tsx) says where it is, then the version switch's
  // (MapGraph) may show: never both at once. Until the walkthrough's has been decided, the switch's waits.
  const [autoToured, setAutoToured] = useState(false);
  const tourDecided = useRef(false);
  const walkWanted = autoToured && s.tour === null;
  const [walkHint, walkHintDone] = useHint('walkthrough', walkWanted);
  const walkFirst = walkHint || (walkWanted && !hintSeen('walkthrough'));
  useEffect(() => {
    if (s.tour !== null && walkHint) walkHintDone(); // taken again from the dock while the hint points at it
  }, [s.tour]);

  // Going inside a box or an area (submap.ts): the drawn insides of this map's boxes and areas, the box or area this map
  // is the inside of (with the outer map, for its arrows at the edges), and how we got here, once the map has loaded
  // and all that is known.
  const subLinks = useMemo((): SubLink[] => [
    ...Object.entries(s.insides?.made ?? {}).map(([box, child]) => ({ parent: mapId, box, child })),
    ...Object.entries(s.insides?.areas?.made ?? {}).map(([box, child]) => ({ parent: mapId, box, child, area: true })),
  ], [s.insides, mapId]);
  const drawnOrDrawing = (set: { made: Record<string, string>; making: Record<string, string> } | undefined) =>
    new Map<string, 'made' | 'making'>([...Object.keys(set?.making ?? {}).map((id) => [id, 'making'] as const), ...Object.keys(set?.made ?? {}).map((id) => [id, 'made'] as const)]);
  const insides = useMemo(() => drawnOrDrawing(s.insides ?? undefined), [s.insides]);
  const areaInsides = useMemo(() => drawnOrDrawing(s.insides?.areas), [s.insides]);
  const parentOf = s.meta?.parent ?? null;
  const into = useMemo((): SubLink | null => (
    parentOf?.box ? { parent: parentOf.mapId, box: parentOf.box.id, child: mapId }
      : parentOf?.area ? { parent: parentOf.mapId, box: parentOf.area.id, child: mapId, area: true }
      : null
  ), [parentOf, mapId]);
  const intoName = parentOf?.box?.name ?? parentOf?.area?.name ?? null;
  const [outer, setOuter] = useState<CodeMap | null>(null);
  useEffect(() => {
    if (into) api.get(into.parent).then((p) => setOuter(p.map), () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [into?.parent]);
  const arrival = useRef<ReturnType<typeof arrivalAt> | undefined>(undefined);
  useEffect(() => {
    if (arrival.current !== undefined || s.phase === 'loading') return;
    arrival.current = s.phase === 'ready' ? arrivalAt(mapId, into, subLinks) : null;
    if (!arrival.current) noArrival();
    // Once, when the map first loads: what it links to is known by then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.phase]);
  useEffect(() => {
    if (tourDecided.current || s.phase !== 'ready' || !s.map || !s.report || arrival.current === undefined) return;
    tourDecided.current = true;
    if (!startsTour(parseToured(stored(TOURED_KEY)), mapId, s.map.tour.length, !!arrival.current) || s.shown !== null || s.tour !== null) return;
    setAutoToured(true);
    dispatch({ type: 'tour', stop: 0 });
    // Once, when the map and its check are first in (after the arrival is known, above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.phase, s.map, s.report]);
  useEffect(() => () => leftMap(mapId), [mapId]);
  const onShown = useCallback(() => {
    if (arrival.current) settle(arrival.current);
    arrival.current = null;
  }, []);
  const onOpen = useCallback((box: string, area = false) => {
    const link = subLinks.find((l) => l.box === box && !!l.area === area);
    if (!link) return;
    dispatch({ type: 'clearSelection' });
    void goInto(link);
  }, [subLinks]);
  const out = useCallback(() => { if (into) void goOut(into); }, [into]);
  // Maps next to this one (RelatedEdges): the one it was made from, unless it is that map's inside, and the maps made
  // from it (not its insides).
  const cameFrom = parentOf && !parentOf.box && !parentOf.area ? parentOf : null;
  const grown = s.insides?.grown ?? [];
  const room = useMemo(() => {
    const inner = into ? sideRoom(outer, into) : { left: 0, right: 0 };
    return { left: Math.max(inner.left, cameFrom ? 170 : 0), right: Math.max(inner.right, grown.length ? 170 : 0) };
  }, [into, outer, cameFrom, grown.length]);
  // Going to a map next to this one slides sideways (an inside zooms instead): this map slides out, and the next one,
  // told which way through sessionStorage, slides in. Reduced motion just goes.
  const [slid] = useState(() => sessionStorage.getItem(SLIDE_KEY));
  useEffect(() => sessionStorage.removeItem(SLIDE_KEY), []);
  const [sliding, setSliding] = useState<'back' | 'on' | null>(null);
  const goBeside = useCallback((id: string, way: 'back' | 'on') => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return navigate(pageUrl(id));
    sessionStorage.setItem(SLIDE_KEY, way);
    setSliding(way);
    window.setTimeout(() => navigate(pageUrl(id)), 180);
  }, []);
  const selectedBox = selSize(s.selection) === 1 && s.selection.nodes.length === 1 ? s.selection.nodes[0]! : null;
  const selectedArea = selSize(s.selection) === 1 && s.selection.areas.length === 1 ? s.selection.areas[0]! : null;

  const load = useCallback(() => {
    api.get(mapId).then(
      (payload) => dispatch({ type: 'loaded', payload }),
      (e: Error) => dispatch(e instanceof ApiError && /No such map/.test(e.message) ? { type: 'missing' } : { type: 'error', message: e.message }),
    );
  }, [mapId]);

  useEffect(load, [load]);
  useEffect(
    () =>
      connect(
        (event) => dispatch({ type: 'event', event }),
        (value) => {
          dispatch({ type: 'connected', value });
          if (value && wasConnected.current === false && s.phase !== 'loading') load(); // catch up after a reconnect
          wasConnected.current = value;
        },
        onStopped,
        mapId,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // A build that ended may have settled calls on this map: check it again, so its arrows change where they are.
  const building = !!s.compiler?.building;
  const wasBuilding = useRef(false);
  useEffect(() => {
    if (wasBuilding.current && !building) api.recheck(mapId).catch((e: Error) => dispatch({ type: 'error', message: e.message }));
    wasBuilding.current = building;
  }, [building, mapId]);

  // When questions are asked in the agent's chat (Codex), the page tells illuminate what is selected and which
  // walkthrough stop is on screen, a moment after it changes, so a question asked there is about it.
  const tourStep = s.map && s.tour !== null ? s.map.tour[s.tour]?.title ?? null : null;
  useEffect(() => {
    const report = s.phase === 'ready' ? selectionReport(s.agent, s.selection, tourStep) : null;
    if (!report) return;
    const timer = setTimeout(() => void api.selection(mapId, report.selection, report.step).catch(() => {}), 250);
    return () => clearTimeout(timer);
  }, [mapId, s.phase, s.agent, s.selection, tourStep]);
  const inChat = asksInChat(s.agent);

  // "Ask about this step" in the walkthrough puts the stop in the question box as a chip (removable with ×, like a
  // selection); moving to another stop takes it away. The question then says which step it's about.
  const [stepOn, setStepOn] = useState<number | null>(null);
  useEffect(() => setStepOn(null), [s.tour]);
  const stepTitle = s.map && s.tour !== null && stepOn === s.tour ? s.map.tour[s.tour]?.title ?? null : null;

  const ask = useCallback(
    (question: string) => {
      const q = question.trim();
      if (!q || s.job) return;
      const asked = stepTitle ? askAboutStep(stepTitle, q) : q;
      api.ask(mapId, asked, s.selection).then(() => setDraft(''), (e: Error) => dispatch({ type: 'error', message: e.message }));
    },
    [mapId, s.job, s.selection, stepTitle],
  );

  const onFix = (fixId: string, action: 'approve' | 'reject' | 'undo') => {
    if (action === 'approve') dispatch({ type: 'fixStatus', fixId, status: 'applying', problems: [] });
    api[action](mapId, fixId).catch((e: ApiError) => {
      if (action === 'approve') dispatch({ type: 'fixStatus', fixId, status: 'failed', problems: e.problems.length ? e.problems : [e.message] });
      else dispatch({ type: 'error', message: [e.message, ...e.problems].join(' ') });
    });
  };

  // A question about a different part of the app: make a new map for it (and go there), or answer it in words here.
  const onOffer = (answerId: string, choice: 'map' | 'words') => {
    api.offer(mapId, answerId, choice).then(
      (r) => { if (r.id) navigate(pageUrl(r.id)); },
      (e: Error) => dispatch({ type: 'error', message: e.message }),
    );
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
      // Esc steps back one level at a time: what's selected (its bubble), the conversation opened over the
      // walkthrough, the walkthrough, then the answer, to the whole map.
      if (e.key === 'Escape') {
        if (selSize(s.selection)) dispatch({ type: 'clearSelection' });
        else if (s.tour !== null && s.peek) dispatch({ type: 'peek', open: false });
        else if (s.tour !== null) dispatch({ type: 'tour', stop: null });
        else if (into && s.shown === null) out();
        else dispatch({ type: 'overview' });
        return;
      }
      if (typing || s.tour === null) return;
      if (e.key === 'ArrowRight') dispatch({ type: 'tour', stop: s.tour + 1 });
      if (e.key === 'ArrowLeft') dispatch({ type: 'tour', stop: s.tour - 1 });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [s.tour, s.peek, s.selection, s.shown, into, out]);

  const shown = s.answers.find((a) => a.id === s.shown);
  const pendingFix = shown?.fix && ['proposed', 'applying', 'failed'].includes(s.fixes[shown.fix.id]?.status ?? '') ? shown.fix : null;
  const onSelect = useCallback((kind: keyof Sel, id: string, additive: boolean) => dispatch({ type: 'select', kind, id, additive }), []);
  const onClear = useCallback(() => dispatch({ type: 'clearSelection' }), []);
  const drawn = visibleMap(s);
  // The version of the map on show (Before / After, a proposal's), for the Export menu to offer first.
  const [version, setVersion] = useState<Version | null>(null);
  const added = addedIds(s);
  const splits = splitsOf(s);
  const view = currentView(s);
  const shownKinds = useMemo(() => {
    const visible = new Set(layersOf(s).filter((l) => l.visible).map((l) => l.answerId));
    const out = new Map<string, KindsShown & { answerId: string }>();
    for (const a of s.answers) {
      if (!a.kindsOf) continue;
      const at = { answerId: a.id, on: visible.has(a.id), drew: !!(a.added.length || a.ways?.length) };
      out.set(a.kindsOf, at);
    }
    return out;
  }, [s]);
  // Show or hide what was drawn; else ask for its kinds (`again`: ask even though something was drawn).
  const onKinds = useCallback((id: string, again = false) => {
    const showing = shownKinds.get(id);
    if (showing?.drew && !again) return dispatch({ type: 'layer', answerId: showing.answerId, visible: !showing.on });
    // Asking again puts away what was drawn before, so the two don't pile up.
    if (showing?.drew && showing.on) dispatch({ type: 'layer', answerId: showing.answerId, visible: false });
    const name = s.map?.nodes.find((n) => n.id === id)?.name ?? id;
    api.ask(mapId, kindsQuestion(name), { nodes: [id] }, 'kinds').catch((e: Error) => dispatch({ type: 'error', message: e.message }));
  }, [shownKinds, s.map, mapId]);
  const touring = !!s.map && s.tour !== null;
  // The panel shows only when it has something to say: an answer, Claude's progress or an error (before the map
  // exists, it says how making it is going). What's selected is a bubble on the map instead (bubble.tsx), so picking a
  // box doesn't open or squeeze the panel. During the walkthrough the panel steps aside for the map, unless there is
  // an error, Claude's progress, or the person opened the conversation (peek).
  // In unpaired Codex the reply is in its chat (with the code it points at), so the conversation beside the map only shows the
  // answers that need the page, a fix to approve or an offer to take up, and not Codex's progress on a question.
  const onPage = useMemo(() => ({ ...s, answers: answersOnPage(s.agent, s.answers, s.fixes) }), [s]);
  const shownOnPage = s.shown !== null && onPage.answers.some((a) => a.id === s.shown);
  const askingHere = s.job?.kind === 'ask' && !inChat;
  const hasPanel = !s.map || !!s.error || (!!s.job && (s.job.kind === 'make' || askingHere)) || shownOnPage;
  const panel = hasPanel && (!touring || s.peek || !!s.error || askingHere);
  // One question box: at the bottom of the conversation while it's open, in the dock while it isn't.
  const askInPanel = panel && !!s.map;
  const composer = s.map && inChat ? (
    <ChatAsk map={s.map} agent={s.agent} selection={s.selection} step={tourStep} onRemove={(kind, id) => dispatch({ type: 'select', kind, id, additive: true })} />
  ) : s.map ? (
    <Composer
      map={s.map}
      selection={s.selection}
      draft={draft}
      busy={!!s.job}
      agentName={s.agent.name}
      autoFocus={askInPanel}
      onDraft={setDraft}
      onRemove={(kind, id) => dispatch({ type: 'select', kind, id, additive: true })}
      step={stepTitle}
      onRemoveStep={() => setStepOn(null)}
      onSend={() => ask(draft)}
    />
  ) : null;

  return (
    // The map's camera (useReactFlow) needs the provider around it.
    <ReactFlowProvider>
    <div className="app">
      <header className="topbar">
        <a className="brand" href={pageUrl()} title="All maps in this repo"><i className="brand-mark" aria-hidden="true" />illuminate</a>
        <div className="topbar-map">
          {into && parentOf && intoName && (
            <button className="crumb crumb-sub" onClick={out} title="Back out to the map this is the inside of (Esc)">
              <span className="crumb-outer">← {parentOf.question}</span><span className="crumb-box">› {intoName}</span>
            </button>
          )}
          {!into && s.meta?.parent && !s.map && <a className="crumb" href={pageUrl(s.meta.parent.mapId)} title={`Back to the map this one came from: ${s.meta.parent.question}`}>← {s.meta.parent.question}</a>}
          <MapSwitcher mapId={mapId} question={s.map?.question ?? s.job?.question ?? ''} making={s.job?.kind === 'make'} />
        </div>
        <MapStatus report={s.report} />
        <BuildStatus compiler={s.compiler} />
        {drawn && <ExportMenu mapId={mapId} map={drawn} report={s.report} added={added} version={version} splits={splits} />}
        <a className="pill-btn" href={pageUrl()} title="Ask a new question and make a map for it">New map</a>
        <StopButton busy={!!s.job} agentName={s.agent.name} onStopped={onStopped} onError={(message) => dispatch({ type: 'error', message })} />
        <span className={s.connected ? 'live on' : 'live'} title={s.connected ? 'Connected to illuminate' : 'Reconnecting to illuminate…'} />
      </header>
      <div className={panel ? 'body' : 'body full'} style={{ '--panel-w': `${panelWidth}px` } as CSSProperties}>
        <div className={sliding ? `canvas slide-out-${sliding}` : slid === 'back' || slid === 'on' ? `canvas slide-in-${slid}` : 'canvas'}>
          {s.map && drawn ? (
            <>
              <MapGraph map={drawn} report={s.report} selection={s.selection} view={view} fresh={s.fresh} added={added} splits={splits} ghost={pendingFix ?? null} touring={touring} onSelect={onSelect} onClear={onClear} onVersion={setVersion} hintable={!walkFirst && s.tour === null} insides={insides} areaInsides={areaInsides} onOpen={onOpen} onShown={onShown} room={room} />
              {into && outer && <EdgeContext outer={outer} into={into} onOut={out} />}
              {(cameFrom || grown.length > 0) && <RelatedEdges from={into ? null : cameFrom} grown={grown} low={!!into} onGo={goBeside} />}
              {!panel && <ConversationButton state={onPage} dispatch={dispatch} />}
              {selSize(s.selection) > 0 && (
                <SelectionBubble mapId={mapId} map={drawn} report={s.report} selection={s.selection} onClose={onClear} extra={
                  selectedBox ? (
                    <>
                      {/* What kinds it stands for comes first, then what's inside it. */}
                      <KindsCard key={`kinds:${selectedBox}`} name={drawn.nodes.find((n) => n.id === selectedBox)?.name ?? selectedBox} guess={s.insides?.variants?.[selectedBox]} shown={shownKinds.get(selectedBox) ?? null} drawing={s.job?.kind === 'ask' && s.job.question === kindsQuestion(drawn.nodes.find((n) => n.id === selectedBox)?.name ?? selectedBox)} busy={!!s.job} agent={s.agent} onPress={() => onKinds(selectedBox)} onAgain={() => onKinds(selectedBox, true)} />
                      <InsideCard key={selectedBox} mapId={mapId} box={selectedBox} name={drawn.nodes.find((n) => n.id === selectedBox)?.name ?? selectedBox} insides={s.insides} agent={s.agent} inBubble onOpen={() => onOpen(selectedBox)} />
                    </>
                  )
                    : selectedArea ? <InsideCard key={`area:${selectedArea}`} mapId={mapId} box={selectedArea} area name={drawn.areas.find((a) => a.id === selectedArea)?.label ?? selectedArea} insides={s.insides} agent={s.agent} inBubble onOpen={() => onOpen(selectedArea, true)} />
                    : s.selection.edges.length === 1 ? <CompilerCard key={s.selection.edges[0]} check={s.report?.edges[s.selection.edges[0]!]} compiler={s.compiler} />
                    : null
                } />
              )}
              {/* A box picked during the walkthrough has the floor until it's closed, or the next stop. */}
              {touring && selSize(s.selection) === 0 && <TourBubble map={s.map} stop={s.tour!} onTour={(stop) => dispatch({ type: 'tour', stop })} onAsk={inChat ? undefined : () => { setStepOn(s.tour); document.getElementById('ask')?.focus(); }} />}
              <Dock map={s.map} mapId={mapId} tour={s.tour} onTour={(stop) => dispatch({ type: 'tour', stop })} selected={selSize(s.selection)} hint={walkHint} onHintDone={walkHintDone}>
                {askInPanel ? null : composer}
              </Dock>
            </>
          ) : (
            <div className="empty">{s.phase === 'making' ? <div className="pulse">{s.agent.name} is exploring the code…</div> : null}</div>
          )}
        </div>
        {panel && <PanelResizer width={panelWidth} onWidth={setPanelWidth} />}
        {panel && <Panel state={onPage} dispatch={dispatch} onFix={onFix} onFocus={(id) => dispatch({ type: 'focus', id })} onOffer={onOffer} onInside={onOpen} composer={askInPanel ? composer : null} />}
      </div>
    </div>
    </ReactFlowProvider>
  );
}
