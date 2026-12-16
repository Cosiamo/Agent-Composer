import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import type { AgentUsage, HarnessId } from '../types';
import { isInside } from './paths';

export interface SavedSession {
  harness: HarnessId;
  id: string;
  cwd: string;
  branch?: string;
  title: string;
  name?: string;
  modified: number;
}

export interface SessionHomes {
  claude: string;
  codex: string;
  antigravity: string;
}

export function sessionHomes(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): SessionHomes {
  const geminiHome = env.GEMINI_HOME?.trim() || path.join(home, '.gemini');
  return {
    claude: env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude'),
    codex: env.CODEX_HOME?.trim() || path.join(home, '.codex'),
    antigravity: env.ANTIGRAVITY_HOME?.trim() || path.join(geminiHome, 'antigravity-cli'),
  };
}

/** Claude's folder name for a project under `~/.claude/projects`: every non-alphanumeric character becomes `-`. */
export function claudeProjectDir(folder: string): string {
  return folder.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Agent Composer names its Claude conversations after the agent label (`Claude · master`). */
export function isAgentComposerLabel(name: string): boolean {
  return /^(Claude|Codex|Antigravity) · /.test(name);
}

const TITLE_MAX = 100;

/** One line, at most 100 characters. */
export function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= TITLE_MAX ? flat : `${flat.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/** "just now", "5 minutes ago", "yesterday", "3 days ago", or a short date. */
export function timeAgo(ms: number, now = Date.now()): string {
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 2) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric' });
}

const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseLine(line: string): any {
  const text = line.trim();
  if (!text.startsWith('{')) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function scanHead(file: string, maxBytes: number, visit: (entry: any) => boolean): Promise<void> {
  const stream = fs.createReadStream(file, { encoding: 'utf8', start: 0, end: maxBytes - 1 });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const entry = parseLine(line);
      if (entry !== undefined && visit(entry)) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function scanAll(file: string, visit: (entry: any) => void): Promise<void> {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const entry = parseLine(line);
      if (entry !== undefined) visit(entry);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function tailEntries(file: string, size: number, maxBytes: number): Promise<any[]> {
  const start = Math.max(0, size - maxBytes);
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.map(parseLine).filter((e) => e !== undefined);
  } finally {
    await handle.close();
  }
}

function claudePrompt(e: any): string | undefined {
  if (e?.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary) return undefined;
  if (e.origin?.kind !== undefined && e.origin.kind !== 'human') return undefined;
  const content = e.message?.content;
  let text: string | undefined;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content) && !content.some((b) => b?.type === 'tool_result')) {
    text = content
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join(' ');
  }
  text = text?.trim();
  return text && !text.startsWith('<') ? text : undefined;
}

/** Reads one Claude conversation file (`~/.claude/projects/<folder>/<session id>.jsonl`). */
export async function readClaudeSession(file: string): Promise<SavedSession | undefined> {
  const id = path.basename(file, '.jsonl');
  if (!UUID.test(id)) return undefined;
  const stat = await fs.promises.stat(file);
  let custom: string | undefined;
  let aiTitle: string | undefined;
  let lastPrompt: string | undefined;
  let branch: string | undefined;
  for (const e of await tailEntries(file, stat.size, TAIL_BYTES)) {
    if (e.type === 'custom-title' && typeof e.customTitle === 'string') custom = e.customTitle;
    else if (e.type === 'ai-title' && typeof e.aiTitle === 'string') aiTitle = e.aiTitle;
    else if (e.type === 'last-prompt' && typeof e.lastPrompt === 'string') lastPrompt = e.lastPrompt;
    if (typeof e.gitBranch === 'string' && e.gitBranch) branch = e.gitBranch;
  }
  let cwd: string | undefined;
  let firstPrompt: string | undefined;
  let firstBranch: string | undefined;
  await scanHead(file, HEAD_BYTES, (e) => {
    if (cwd === undefined && typeof e.cwd === 'string' && e.cwd) cwd = e.cwd;
    if (firstBranch === undefined && typeof e.gitBranch === 'string' && e.gitBranch) firstBranch = e.gitBranch;
    firstPrompt ??= claudePrompt(e);
    return cwd !== undefined && firstPrompt !== undefined;
  });
  if (!cwd) return undefined;
  const name = custom?.trim() && !isAgentComposerLabel(custom.trim()) ? custom.trim() : undefined;
  const title = name || aiTitle?.trim() || firstPrompt || lastPrompt?.trim();
  if (!title || (!firstPrompt && !lastPrompt?.trim())) return undefined;
  branch ??= firstBranch;
  return {
    harness: 'claude',
    id,
    cwd,
    branch: branch === 'HEAD' ? undefined : branch,
    title: oneLine(title),
    name,
    modified: stat.mtimeMs,
  };
}

/** Reads the latest assistant text reply from a Claude JSONL session file. */
export async function readClaudeLastOutput(file: string): Promise<string | undefined> {
  if (!(await isFile(file))) return undefined;
  const stat = await fs.promises.stat(file);
  const entries = await tailEntries(file, stat.size, TAIL_BYTES);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type !== 'assistant' || e.isSidechain) continue;
    const content = e.message?.content;
    if (typeof content === 'string' && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const text = content
        .filter((b: any) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
        .map((b: any) => b.text.trim())
        .join('\n\n')
        .trim();
      if (text) return text;
    }
  }
  return undefined;
}

function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * Aggregates token usage from a Claude Code JSONL transcript.
 * Streaming chunks share `message.id` (or `requestId`); keeping the final entry per id avoids overcounting.
 */
export async function readClaudeUsage(file: string): Promise<AgentUsage | undefined> {
  if (!(await isFile(file))) return undefined;
  const stat = await fs.promises.stat(file);
  interface TurnUsage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost?: number;
  }
  const byTurn = new Map<string, TurnUsage>();
  let fallbackIndex = 0;
  let model: string | undefined;
  let lastContextTokens: number | undefined;

  await scanAll(file, (e) => {
    if (e?.type !== 'assistant') return;
    if (typeof e.message?.model === 'string' && e.message.model.trim()) {
      model = e.message.model.trim();
    }
    const u = e.message?.usage;
    if (!u || typeof u !== 'object') return;
    const input = finiteNum(u.input_tokens) ?? 0;
    const output = finiteNum(u.output_tokens) ?? 0;
    const cacheRead = finiteNum(u.cache_read_input_tokens) ?? 0;
    const cacheWrite = finiteNum(u.cache_creation_input_tokens) ?? 0;
    const cost = finiteNum(e.costUSD) ?? finiteNum(e.total_cost_usd);
    const key =
      typeof e.message?.id === 'string' && e.message.id
        ? `msg:${e.message.id}`
        : typeof e.requestId === 'string' && e.requestId
          ? `req:${e.requestId}`
          : `idx:${fallbackIndex++}`;
    byTurn.set(key, { input, output, cacheRead, cacheWrite, cost });
    const ctx = input + cacheRead + cacheWrite;
    if (ctx > 0) lastContextTokens = ctx;
  });

  if (byTurn.size === 0 && !model) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let costSum = 0;
  let hasCost = false;
  for (const t of byTurn.values()) {
    inputTokens += t.input;
    outputTokens += t.output;
    cachedTokens += t.cacheRead;
    cacheWriteTokens += t.cacheWrite;
    if (t.cost !== undefined) {
      costSum += t.cost;
      hasCost = true;
    }
  }
  const totalTokens = inputTokens + outputTokens + cachedTokens + cacheWriteTokens;
  return {
    ...(model ? { model } : {}),
    inputTokens,
    outputTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    totalTokens,
    ...(lastContextTokens !== undefined ? { contextUsedTokens: lastContextTokens } : {}),
    turns: byTurn.size,
    ...(hasCost ? { costUsd: costSum } : {}),
    source: 'session',
    updatedAt: stat.mtimeMs,
  };
}

function codexPrompt(e: any): string | undefined {
  let text: string | undefined;
  if (e?.type !== 'event_msg') return undefined;
  if (
    e.payload?.type === 'item_completed' &&
    e.payload.item?.type === 'UserMessage' &&
    Array.isArray(e.payload.item.content)
  ) {
    text = e.payload.item.content
      .filter((c: any) => typeof c?.text === 'string')
      .map((c: any) => c.text)
      .join(' ');
  } else if (e.payload?.type === 'user_message' && typeof e.payload.message === 'string') {
    text = e.payload.message;
  }
  const marker = text?.lastIndexOf('## My request for Codex:') ?? -1;
  if (text && marker >= 0) text = text.slice(marker + '## My request for Codex:'.length);
  text = text?.trim();
  return text && !text.startsWith('<') ? text : undefined;
}

function codexInteractive(meta: any): boolean {
  return (meta?.source === 'cli' || meta?.source === 'vscode') && !meta.parent_thread_id;
}

export interface CodexHeadInfo {
  interactive: boolean;
  cwd?: string;
  id?: string;
}

/** Peeks at line 1 (`session_meta`) of a Codex rollout file to check interactivity and working directory. */
export async function readCodexHead(file: string): Promise<CodexHeadInfo> {
  let info: CodexHeadInfo = { interactive: false };
  await scanHead(file, HEAD_BYTES, (e) => {
    const meta = e.type === 'session_meta' ? (e.payload ?? {}) : {};
    info = {
      interactive: codexInteractive(meta) && typeof meta.id === 'string' && typeof meta.cwd === 'string',
      cwd: typeof meta.cwd === 'string' ? meta.cwd : undefined,
      id: typeof meta.id === 'string' ? meta.id : undefined,
    };
    return true;
  });
  return info;
}

/** Reads one Codex conversation file (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`). */
export async function readCodexSession(
  file: string,
  names: ReadonlyMap<string, string> = new Map(),
  wanted: (cwd: string) => boolean = () => true,
): Promise<SavedSession | undefined> {
  const stat = await fs.promises.stat(file);
  let meta: any;
  let skip = false;
  let prompt: string | undefined;
  await scanHead(file, HEAD_BYTES, (e) => {
    if (meta === undefined) {
      meta = e.type === 'session_meta' ? (e.payload ?? {}) : {};
      skip = !codexInteractive(meta) || typeof meta.id !== 'string' || typeof meta.cwd !== 'string' || !wanted(meta.cwd);
      return skip;
    }
    prompt = codexPrompt(e);
    return prompt !== undefined;
  });
  if (skip || !meta) return undefined;
  const name = names.get(meta.id)?.trim() || undefined;
  if (!prompt && !name) return undefined;
  const branch = typeof meta.git?.branch === 'string' && meta.git.branch ? meta.git.branch : undefined;
  return {
    harness: 'codex',
    id: meta.id,
    cwd: meta.cwd,
    branch,
    title: oneLine(name ?? prompt!),
    name,
    modified: stat.mtimeMs,
  };
}

