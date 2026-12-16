import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  claudeProjectDir,
  oneLine,
  readAntigravityLastResponse,
  readAntigravitySession,
  readAntigravityUsage,
  readClaudeLastOutput,
  readClaudeSession,
  readClaudeUsage,
  readCodexLastOutput,
  readCodexSession,
  readCodexUsage,
  readSessionLastOutput,
  readSessionUsage,
  sessionHomes,
  timeAgo,
} from '../../src/core/sessions';
import { SessionTitles } from '../../src/core/sessionTitles';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sess-'));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const jsonl = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';

function writeClaude(home: string, cwd: string, id: string, entries: object[]): string {
  const dir = path.join(home, 'projects', claudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, jsonl(entries));
  return file;
}

function writeCodex(home: string, id: string, meta: object, entries: object[]): string {
  const dir = path.join(home, 'sessions', '2026', '12', '14');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-14T10-00-00-${id}.jsonl`);
  fs.writeFileSync(file, jsonl([{ type: 'session_meta', payload: meta }, ...entries]));
  return file;
}

function writeAgy(home: string, id: string, entries: object[], name = 'transcript.jsonl'): string {
  const dir = path.join(home, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, jsonl(entries));
  return file;
}

test('Claude session parsing extracts topic title, latest output, and deduplicated token usage', async () => {
  const home = tempDir();
  const cwd = path.join(os.tmpdir(), 'demo-repo');
  const sid = uuid(1);
  const file = writeClaude(home, cwd, sid, [
    { type: 'user', cwd, gitBranch: 'master', message: { role: 'user', content: 'Implement git diff pill' } },
    // Two streaming chunks for the same message.id — only the final chunk should be counted!
    {
      type: 'assistant',
      cwd,
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'Working...' }],
        usage: { input_tokens: 100, output_tokens: 2, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 },
      },
    },
    {
      type: 'assistant',
      cwd,
      costUSD: 0.015,
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'Added the git diff pill.' }],
        usage: { input_tokens: 100, output_tokens: 120, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 },
      },
    },
    {
      type: 'assistant',
      cwd,
      costUSD: 0.01,
      message: {
        id: 'msg_2',
        model: 'claude-sonnet-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'All tests pass.' }],
        usage: { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 },
      },
    },
    { type: 'ai-title', aiTitle: 'Git diff pill button' },
  ]);

  const sess = await readClaudeSession(file);
  assert.equal(sess?.title, 'Git diff pill button');
  assert.equal(await readClaudeLastOutput(file), 'All tests pass.');

  const usage = await readClaudeUsage(file);
  assert.equal(usage?.model, 'claude-sonnet-4-6');
  assert.equal(usage?.turns, 2);
  assert.equal(usage?.inputTokens, 300);
  assert.equal(usage?.outputTokens, 200);
  assert.equal(usage?.cachedTokens, 1300);
  assert.equal(usage?.cacheWriteTokens, 50);
  assert.equal(usage?.totalTokens, 1850);
  assert.equal(usage?.contextUsedTokens, 1000);
  assert.ok(Math.abs((usage?.costUsd ?? 0) - 0.025) < 1e-6);

  const homes = { claude: home, codex: tempDir(), antigravity: tempDir() };
  assert.equal(await readSessionLastOutput(homes, 'claude', sid, cwd), 'All tests pass.');
  assert.equal((await readSessionUsage(homes, 'claude', sid, cwd))?.totalTokens, 1850);

  fs.rmSync(home, { recursive: true, force: true });
});

test('Codex session parsing extracts title, latest output, and token_count usage', async () => {
  const home = tempDir();
  const cwd = path.join(os.tmpdir(), 'demo-repo');
  const sid = uuid(2);
  const file = writeCodex(
    home,
    sid,
    { id: sid, cwd, source: 'cli', model: 'gpt-5.4-codex', git: { branch: 'canary' } },
    [
      { type: 'event_msg', payload: { type: 'user_message', message: 'Fix branch checkout' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'Checked out branch cleanly.' } },
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 10000,
              cached_input_tokens: 4000,
              output_tokens: 1500,
              reasoning_output_tokens: 300,
              total_tokens: 11500,
            },
            last_token_usage: { input_tokens: 6000, output_tokens: 400 },
            model_context_window: 200000,
          },
        },
      },
    ],
  );

  const sess = await readCodexSession(file);
  assert.equal(sess?.title, 'Fix branch checkout');
  assert.equal(await readCodexLastOutput(file), 'Checked out branch cleanly.');

  const usage = await readCodexUsage(file);
  assert.equal(usage?.model, 'gpt-5.4-codex');
  assert.equal(usage?.inputTokens, 10000);
  assert.equal(usage?.cachedTokens, 4000);
  assert.equal(usage?.outputTokens, 1500);
  assert.equal(usage?.reasoningTokens, 300);
  assert.equal(usage?.totalTokens, 11500);
  assert.equal(usage?.contextWindowSize, 200000);
  assert.equal(usage?.contextUsedTokens, 6400);
  assert.equal(usage?.contextUsedPercent, 3.2);
  assert.equal(usage?.turns, 1);

  fs.rmSync(home, { recursive: true, force: true });
});

test('Antigravity session parsing extracts title, untruncated last reply, and fallback usage', async () => {
  const home = tempDir();
  const cwd = path.join(os.tmpdir(), 'demo-repo');
  const sid = uuid(3);
  const compact = writeAgy(home, sid, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nBuild webview sidebar\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', content: 'Short preview', model: 'gemini-3-pro', usage: { input_tokens: 900, output_tokens: 300 } },
  ]);
  writeAgy(
    home,
    sid,
    [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nBuild webview sidebar\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', content: 'Full untruncated sidebar output.' },
    ],
    'transcript_full.jsonl',
  );

  assert.equal((await readAntigravitySession(compact, { cwd }))?.title, 'Build webview sidebar');
  assert.equal(await readAntigravityLastResponse(compact), 'Full untruncated sidebar output.');
  const usage = await readAntigravityUsage(compact);
  assert.equal(usage?.model, 'gemini-3-pro');
  assert.equal(usage?.totalTokens, 1200);
  assert.equal(usage?.turns, 1);

  // Real Antigravity CLI transcripts log top-level input_tokens, cache_read_tokens, and output_tokens per step
  const sidReal = uuid(30);
  const realCompact = writeAgy(home, sidReal, [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nCheck folder lock\n</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 500,
      tool_calls: [{ name: 'run_command' }],
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 3000,
      cache_read_tokens: 40000,
      output_tokens: 100,
      content: 'Stopped the lingering process.',
    },
  ]);
  const realUsage = await readAntigravityUsage(realCompact);
  assert.equal(realUsage?.model, 'gemini-4-neon-xhigh');
  assert.equal(realUsage?.inputTokens, 13000);
  assert.equal(realUsage?.cachedTokens, 40000);
  assert.equal(realUsage?.outputTokens, 600);
  assert.equal(realUsage?.totalTokens, 53600);
  assert.equal(realUsage?.contextUsedTokens, 43000);
  assert.equal(realUsage?.turns, 2);
  assert.equal(await readAntigravityLastResponse(realCompact), 'Stopped the lingering process.');

  fs.rmSync(home, { recursive: true, force: true });
});

test('SessionTitles caches titles and refreshes when the transcript updates', async () => {
  const claudeHome = tempDir();
  const homes = { claude: claudeHome, codex: tempDir(), antigravity: tempDir() };
  const cwd = path.join(os.tmpdir(), 'demo-repo');
  const sid = uuid(4);
  let clock = 10_000;
  const titles = new SessionTitles(homes, () => clock);

  const file = writeClaude(claudeHome, cwd, sid, [
    { type: 'user', cwd, message: { role: 'user', content: 'Initial prompt topic' } },
  ]);
  assert.equal(await titles.refresh([{ harness: 'claude', sessionId: sid, cwd }]), true);
  assert.equal(titles.title({ harness: 'claude', sessionId: sid, cwd }), 'Initial prompt topic');

  // Unchanged file returns false
  clock += 5000;
  assert.equal(await titles.refresh([{ harness: 'claude', sessionId: sid, cwd }]), false);

  // Appending ai-title updates the one-line summary
  fs.appendFileSync(file, `${JSON.stringify({ type: 'ai-title', aiTitle: 'Polished topic summary' })}\n`);
  clock += 5000;
  assert.equal(await titles.refresh([{ harness: 'claude', sessionId: sid, cwd }]), true);
  assert.equal(titles.title({ harness: 'claude', sessionId: sid, cwd }), 'Polished topic summary');

  assert.equal(oneLine('  hello\n   world  '), 'hello world');
  assert.equal(timeAgo(10_000, 20_000), 'just now');
  assert.ok(sessionHomes({}, '/home/dev').claude.endsWith('.claude'));

  fs.rmSync(claudeHome, { recursive: true, force: true });
});
