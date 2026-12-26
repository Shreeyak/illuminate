// Making, answering and fixing, with a scripted Claude against a copy of the care app.
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseMap } from '@illuminate/core';
import { progressOf, secretGuard } from '../src/agent';
import { answer, citedExcerpts } from '../src/explainer';
import { applyFix, connectAfterFix, proposeFix, undoFix } from '../src/fixes';
import { makeMap } from '../src/maker';
import { ANSWER_SCHEMA, MAP_PATCH_SCHEMA, MAP_SCHEMA, RawFix } from '../src/schemas';
import { CARE_MAP, LISTENER_FIX, cleanup, copyCareApp, scriptedAgent } from './helpers';

afterAll(cleanup);

/** The map-only first try saying it needs the code. */

const careMap = () => {
  const r = parseMap(CARE_MAP);
  if (!r.ok) throw new Error(r.problems.join('\n'));
  return r.map;
};

describe('makeMap', () => {
  it('gives Claude a head start from the code facts, then keeps the checked map', async () => {
    const root = copyCareApp();
    const agent = scriptedAgent([() => CARE_MAP]);
    const progress: string[] = [];
    const r = await makeMap({ root, question: 'What happens when a patient converts?', agent, onProgress: (p) => progress.push(p.text) });
    expect(r.report.summary).toEqual({ claims: 15, confirmed: 15, unconfirmed: 0, proposals: { pending: 0, done: 0 } });
    expect(r.map.question).toBe('What happens when a patient converts?'); // the person's words, not the model's
    expect(r.rounds).toBe(1);
    const prompt = agent.calls[0]!.prompt;
    expect(prompt).toContain('POST /api/patients/{}/convert → src/server/routes.ts#convertPatient');
    expect(prompt).toContain('src/ui/PatientHeader.tsx#PatientHeader.onConvert sends POST /api/patients/{}/convert'); // the inner handler
    // Every function a box can name, exactly as the checker names them, so Claude copies instead of guessing.
    expect(prompt).toContain('Functions by file (use these exact names for `symbol`):');
    expect(prompt).toContain('  - src/ui/PatientHeader.tsx: PatientHeader, PatientHeader.onConvert');
    expect(prompt).toContain('  - src/db.ts: db.update, db.where');
    expect(prompt).toContain('patients ← src/patients/service.ts#markConverted');
    expect(agent.calls[0]!.schema).toBe(MAP_SCHEMA);
    expect(progress).toEqual(expect.arrayContaining(['Reading src/patients/service.ts', '15 of 15 claims confirmed']));
  });

  it('sends what failed back to Claude in the same session, and takes back only the changes', async () => {
    const root = copyCareApp();
    const broken = structuredClone(CARE_MAP);
    broken.nodes.find((n: any) => n.id === 'u2').evidence[0].text = 'function enqueue(';
    const fixedU2 = CARE_MAP.nodes.find((n: any) => n.id === 'u2');
    const agent = scriptedAgent([() => broken, () => ({ nodes: [fixedU2] })]);
    const r = await makeMap({ root, question: 'q', agent });
    expect(r.rounds).toBe(2);
    expect(r.report.summary).toEqual({ claims: 15, confirmed: 15, unconfirmed: 0, proposals: { pending: 0, done: 0 } });
    expect(r.map.nodes.map((n) => n.id)).toEqual(CARE_MAP.nodes.map((n: any) => n.id)); // u2 replaced in place, the rest kept
    expect(r.map.tour).toEqual(careMap().tour);
    expect(agent.calls[1]!.resume).toBe('session-1');
    expect(agent.calls[1]!.schema).toBe(MAP_PATCH_SCHEMA);
    expect(agent.calls[1]!.prompt).toContain('box u2: src/jobs/queue.ts:3: "function enqueue(" isn\'t on line 3 or near it');
    expect(agent.calls[1]!.prompt).toContain('Return only the changes, not the whole map.');
  });

  it('suggests the real name when a box cites a function the code calls something else', async () => {
    const root = copyCareApp();
    const broken = structuredClone(CARE_MAP);
    broken.nodes.find((n: any) => n.id === 's1').symbol = 'src/ui/PatientHeader.tsx#onConvert';
    const agent = scriptedAgent([() => broken, () => ({ nodes: [{ ...broken.nodes.find((n: any) => n.id === 's1'), symbol: 'src/ui/PatientHeader.tsx#PatientHeader.onConvert' }] })]);
    const r = await makeMap({ root, question: 'q', agent });
    expect(agent.calls[1]!.prompt).toContain(
      "box s1: the code has no symbol src/ui/PatientHeader.tsx#onConvert (in that file it's src/ui/PatientHeader.tsx#PatientHeader.onConvert)",
    );
    expect(r.report.nodes.s1).toMatchObject({ status: 'confirmed', proof: 'fact' });
  });

  it('drops claims a repair removes, with the arrows that pointed at them', async () => {
    const root = copyCareApp();
    const broken = structuredClone(CARE_MAP);
    broken.nodes.find((n: any) => n.id === 'u3').evidence[0].text = 'export async function mailEverything';
    const agent = scriptedAgent([() => broken, () => ({ remove: ['u3'] })]);
    const r = await makeMap({ root, question: 'q', agent });
    expect(r.map.nodes.map((n) => n.id)).not.toContain('u3');
    expect(r.map.edges.some((e) => e.from === 'u3' || e.to === 'u3')).toBe(false);
    expect(r.report.summary.unconfirmed).toBe(0);
  });

  it('asks again when its changes can\'t be applied, and keeps the last good map meanwhile', async () => {
    const root = copyCareApp();
    const broken = structuredClone(CARE_MAP);
    broken.nodes.find((n: any) => n.id === 'u2').evidence[0].text = 'function enqueue(';
    const fixedU2 = CARE_MAP.nodes.find((n: any) => n.id === 'u2');
    const agent = scriptedAgent([
      () => broken,
      () => ({ edges: [{ ...CARE_MAP.edges[0], to: 'nowhere' }] }),
      () => ({ nodes: [fixedU2] }),
    ]);
    const r = await makeMap({ root, question: 'q', agent });
    expect(agent.calls[2]!.prompt).toContain("Your changes couldn't be applied to the map:");
    expect(agent.calls[2]!.prompt).toContain('unknown node "nowhere"');
    expect(agent.calls[2]!.schema).toBe(MAP_PATCH_SCHEMA);
    expect(r.rounds).toBe(3);
    expect(r.report.summary.unconfirmed).toBe(0);
  });

  it('repairs a map whose structure is wrong before checking it', async () => {
    const root = copyCareApp();
    const agent = scriptedAgent([() => ({ ...CARE_MAP, edges: [{ ...CARE_MAP.edges[0], to: 'nowhere' }] }), () => CARE_MAP]);
    const r = await makeMap({ root, question: 'q', agent });
    expect(agent.calls[1]!.prompt).toContain('edge "e12": unknown node "nowhere"');
    expect(r.report.summary.unconfirmed).toBe(0);
  });

  it('gives up with a readable error when the map never parses', async () => {
    const agent = scriptedAgent([() => ({}), () => ({}), () => ({})]);
    await expect(makeMap({ root: copyCareApp(), question: 'q', agent })).rejects.toThrow(/Claude's map couldn't be read/);
  });
});