/** Reads the latest assistant reply from a Codex rollout JSONL file. */
export async function readCodexLastOutput(file: string): Promise<string | undefined> {
  if (!(await isFile(file))) return undefined;
  const stat = await fs.promises.stat(file);
  const entries = await tailEntries(file, stat.size, TAIL_BYTES);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === 'event_msg') {
      if (e.payload?.type === 'agent_message' && typeof e.payload.message === 'string' && e.payload.message.trim()) {
        return e.payload.message.trim();
      }
      if (
        e.payload?.type === 'item_completed' &&
        e.payload.item?.type === 'AgentMessage' &&
        Array.isArray(e.payload.item.content)
      ) {
        const text = e.payload.item.content
          .filter((c: any) => typeof c?.text === 'string' && c.text.trim())
          .map((c: any) => c.text.trim())
          .join('\n\n')
          .trim();
        if (text) return text;
      }
    } else if (
      e?.type === 'response_item' &&
      e.payload?.type === 'message' &&
      e.payload.role === 'assistant' &&
      Array.isArray(e.payload.content)
    ) {
      const text = e.payload.content
        .filter((c: any) => (c?.type === 'output_text' || c?.type === 'text') && typeof c.text === 'string' && c.text.trim())
        .map((c: any) => c.text.trim())
        .join('\n\n')
        .trim();
      if (text) return text;
    }
  }
  return undefined;
}

