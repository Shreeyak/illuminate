// The one place illuminate talks to a model: a read-only Claude Agent SDK session that returns structured output.
// Read, Grep and Glob only; secret files are refused and left out of searches. Tests swap in a fake `Agent`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { SECRET_GLOBS, isSecretPath } from '@illuminate/core';

export type Progress = { kind: 'read' | 'search' | 'list' | 'status'; text: string };

export type AgentRequest = {
  prompt: string;
  /** What this is for, in a few plain words ("Making the map for …"). Shown when the request is handed to Claude Code. */
  label?: string;
  schema: Record<string, unknown>;
  cwd: string;
  /** Continue an earlier session (follow-up questions keep what was already read). */
  resume?: string | null;
  model?: string;
  maxTurns?: number;
  /** Tools Claude may use: a subset of Read, Grep and Glob (default all three; `[]` for none, answering from the prompt). */
  tools?: readonly string[];
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
};
export type AgentResponse = { output: unknown; sessionId: string | null; cost: number | null };
export type Agent = (req: AgentRequest) => Promise<AgentResponse>;

export const DEFAULT_MODEL = process.env.ILLUMINATE_MODEL ?? 'claude-opus-5-5';
const READ_ONLY = ['Read', 'Grep', 'Glob'];
/** ripgrep glob that leaves secret files out of a search. Of the globs that match a file, the last one given counts. */
const NOT_SECRETS = `!**/{${SECRET_GLOBS.map((g) => g.slice('**/'.length)).join(',')}}`;

/** A plain-English progress line for a tool call, with paths relative to the repo. */
export function progressOf(name: string, input: Record<string, unknown>, cwd: string): Progress | null {
  const rel = (p: unknown) => (typeof p === 'string' ? path.relative(cwd, path.resolve(cwd, p)) || '.' : '');
  if (name === 'Read') return { kind: 'read', text: `Reading ${rel(input.file_path)}` };
  if (name === 'Grep') return { kind: 'search', text: `Searching for "${String(input.pattern ?? '')}"${input.path ? ` in ${rel(input.path)}` : ''}` };
  if (name === 'Glob') return { kind: 'list', text: `Looking for files matching ${String(input.pattern ?? '')}` };
  return null;
}

/** Refuse secret files, and keep every search away from them. */
export function secretGuard(cwd: string): HookCallback {
  /** The file a path leads to, through links and with the capitals it has on disk, from the repo; null when there is none. */
  const real = (p: string) => { try { return path.relative(fs.realpathSync.native(cwd), fs.realpathSync.native(p)); } catch { return null; } };
  return async (input) => {
    const i = input as PreToolUseHookInput;
    const ti = (i.tool_input ?? {}) as Record<string, unknown>;
    const target = typeof ti.file_path === 'string' ? ti.file_path : typeof ti.path === 'string' ? ti.path : null;
    const full = target ? path.resolve(cwd, target) : cwd;
    const names = [path.relative(cwd, full), real(full) ?? ''];
    if (names.some((rel) => rel.startsWith('..') || path.isAbsolute(rel))) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Only files inside this repo can be read.' } };
    }
    if (names.some((rel) => rel && isSecretPath(rel))) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Secret files are never read.' } };
    }
    // Added to the files the model asked to search, not only when it named none. Grep takes several globs, with spaces between.
    if (i.tool_name === 'Grep') {
      const glob = typeof ti.glob === 'string' && ti.glob.trim() ? `${ti.glob} ${NOT_SECRETS}` : NOT_SECRETS;
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...ti, glob } } };
    }
    return {};
  };
}

/** The SDK's own package name, so the published CLI can say what to install when it's missing. */
export const AGENT_SDK = '@anthropic-ai/claude-agent-sdk';

/**
 * The Agent SDK, loaded only when the standalone CLI first asks Claude something. The published package doesn't
 * install it (it brings a whole Claude Code binary, about 250 MB): the plugin and channel use the person's own Claude
 * Code session instead, and downloading it made the plugin's first start too slow for Claude Code to wait for.
 */
async function loadSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  try {
    return await import('@anthropic-ai/claude-agent-sdk');
  } catch (err) {
    // Only the SDK itself being absent; anything else (a broken install, a missing piece inside it) shows as it is.
    const e = err as { code?: string; message?: string };
    const missing = (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'MODULE_NOT_FOUND') && String(e.message).includes(`'${AGENT_SDK}'`);
    if (!missing) throw err;
    throw new Error(
      `illume needs ${AGENT_SDK} to ask Claude on its own. Install it next to illuminate ` +
        `(npm i -g @johnz4021/illuminate ${AGENT_SDK}), or use illuminate from Claude Code with the plugin, which needs neither.`,
    );
  }
}

export const sdkAgent: Agent = async (req) => {
  const { query } = await loadSdk();
  const abortController = new AbortController();
  req.signal?.addEventListener('abort', () => abortController.abort(), { once: true });
  // Never more than read-only, whatever the caller asks for.
  const tools = READ_ONLY.filter((t) => (req.tools ?? READ_ONLY).includes(t));
  const q = query({
    prompt: req.prompt,
    options: {
      cwd: req.cwd,
      model: req.model ?? DEFAULT_MODEL,
      tools,
      allowedTools: tools,
      permissionMode: 'dontAsk',
      settingSources: [],
      strictMcpConfig: true,
      outputFormat: { type: 'json_schema', schema: req.schema },
      maxTurns: req.maxTurns ?? 60,
      abortController,
      hooks: { PreToolUse: [{ matcher: 'Read|Grep|Glob', hooks: [secretGuard(req.cwd)] }] },
      ...(req.resume ? { resume: req.resume } : {}),
    },
  });
  let sessionId: string | null = null;
  for await (const m of q) {
    if ('session_id' in m && typeof m.session_id === 'string') sessionId = m.session_id;
    if (m.type === 'assistant' && !m.parent_tool_use_id) {
      for (const block of m.message.content) {
        if (block.type !== 'tool_use') continue;
        const p = progressOf(block.name, (block.input ?? {}) as Record<string, unknown>, req.cwd);
        if (p) req.onProgress?.(p);
      }
    }
    if (m.type === 'result') {
      if (m.subtype !== 'success' || m.structured_output === undefined) {
        throw Object.assign(new Error(`Claude stopped before answering (${m.subtype}).`), { cost: m.total_cost_usd });
      }
      return { output: m.structured_output, sessionId, cost: m.total_cost_usd };
    }
  }
  throw new Error('Claude returned no result.');
};