describe('answer', () => {
  it('answers in one request: the map, the code around its citations and the conversation, with read-only tools', async () => {
    const root = copyCareApp();
    const agent = scriptedAgent([() => ({
      concept: 'This is where the app tells the rest of the system a patient enrolled. Nothing is listening.',
      how: 'markConverted emits patient.converted on the event bus; no code subscribes to it.',
      code: 'src/patients/service.ts:6 bus.emit',
      refs: ['s4', 'miss', 'invented'],
      moves: { focus: 's4', highlight: ['s4', 'miss', 'u1', 'nope'] },
    })], { reads: false });
    const earlier = [{ question: 'What starts this?', concept: 'Staff press Convert.' }];
    const r = await answer({ root, map: careMap(), selection: { nodes: ['s4'] }, question: 'What does this do?', agent, session: 'session-0', earlier });
    expect(r.answer.refs).toEqual([{ id: 's4', status: 'confirmed' }, { id: 'miss', status: 'confirmed' }, { id: 'invented', status: 'unknown' }]);
    expect(r.answer.moves).toEqual({ focus: 's4', highlight: ['s4', 'miss', 'u1'] });
    expect(r.answer).toMatchObject({ source: 'map', added: [], fix: null, offer: null });
    expect(agent.calls).toHaveLength(1);
    const call = agent.calls[0]!;
    expect(call).toMatchObject({ schema: ANSWER_SCHEMA, resume: null });
    expect(call.tools).toBeUndefined(); // Read, Grep and Glob
    expect(call.prompt).toContain('- s4: box "Announces “converted”"');
    expect(call.prompt).toContain('(cited by s4)'); // the code around what the map cites, read by plain code
    expect(call.prompt).toContain('## The conversation so far on this map (oldest first)');
    expect(call.prompt).toContain('- "What starts this?": Staff press Convert.');
    expect(call.prompt).toContain('If the map and the code above answer the question fully and precisely, answer straight away');
    expect(r.sessionId).toBe('session-0');
    expect(r.map).toEqual(careMap());
  });

  it('says the reply looked in the code when Claude read some, whether the agent reports it or Claude says so', async () => {
    const root = copyCareApp();
    const reply = (extra = {}) => () => ({ concept: 'It announces it.', refs: ['s4'], ...extra });
    expect((await answer({ root, map: careMap(), selection: {}, question: 'q', agent: scriptedAgent([reply()]), session: null })).answer.source).toBe('code');
    expect((await answer({ root, map: careMap(), selection: {}, question: 'q', agent: scriptedAgent([reply({ readCode: true })], { reads: false }), session: null })).answer.source).toBe('code');
    expect((await answer({ root, map: careMap(), selection: {}, question: 'q', agent: scriptedAgent([reply()], { reads: false }), session: null })).answer.source).toBe('map');
  });

  it('puts a picture of the screen on an existing box when asked what it looks like, and says when one can\'t be shown', async () => {
    const root = copyCareApp();
    const sketch = (text: string) => ({ kind: 'sketch', file: 'src/ui/PatientHeader.tsx', elements: [{ kind: 'button', text }], highlight: text });
    const agent = scriptedAgent([
      () => ({ concept: 'It is this button.', refs: ['s1'], screens: [{ node: 's1', screen: sketch('Mark as converted') }, { node: 's2', screen: sketch('Archive patient') }, { node: 'nope', screen: sketch('Mark as converted') }] }),
    ]);
    const r = await answer({ root, map: careMap(), selection: { nodes: ['s1'] }, question: 'What does this look like?', agent, session: null });
    expect(agent.calls[0]!.prompt).toContain('put `{ "node": "<box id>", "screen": { … } }` here');
    expect(r.answer).toMatchObject({ screens: ['s1'], added: [] });
    expect(r.map.nodes.find((n) => n.id === 's1')!.screen).toMatchObject({ kind: 'sketch', highlight: 'Mark as converted' });
    expect(r.map.nodes.find((n) => n.id === 's2')!.screen).toBeUndefined();
    expect(r.report.screens.s1).toMatchObject({ status: 'confirmed' });
    expect(r.answer.problems).toEqual([
      'No screen shown: there is no box "nope"',
      expect.stringMatching(/^No screen shown for ".+": "Archive patient" isn't in src\/ui\/PatientHeader.tsx$/),
    ]);
  });

  it('asks Claude for the plain answer only, and the plain explanation only for boxes (the map shows the code)', () => {
    const props = (schema: Record<string, unknown>) => Object.keys((schema as { properties: Record<string, unknown> }).properties);
    expect(props(ANSWER_SCHEMA)).not.toContain('how');
    expect(props(ANSWER_SCHEMA)).not.toContain('code');
    const node = (MAP_SCHEMA as { properties: { nodes: { items: { properties: { explain: Record<string, unknown> } } } } }).properties.nodes.items.properties.explain;
    expect(props(node)).toEqual(['concept']);
    const patchNode = (MAP_PATCH_SCHEMA as { properties: { nodes: { items: { properties: { explain: Record<string, unknown> } } } } }).properties.nodes.items.properties.explain;
    expect(props(patchNode)).toEqual(['concept']);
  });

  it('answers a question about a different part of the app, and suggests a map of its own under it, or a saved one', async () => {
    const root = copyCareApp();
    const otherMaps = [{ id: 'billing', question: 'How does billing work?' }];
    const agent = scriptedAgent([
      () => ({ concept: 'Invoices aren\'t part of this map.', suggest: { question: 'How do invoices get sent?', title: 'Sending invoices', existingMap: 'billing', kind: 'flow' } }),
      () => ({ concept: 'Not here.', suggest: { question: 'and invoices?', existingMap: 'made-up' } }),
    ]);
    const r = await answer({ root, map: careMap(), selection: {}, question: 'and invoices?', agent, session: 'session-0', otherMaps });
    expect(r.answer).toMatchObject({ concept: 'Invoices aren\'t part of this map.', added: [], fix: null, kind: 'flow', offer: { question: 'How do invoices get sent?', title: 'Sending invoices', existing: otherMaps[0], status: 'pending', mapId: null } });
    expect(r.answer.offer!.asked).toBeUndefined();
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0]!.prompt).toContain('- billing: "How does billing work?"');
    expect(r.map).toEqual(careMap());

    const r2 = await answer({ root, map: careMap(), selection: {}, question: 'and invoices?', agent, session: null, otherMaps });
    expect(r2.answer.offer).toMatchObject({ question: 'and invoices?', existing: null }); // only maps that exist
    expect(r2.answer.offer!.title).toBeUndefined(); // the page cuts the question short instead
  });

  it('links a suggested map to the boxes it touches: the ones Claude names, else the selection, else the box the answer is about', async () => {
    const root = copyCareApp();
    const reply = (near?: string[]) => () => ({ concept: 'Invoices start here.', refs: ['s2', 's3'], moves: { focus: 's3', highlight: ['s2', 's3'] }, suggest: { question: 'How do invoices get sent?', ...(near ? { near } : {}) } });
    const agent = scriptedAgent([reply(['s4', 'nope']), reply(), reply()]);
    const ask = (selection: { nodes?: string[] }) => answer({ root, map: careMap(), selection, question: 'and invoices?', agent, session: null });
    expect((await ask({ nodes: ['s1'] })).answer.offer?.near).toEqual(['s4']); // Claude's, ids not on the map dropped
    expect((await ask({ nodes: ['s1'] })).answer.offer?.near).toEqual(['s1']); // what they selected
    expect((await ask({})).answer.offer?.near).toEqual(['s3']); // the one box the answer focuses on, not its whole path
  });

  it('leaves out a suggested map when the reply already drew on this map, unless they asked for one', async () => {
    const root = copyCareApp();
    const drew = () => ({
      concept: 'The rules only run at night.',
      add: { nodes: [{ id: 'n-filter', area: 'jobs', name: 'Only yesterday\'s patients', evidence: [{ file: 'src/jobs/nightly.ts', line: 9, text: 'createdAfter: yesterday' }] }] },
      suggest: { question: 'How does the nightly job work?' },
    });
    const r = await answer({ root, map: careMap(), selection: {}, question: 'Where do the rules run?', agent: scriptedAgent([drew]), session: null });
    expect(r.answer.added).toEqual(['n-filter']);
    expect(r.answer.offer).toBeNull();
    const asked = await answer({ root, map: careMap(), selection: {}, question: 'Make a new map of where the rules run', agent: scriptedAgent([drew]), session: null });
    expect(asked.answer.offer).toMatchObject({ question: 'How does the nightly job work?', asked: true });
  });

  it('answers in words from the code, drawing nothing, proposing nothing and suggesting nothing', async () => {
    const root = copyCareApp();
    const agent = scriptedAgent([() => ({
      concept: 'Invoices aren\'t in this app.',
      add: { nodes: [{ id: 'n-filter', area: 'jobs', name: 'Only yesterday\'s patients', evidence: [{ file: 'src/jobs/nightly.ts', line: 9, text: 'createdAfter: yesterday' }] }] },
      fix: LISTENER_FIX,
      suggest: { question: 'How do invoices get sent?' },
    })]);
    const r = await answer({ root, map: careMap(), selection: {}, question: 'How do invoices get sent?', agent, session: null, wordsOnly: true });
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0]!.schema).toBe(ANSWER_SCHEMA);
    expect(agent.calls[0]!.prompt).toContain('different part of the app');
    expect(agent.calls[0]!.prompt).not.toContain('## What can come with your answer');
    expect(r.answer).toMatchObject({ source: 'code', concept: 'Invoices aren\'t in this app.', added: [], fix: null, offer: null });
    expect(r.map).toEqual(careMap());
  });

  it('reads the selection\'s code first, and never secret files', () => {
    const root = copyCareApp();
    const map = careMap();
    map.nodes[0]!.evidence = [{ file: '.env', line: 1, text: 'KEY' }, ...map.nodes[0]!.evidence];
    const text = citedExcerpts(root, map, { nodes: ['s4'] });
    expect(text.split('\n')[0]).toMatch(/\(cited by s4\)$/);
    expect(text).not.toContain('.env');
  });

  it('says so when Claude\'s answer can\'t be read', async () => {
    const root = copyCareApp();
    await expect(answer({ root, map: careMap(), selection: {}, question: 'Where?', agent: scriptedAgent([() => ({ nonsense: true })]), session: null })).rejects.toThrow("Claude's answer couldn't be read");
  });

  it('draws what it found when the checker confirms it, and drops what it can\'t confirm', async () => {
    const root = copyCareApp();
    const agent = scriptedAgent([() => ({
      concept: 'The rules only run in a nightly job.',
      refs: ['j1', 'n-filter'],
      add: {
        nodes: [
          { id: 'n-filter', area: 'jobs', name: 'Only yesterday\'s patients', evidence: [{ file: 'src/jobs/nightly.ts', line: 9, text: 'createdAfter: yesterday' }] },
          { id: 'n-wrong', area: 'jobs', name: 'Retries failed emails', evidence: [{ file: 'src/jobs/nightly.ts', line: 3, text: 'retryFailed(' }] },
        ],
        edges: [{ id: 'e-filter', from: 'j1', to: 'n-filter', kind: 'then', label: 'filters', evidence: [{ file: 'src/jobs/nightly.ts', line: 9, text: "db.where('patients'" }] }],
      },
    })]);
    const r = await answer({ root, map: careMap(), selection: {}, question: 'Where do the rules run?', agent, session: 'session-0' });
    expect(r.answer.added.sort()).toEqual(['e-filter', 'n-filter']);
    expect(r.map.nodes.map((n) => n.id)).toContain('n-filter');
    expect(r.map.nodes.map((n) => n.id)).not.toContain('n-wrong');
    expect(r.answer.problems).toEqual(['Not drawn, couldn\'t confirm n-wrong: src/jobs/nightly.ts:3: "retryFailed(" isn\'t on line 3 or near it']);
    expect(r.report.summary.unconfirmed).toBe(0);
  });

  it('turns a change request into a validated fix proposal and never edits', async () => {
    const root = copyCareApp();
    const agent = scriptedAgent([() => ({ concept: 'Listen for the announcement.', refs: ['miss'], fix: LISTENER_FIX })]);
    const r = await answer({ root, map: careMap(), selection: { absences: ['miss'] }, question: 'Make the email go out right away', agent, session: null });
    expect(r.answer.fix).toMatchObject({ summary: LISTENER_FIX.summary, files: [{ file: 'src/automations/listeners.ts', change: 'create', hash: null }] });
    expect(r.answer.fix!.diff).toContain("+ bus.on('patient.converted', ({ patientId }) => evaluateRules({ patientId }));");
    expect(existsSync(join(root, 'src/automations/listeners.ts'))).toBe(false);
    expect(agent.calls[0]!.prompt).toContain('- miss: missing connection: Nothing listens for patient.converted');
  });
});