/** Reads cumulative and latest-turn token usage from a Codex rollout JSONL file. */
export async function readCodexUsage(file: string): Promise<AgentUsage | undefined> {
  if (!(await isFile(file))) return undefined;
  const stat = await fs.promises.stat(file);
  let model: string | undefined;
  let total: any;
  let last: any;
  let contextWindowSize: number | undefined;
  let turns = 0;

  await scanAll(file, (e) => {
    if (e?.type === 'session_meta' || e?.type === 'turn_context') {
      if (typeof e.payload?.model === 'string' && e.payload.model.trim()) model = e.payload.model.trim();
    }
    if (e?.type === 'event_msg') {
      if (e.payload?.type === 'token_count' && e.payload.info) {
        if (e.payload.info.total_token_usage) total = e.payload.info.total_token_usage;
        if (e.payload.info.last_token_usage) last = e.payload.info.last_token_usage;
        const cw = finiteNum(e.payload.info.model_context_window);
        if (cw && cw > 0) contextWindowSize = cw;
      } else if (
        e.payload?.type === 'agent_message' ||
        (e.payload?.type === 'item_completed' && e.payload.item?.type === 'AgentMessage')
      ) {
        turns++;
      }
    }
  });

  if (!total && !last && !model) return undefined;
  const inputTokens = finiteNum(total?.input_tokens);
  const cachedTokens = finiteNum(total?.cached_input_tokens);
  const cacheWriteTokens = finiteNum(total?.cache_write_input_tokens);
  const outputTokens = finiteNum(total?.output_tokens);
  const reasoningTokens = finiteNum(total?.reasoning_output_tokens);
  const totalTokens =
    finiteNum(total?.total_tokens) ??
    (inputTokens !== undefined || outputTokens !== undefined ? (inputTokens ?? 0) + (outputTokens ?? 0) : undefined);

  const lastIn = finiteNum(last?.input_tokens);
  const lastOut = finiteNum(last?.output_tokens);
  const contextUsedTokens = lastIn !== undefined ? lastIn + (lastOut ?? 0) : undefined;
  const contextUsedPercent =
    contextUsedTokens !== undefined && contextWindowSize
      ? Math.round((contextUsedTokens / contextWindowSize) * 10_000) / 100
      : undefined;

  return {
    ...(model ? { model } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined && cachedTokens > 0 ? { cachedTokens } : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextWindowSize ? { contextWindowSize } : {}),
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextUsedPercent !== undefined ? { contextUsedPercent } : {}),
    ...(turns > 0 ? { turns } : {}),
    source: 'session',
    updatedAt: stat.mtimeMs,
  };
}

