// Test helpers: a scripted stand-in for Claude, and throwaway copies of the care-app and Swift fixtures.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Agent, AgentRequest, AgentResponse } from '../src/agent';

export const CARE_APP = fileURLToPath(new URL('../../core/test/fixtures/care-app', import.meta.url));
export const CARE_MAP: Record<string, any> = JSON.parse(readFileSync(fileURLToPath(new URL('../../core/test/fixtures/care-app.map.json', import.meta.url)), 'utf8'));

const dirs: string[] = [];
export function copyCareApp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'illuminate-server-'));
  dirs.push(dir);
  cpSync(CARE_APP, dir, { recursive: true });
  return dir;
}
/** A copy of the Swift fixture (a made-up bakery), or of the C, C++ and Objective-C one, committed. */
export function copyBakery(of: 'swift' | 'c' = 'swift'): string {
  const dir = mkdtempSync(join(tmpdir(), `illuminate-${of}-server-`));
  dirs.push(dir);
  cpSync(fileURLToPath(new URL(`../../facts/test/fixture-${of}`, import.meta.url)), dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'the bakery');
  return dir;
}
export function cleanup() {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** A fake agent that replies from a script, in order, and records every request. */
/** A scripted Claude: each call gets the next reply. It reports reading a file, as Claude would, unless `reads` is false. */
export function scriptedAgent(replies: ((req: AgentRequest) => unknown)[], { reads = true }: { reads?: boolean } = {}): Agent & { calls: AgentRequest[] } {
  const calls: AgentRequest[] = [];
  const agent = (async (req: AgentRequest): Promise<AgentResponse> => {
    calls.push(req);
    const reply = replies[calls.length - 1];
    if (!reply) throw new Error(`no scripted reply for call ${calls.length}`);
    if (reads) req.onProgress?.({ kind: 'read', text: 'Reading src/patients/service.ts' });
    return { output: reply(req), sessionId: `session-${calls.length}`, cost: 0.01 };
  }) as Agent & { calls: AgentRequest[] };
  agent.calls = calls;
  return agent;
}

/** The fix Claude would propose for "make the welcome email go out right away". */
export const LISTENER_FIX = {
  summary: 'Run the automation rules as soon as a patient converts, by listening for the announcement.',
  edits: [],
  creates: [{
    file: 'src/automations/listeners.ts',
    content: "import { bus } from '../events/bus';\nimport { evaluateRules } from './evaluate';\n\nbus.on('patient.converted', ({ patientId }) => evaluateRules({ patientId }));\n",
  }],
  connects: { from: 's4', to: 'u1', label: 'now listens', evidenceFile: 'src/automations/listeners.ts', evidenceText: "bus.on('patient.converted'" },
};

export async function waitFor<T>(fn: () => Promise<T | null | undefined> | T | null | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}