describe('fixes', () => {
  it('applies an approved fix, draws the new connection, closes the gap, and undoes cleanly', () => {
    const root = copyCareApp();
    const map = careMap();
    const p = proposeFix(root, map, RawFix.parse(LISTENER_FIX));
    if (!p.ok) throw new Error(p.problems.join('\n'));
    const a = applyFix(root, p.proposal);
    if (!a.ok) throw new Error(a.problems.join('\n'));
    const c = connectAfterFix(root, map, p.proposal);
    expect(c.edgeId).toBe('fx1');
    expect(c.closed).toEqual(['miss']);
    expect(c.map.edges.find((e) => e.id === 'fx1')).toMatchObject({ from: 's4', to: 'u1', evidence: [{ file: 'src/automations/listeners.ts', line: 4 }] });
    const backup = join(root, '.illuminate/fixes', p.proposal.id);
    expect(JSON.parse(readFileSync(join(backup, 'originals.json'), 'utf8')).originals).toEqual(a.applied.originals);
    expect(undoFix(root, a.applied)).toEqual({ ok: true });
    expect(existsSync(join(root, 'src/automations/listeners.ts'))).toBe(false);
    expect(existsSync(backup)).toBe(false);
  });

  it('edits by exact replacement, and refuses if the file changed after the proposal', () => {
    const root = copyCareApp();
    const fix = RawFix.parse({
      summary: 'Evaluate rules right after announcing.',
      edits: [{ file: 'src/patients/service.ts', find: "  bus.emit('patient.converted', { patientId });", replace: "  bus.emit('patient.converted', { patientId });\n  await evaluateRules({ patientId });" }],
    });
    const p = proposeFix(root, careMap(), fix);
    if (!p.ok) throw new Error(p.problems.join('\n'));
    expect(p.proposal.diff).toContain('src/patients/service.ts · line 6');
    writeFileSync(join(root, 'src/patients/service.ts'), `${readFileSync(join(root, 'src/patients/service.ts'), 'utf8')}// touched\n`);
    expect(applyFix(root, p.proposal)).toEqual({ ok: false, problems: ['src/patients/service.ts changed since this fix was proposed; ask for the fix again'] });
  });

  it('rejects fixes that touch secrets, leave the repo, replace ambiguous text, or overwrite files', () => {
    const root = copyCareApp();
    const fix = RawFix.parse({
      summary: 'bad',
      edits: [
        { file: '.env', find: 'EMAIL_API_KEY', replace: 'X' },
        { file: '../outside.ts', find: 'a', replace: 'b' },
        { file: 'src/db.ts', find: 'async', replace: 'sync' },
      ],
      creates: [{ file: 'src/db.ts', content: '' }, { file: '.illuminate/maps/x.json', content: '{}' }],
    });
    const p = proposeFix(root, careMap(), fix);
    expect(p).toEqual({
      ok: false,
      problems: [
        '.env: illuminate never changes this file',
        '../outside.ts: must be a path inside the repo',
        'src/db.ts: the text to replace appears 2 times (it must appear exactly once)',
        'src/db.ts: already exists',
        '.illuminate/maps/x.json: illuminate never changes this file',
      ],
    });
  });

  it('refuses a connection whose evidence isn\'t in the new code', () => {
    const fix = RawFix.parse({ ...LISTENER_FIX, connects: { ...LISTENER_FIX.connects, evidenceText: 'bus.on("something.else"' } });
    const p = proposeFix(copyCareApp(), careMap(), fix);
    expect(p.ok).toBe(false);
  });
});