/** Codex's names for its conversations (`session_index.jsonl`); later entries win. */
export async function codexNames(home: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let text: string;
  try {
    text = await fs.promises.readFile(path.join(home, 'session_index.jsonl'), 'utf8');
  } catch {
    return names;
  }
  for (const line of text.split('\n')) {
    const e = parseLine(line);
    if (typeof e?.id === 'string' && typeof e.thread_name === 'string' && e.thread_name.trim()) {
      names.set(e.id, e.thread_name);
    }
  }
  return names;
}

function antigravityPrompt(e: any): string | undefined {
  if (e?.type !== 'USER_INPUT') return undefined;
  if (e.source !== undefined && e.source !== 'USER_EXPLICIT' && e.source !== 'USER_INPUT') return undefined;
  if (typeof e.content !== 'string') return undefined;
  const wrapped = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(e.content);
  let text = wrapped ? wrapped[1] : e.content.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*$/i, '');
  text = text.trim();
  return text && !text.startsWith('<') ? text : undefined;
}

export interface AntigravitySessionMeta {
  id?: string;
  cwd: string;
  fallbackTitle?: string;
}

/** Reads one Antigravity transcript (`~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`). */
export async function readAntigravitySession(file: string, meta?: AntigravitySessionMeta): Promise<SavedSession | undefined> {
  const id = meta?.id ?? path.basename(path.resolve(file, '..', '..', '..'));
  if (!UUID.test(id)) return undefined;
  if (!meta?.cwd) return undefined;
  const stat = await fs.promises.stat(file);
  let firstPrompt: string | undefined;
  await scanHead(file, HEAD_BYTES, (e) => {
    firstPrompt ??= antigravityPrompt(e);
    return firstPrompt !== undefined;
  });
  const title = firstPrompt || meta.fallbackTitle?.trim();
  if (!title) return undefined;
  return { harness: 'antigravity', id, cwd: meta.cwd, title: oneLine(title), modified: stat.mtimeMs };
}

/** Reads the latest assistant reply from an Antigravity transcript (`transcript_full.jsonl` preferred). */
export async function readAntigravityLastResponse(transcriptPath: string): Promise<string | undefined> {
  const full = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const candidates =
    path.basename(transcriptPath) === 'transcript_full.jsonl' ? [transcriptPath] : [full, transcriptPath];

  for (const file of candidates) {
    if (!(await isFile(file))) continue;
    const stat = await fs.promises.stat(file);
    const entries = await tailEntries(file, stat.size, TAIL_BYTES);
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.type !== 'PLANNER_RESPONSE') continue;
      const text = typeof e.content === 'string' ? e.content : typeof e.response === 'string' ? e.response : undefined;
      if (text?.trim()) return text.trim();
    }
  }
  return undefined;
}

