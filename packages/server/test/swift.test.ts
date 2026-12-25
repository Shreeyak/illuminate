// A Swift app, on the server side: what Claude is told before it reads anything, and a saved map opened by a server
// that has mapped nothing yet.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { changesSince } from '../src/changes';
import { headStart } from '../src/hints';
import { cleanup, copyBakery } from './helpers';

const OVEN = 'Sources/BakeryCore/Oven.swift';
afterAll(cleanup);

describe('the head start for a Swift app', () => {
  it('lists its functions and entry point, and leaves its tests out', async () => {
    const { text } = await headStart(copyBakery());
    expect(text).toContain('Sources/BakeryCore/Kitchen.swift: Kitchen, Kitchen.init, Kitchen.serve, Kitchen.plan');
    expect(text).toContain('main App/BakeryApp.swift → App/BakeryApp.swift#BakeryApp');
    expect(text).toContain('orders ← Sources/BakeryCore/Kitchen.swift#OrderStore.save');
    expect(text).not.toContain('KitchenTests');
  });

  it('says which functions a change touched', async () => {
    const dir = copyBakery();
    writeFileSync(join(dir, OVEN), readFileSync(join(dir, OVEN), 'utf8').replace('flour -= grams', 'flour -= grams * 2').replace('    func note() {}', '    func note() {}\n    func refill() {}'));
    const c = changesSince(dir, 'HEAD')!;
    expect(c.files).toEqual([{ file: OVEN, what: 'changed', detail: 'new: Pantry.refill; changed: Pantry, Pantry.take' }]);
  });
});

describe('a saved map of a Swift app', () => {
  it('is checked with Swift facts by a server that has just started', () => {
    const dir = copyBakery();
    const map = {
      version: 1, question: 'q', areas: [{ id: 'a', label: 'App' }], edges: [], absences: [], tour: [],
      nodes: [{ id: 'n', area: 'a', name: 'Bakes', symbol: `${OVEN}#Oven.bake`, evidence: [{ file: OVEN, line: 27, text: 'public func bake' }] }],
    };
    mkdirSync(join(dir, '.illuminate/maps'), { recursive: true });
    const meta = { id: 'm', question: 'q', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', commit: null, makerSession: null, explainerSession: null, cost: 0, parent: null };
    writeFileSync(join(dir, '.illuminate/maps/m.json'), JSON.stringify({ meta, map }));
    // Its own process: in this one, the tests above have loaded the grammars already.
    const server = new URL('../src/server.ts', import.meta.url).href;
    const code = `const { startServer } = await import(${JSON.stringify(server)});
      const s = await startServer({ root: ${JSON.stringify(dir)}, port: 0, token: 't' });
      const r = await fetch(new URL('/api/maps/m', s.pageUrl()), { headers: { 'x-illuminate-token': 't' } });
      console.log(JSON.stringify((await r.json()).report?.nodes ?? r.status));
      await s.close(); process.exit(0);`;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 30_000 });
    expect(run.stdout, run.stderr).toContain('"status":"confirmed"');
  }, 40_000);
});