describe('the agent wrapper', () => {
  it('words tool calls as progress, relative to the repo', () => {
    expect(progressOf('Read', { file_path: '/repo/src/a.ts' }, '/repo')).toEqual({ kind: 'read', text: 'Reading src/a.ts' });
    expect(progressOf('Grep', { pattern: 'patient\\.converted' }, '/repo')).toEqual({ kind: 'search', text: 'Searching for "patient\\.converted"' });
    expect(progressOf('Bash', {}, '/repo')).toBeNull();
  });

  const guarded = (root: string) => (tool_name: string, tool_input: Record<string, unknown>) => secretGuard(root)({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal: new AbortController().signal });

  it('refuses secrets and paths outside the repo, and keeps every search away from secrets', async () => {
    const run = guarded('/repo');
    expect(await run('Read', { file_path: '/repo/.env' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await run('Read', { file_path: '/etc/passwd' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await run('Grep', { pattern: 'KEY' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { pattern: 'KEY', glob: expect.stringContaining('.env') } } });
    // Also a search of the files the model chose: what leaves secrets out comes last, so it wins over `.env*`.
    expect(await run('Grep', { pattern: 'KEY', glob: '.env*' })).toMatchObject({ hookSpecificOutput: { updatedInput: { glob: expect.stringMatching(/^\.env\* !\*\*\/\{\.env,.*\.netrc\}$/) } } });
    expect(await run('Grep', { pattern: 'KEY', type: 'sh' })).toMatchObject({ hookSpecificOutput: { updatedInput: { type: 'sh', glob: expect.stringMatching(/^!\S+$/) } } });
    expect(await run('Read', { file_path: '/repo/src/a.ts' })).toEqual({});
    expect(await run('Glob', { pattern: '**/*.ts' })).toEqual({});
  });

  it('refuses a link to a secret file or out of the repo', async () => {
    const root = copyCareApp();
    symlinkSync(join(root, '.env'), join(root, 'notes.txt'));
    symlinkSync(copyCareApp(), join(root, 'other'));
    const run = guarded(root);
    for (const [tool, input] of [['Read', { file_path: join(root, 'notes.txt') }], ['Grep', { pattern: 'KEY', path: 'notes.txt' }], ['Read', { file_path: join(root, 'other/src/db.ts') }]] as const) {
      expect(await run(tool, input)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    }
    expect(await run('Read', { file_path: join(root, 'src/db.ts') })).toEqual({});
  });
});
