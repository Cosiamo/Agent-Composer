import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fallbackAfterFailedStart } from '../../src/core/fallback';
import { bracketedPaste, insertableText, MAX_INSERT_CHARS } from '../../src/core/insertText';
import { formatPointer } from '../../src/core/reference';
import { antigravityMcpConfigPath, ensureAntigravityMcpServer } from '../../src/core/antigravityMcp';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

test('fallbackAfterFailedStart flips Claude resume/new and clears Codex/Antigravity resume', () => {
  assert.deepEqual(
    fallbackAfterFailedStart({ harness: 'claude', sessionId: 'old', conversationStarted: true }, () => 'new-id'),
    { conversationStarted: false, sessionId: 'new-id' },
  );
  assert.deepEqual(
    fallbackAfterFailedStart({ harness: 'claude', sessionId: 'old', conversationStarted: false }, () => 'new-id'),
    { conversationStarted: true },
  );
  assert.deepEqual(
    fallbackAfterFailedStart({ harness: 'codex', sessionId: 't1', conversationStarted: true }, () => 'unused'),
    { conversationStarted: false, sessionId: undefined },
  );
  assert.equal(
    fallbackAfterFailedStart({ harness: 'antigravity', sessionId: undefined, conversationStarted: false }, () => 'unused'),
    undefined,
  );
});

test('insertableText rejects control characters and oversized text; bracketedPaste wraps safely', () => {
  assert.equal(insertableText('hello world'), 'hello world');
  assert.equal(insertableText(''), undefined);
  assert.equal(insertableText('line1\nline2'), undefined);
  assert.equal(insertableText('\x1b[31mred'), undefined);
  assert.equal(insertableText('a'.repeat(MAX_INSERT_CHARS + 1)), undefined);
  assert.equal(bracketedPaste('@src/a.ts '), '\x1b[200~@src/a.ts \x1b[201~');
});

test('formatPointer formats relative mentions for Claude and backticked paths for Codex/Antigravity', () => {
  assert.equal(formatPointer('claude', '/repo/src/app.ts', '/repo', { start: 10, end: 20 }), '@src/app.ts#L10-20 ');
  assert.equal(formatPointer('claude', '/repo/src/my file.ts', '/repo', { start: 5, end: 5 }), '`src/my file.ts` (line 5) ');
  assert.equal(formatPointer('codex', '/repo/src/app.ts', '/repo', { start: 1, end: 3 }), '`src/app.ts` (lines 1-3) ');
  assert.equal(formatPointer('antigravity', '/other/x.ts', '/repo'), '`/other/x.ts` ');
});

test('ensureAntigravityMcpServer preserves existing servers and skips malformed JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-agymcp-'));
  const cfg = antigravityMcpConfigPath({ GEMINI_HOME: dir });
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x', args: [] } } }));

  assert.equal(ensureAntigravityMcpServer(cfg, '/bridge.js', '/node', true), 'updated');
  assert.equal(ensureAntigravityMcpServer(cfg, '/bridge.js', '/node', true), 'unchanged');

  const saved = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  assert.equal(saved.theme, 'dark');
  assert.deepEqual(saved.mcpServers.other, { command: 'x', args: [] });
  assert.deepEqual(saved.mcpServers['agent-composer'], {
    command: '/node',
    args: ['/bridge.js'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  });

  fs.writeFileSync(cfg, '{bad json');
  assert.equal(ensureAntigravityMcpServer(cfg, '/bridge.js', '/node', false), 'skipped-invalid');
  assert.equal(fs.readFileSync(cfg, 'utf8'), '{bad json');

  fs.rmSync(dir, { recursive: true, force: true });
});