/** Reads turn counts and logged token usage from an Antigravity transcript as a fallback when no live hook usage is stored. */
export async function readAntigravityUsage(transcriptPath: string): Promise<AgentUsage | undefined> {
  if (!(await isFile(transcriptPath))) return undefined;
  const stat = await fs.promises.stat(transcriptPath);
  let turns = 0;
  let model: string | undefined;
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let hasTokens = false;
  let lastContextTokens: number | undefined;

  await scanAll(transcriptPath, (e) => {
    if (e?.type !== 'PLANNER_RESPONSE') return;
    turns++;
    if (typeof e.model === 'string' && e.model.trim()) model = e.model.trim();
    const u =
      e.usage && typeof e.usage === 'object'
        ? e.usage
        : e.token_usage && typeof e.token_usage === 'object'
          ? e.token_usage
          : undefined;
    const inp = finiteNum(e.input_tokens) ?? finiteNum(u?.input_tokens) ?? finiteNum(u?.prompt_tokens);
    const cacheRead =
      finiteNum(e.cache_read_tokens) ??
      finiteNum(u?.cache_read_tokens) ??
      finiteNum(u?.cache_read_input_tokens) ??
      finiteNum(u?.cached_tokens);
    const out = finiteNum(e.output_tokens) ?? finiteNum(u?.output_tokens) ?? finiteNum(u?.completion_tokens);
    if (inp !== undefined || cacheRead !== undefined || out !== undefined) {
      inputTokens += inp ?? 0;
      cachedTokens += cacheRead ?? 0;
      outputTokens += out ?? 0;
      hasTokens = true;
      const ctx = (inp ?? 0) + (cacheRead ?? 0);
      if (ctx > 0) lastContextTokens = ctx;
    }
  });

  if (!turns && !hasTokens && !model) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(hasTokens
      ? {
          inputTokens,
          outputTokens,
          ...(cachedTokens > 0 ? { cachedTokens } : {}),
          totalTokens: inputTokens + cachedTokens + outputTokens,
          ...(lastContextTokens !== undefined ? { contextUsedTokens: lastContextTokens } : {}),
        }
      : {}),
    ...(turns > 0 ? { turns } : {}),
    source: 'session',
    updatedAt: stat.mtimeMs,
  };
}

async function listDir(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(file)).isFile();
  } catch {
    return false;
  }
}

async function antigravityTranscriptFile(home: string, id: string): Promise<string | undefined> {
  const logs = path.join(home, 'brain', id, '.system_generated', 'logs');
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const file = path.join(logs, name);
    if (await isFile(file)) return file;
  }
  return undefined;
}

/** Locates the session transcript file for one agent, once the harness has written it. */
export async function findSessionFile(
  homes: SessionHomes,
  harness: HarnessId,
  id: string,
  cwd: string,
): Promise<string | undefined> {
  if (harness === 'claude') {
    if (!UUID.test(id)) return undefined;
    const root = path.join(homes.claude, 'projects');
    const exact = path.join(root, claudeProjectDir(cwd), `${id}.jsonl`);
    if (await isFile(exact)) return exact;
    const prefix = claudeProjectDir(cwd).slice(0, 200).toLowerCase();
    for (const dir of await listDir(root)) {
      const file = path.join(root, dir.name, `${id}.jsonl`);
      if (dir.isDirectory() && dir.name.toLowerCase().startsWith(prefix) && (await isFile(file))) return file;
    }
    return undefined;
  }
  if (harness === 'antigravity') {
    if (!UUID.test(id)) return undefined;
    return antigravityTranscriptFile(homes.antigravity, id);
  }
  const suffix = `-${id}.jsonl`;
  const walk = async (dir: string, depth: number): Promise<string | undefined> => {
    const entries = (await listDir(dir)).sort((a, b) => b.name.localeCompare(a.name));
    for (const f of entries) {
      const p = path.join(dir, f.name);
      if (f.isDirectory() && depth < 4) {
        const found = await walk(p, depth + 1);
        if (found) return found;
      } else if (f.isFile() && f.name.startsWith('rollout-') && f.name.endsWith(suffix)) {
        return p;
      }
    }
    return undefined;
  };
  return id ? walk(path.join(homes.codex, 'sessions'), 0) : undefined;
}

/** Reads the latest assistant text output from a harness's saved session file. */
export async function readSessionLastOutput(
  homes: SessionHomes,
  harness: HarnessId,
  sessionId: string | undefined,
  cwd: string,
): Promise<string | undefined> {
  if (!sessionId) return undefined;
  const file = await findSessionFile(homes, harness, sessionId, cwd);
  if (!file) return undefined;
  if (harness === 'claude') return readClaudeLastOutput(file);
  if (harness === 'codex') return readCodexLastOutput(file);
  return readAntigravityLastResponse(file);
}

/** Reads token/context usage from a harness's saved session file. */
export async function readSessionUsage(
  homes: SessionHomes,
  harness: HarnessId,
  sessionId: string | undefined,
  cwd: string,
): Promise<AgentUsage | undefined> {
  if (!sessionId) return undefined;
  const file = await findSessionFile(homes, harness, sessionId, cwd);
  if (!file) return undefined;
  if (harness === 'claude') return readClaudeUsage(file);
  if (harness === 'codex') return readCodexUsage(file);
  return readAntigravityUsage(file);
}

export { isInside };
