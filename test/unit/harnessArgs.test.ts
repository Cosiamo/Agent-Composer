import { test } from 'node:test';
import assert from 'node:assert/strict';
import { antigravityArgs, claudeArgs, codexArgs, TOKEN_ENV } from '../../src/core/harnessArgs';

const base = {
  serverPort: 4567,
  token: 'super-secret-token',
  agentId: 'agent-1',
  hookKey: 'hook-key-1',
  label: 'Claude · master',
  sessionId: '11111111-1111-4111-8111-111111111111',
  conversationStarted: false,
};

test('claudeArgs passes session-id or resume and never puts the window token on the command line', () => {
  const fresh = claudeArgs(base);
  assert.equal(fresh[0], '--session-id');
  assert.equal(fresh[1], base.sessionId);
  assert.ok(!fresh.join(' ').includes(base.token));
  assert.ok(fresh.join(' ').includes(`\${${TOKEN_ENV}}`));

  const resumed = claudeArgs({ ...base, conversationStarted: true, name: 'Auth flow' });
  assert.equal(resumed[0], '--resume');
  assert.equal(resumed[3], 'Auth flow');
});

test('codexArgs configures notify hook, MCP server, and optional resume', () => {
  const fresh = codexArgs(base);
  assert.ok(!fresh.includes('resume'));
  assert.ok(fresh.some((a) => a.includes('mcp_servers.agent_composer.url=')));
  assert.ok(!fresh.join(' ').includes(base.token));

  const resumed = codexArgs({ ...base, conversationStarted: true, sessionId: 'thread-42' });
  assert.equal(resumed[0], 'resume');
  assert.equal(resumed[1], 'thread-42');
});

test('antigravityArgs configures session-only title hook and optional conversation resume', () => {
  const win = antigravityArgs(base, 'win32');
  assert.ok(win.includes('--settings'));
  assert.ok(win[1].includes('-o NUL'));
  assert.ok(!win.join(' ').includes(base.token));

  const mac = antigravityArgs({ ...base, conversationStarted: true, sessionId: 'conv-9' }, 'darwin');
  assert.equal(mac[0], '--conversation');
  assert.equal(mac[1], 'conv-9');
  assert.ok(mac[3].includes('-o /dev/null'));
});
