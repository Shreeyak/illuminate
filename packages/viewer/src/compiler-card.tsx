// Asking the Swift compiler about a call the code alone can't settle: an offer in that arrow's bubble, and how the build
// is going, there and in the top bar. A build runs the project's own scripts and can take minutes, so the button first
// says what would run, and only a second click runs it.
import { useState } from 'react';
import { api } from './api';
import { Elapsed } from './panel';
import type { ClaimCheck, CompilerState, SwiftBuild } from './types';

export function CompilerCard({ check, compiler, start = api.compile, stop = api.stopCompile, asking: open = false }: {
  /** The arrow's check: only a Swift call a build could settle has the offer. */
  check: ClaimCheck | undefined;
  compiler: CompilerState | null;
  start?: (build: SwiftBuild) => Promise<unknown>;
  stop?: () => Promise<unknown>;
  asking?: boolean;
}) {
  const [asking, setAsking] = useState(open);
  const [picked, setPicked] = useState(0);
  const [error, setError] = useState<string | null>(null);
  if (!check?.askCompiler || !compiler?.builds.length) return null;
  const { building, last, builds } = compiler;
  const build = builds[picked] ?? builds[0]!;
  const failed = (e: Error) => setError(e.message);
  if (building) {
    return (
      <div className="inside-preview">
        <div className="inside-making">
          <span><span className="pulse">Asking the Swift compiler: {building.text}…</span> <Elapsed since={building.startedAt} /></span>
          <button className="link-btn small" onClick={() => void stop().catch(failed)}>Stop</button>
        </div>
        {error && <div className="warn small">{error}</div>}
      </div>
    );
  }
  return (
    <div className="inside-preview">
      {last?.error
        ? <div className="warn small">The last build didn't finish{last.covered ? `, but got through ${last.covered} of ${last.total} Swift files` : ''}: <pre className="build-error">{last.error}</pre></div>
        : last && <p className="muted small">The last build says nothing about this call: its code changed since, or isn't part of what was built.</p>}
      {asking ? (
        <div className="build-ask" role="group" aria-label="Build the project?">
          <p className="small">
            The compiler knows exactly what each call reaches, but only by building the project. That runs the project's own build scripts and can take several minutes. What it builds goes in illuminate's cache folder, and your code isn't changed.
          </p>
          {builds.length > 1 && (
            <label className="small">What to build{' '}
              <select value={picked} onChange={(e) => setPicked(Number(e.target.value))}>
                {builds.map((b, i) => <option key={b.command} value={i}>{b.label}</option>)}
              </select>
            </label>
          )}
          <code className="build-command">{build.command}</code>
          <div className="btns">
            <button className="btn primary" onClick={() => { setAsking(false); setError(null); void start(build).catch(failed); }}>Build it</button>
            <button className="btn" onClick={() => setAsking(false)}>Not now</button>
          </div>
        </div>
      ) : (
        <button className="suggest-btn" onClick={() => setAsking(true)} title="Says what would be built before anything runs">Check with the Swift compiler…</button>
      )}
      {error && <div className="warn small">{error}</div>}
    </div>
  );
}

/** In the top bar while a build runs, since it outlasts the bubble it was started from. */
export function BuildStatus({ compiler }: { compiler: CompilerState | null }) {
  if (!compiler?.building) return null;
  const { label, text, startedAt } = compiler.building;
  return (
    <span className="map-status building" title={`Building ${label} to ask the Swift compiler what calls reach. ${text}.`}>
      <span className="pulse">Building</span> <Elapsed since={startedAt} />
      <button className="link-btn small" onClick={() => void api.stopCompile().catch(() => {})}>Stop</button>
    </span>
  );
}
