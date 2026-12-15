import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import * as http from 'http';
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
  const winSettings = JSON.parse(win[1]);
  assert.ok(winSettings.title.command.includes('-o NUL'));
  assert.ok(!winSettings.title.command.includes('"'), 'Windows cmd /c command must not embed double quotes');
  assert.ok(!win.join(' ').includes(base.token));

  const mac = antigravityArgs({ ...base, conversationStarted: true, sessionId: 'conv-9' }, 'darwin');
  assert.equal(mac[0], '--conversation');
  assert.equal(mac[1], 'conv-9');
  const macSettings = JSON.parse(mac[3]);
  assert.ok(macSettings.title.command.includes('-o /dev/null'));
  assert.ok(macSettings.title.command.includes('"http://127.0.0.1:'));
});

test('antigravityArgs title hook command delivers JSON via platform shell (cmd /c on win32, sh -c on POSIX)', async () => {
  let receivedUrl: string | undefined;
  let receivedBody = '';
  const server = http.createServer((req, res) => {
    receivedUrl = req.url;
    req.on('data', (chunk) => {
      receivedBody += chunk.toString('utf8');
    });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const args = antigravityArgs({ ...base, serverPort: port }, process.platform);
    const settingsJson = args[args.indexOf('--settings') + 1];
    const command: string = JSON.parse(settingsJson).title.command;
    const payload = JSON.stringify({
      agent_state: 'working',
      conversation_id: '11111111-1111-4111-8111-111111111111',
      conversation_title: 'Rust Crate Refactoring And Summary',
    });

    const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
    const shellArgs = process.platform === 'win32' ? ['/c', command] : ['-c', command];
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(shell, shellArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
      child.stdin.end(payload);
    });

    assert.equal(exitCode, 0, 'title hook curl command exits 0 through platform shell');
    assert.equal(receivedUrl, `/hooks/${base.agentId}?key=${base.hookKey}`);
    assert.deepEqual(JSON.parse(receivedBody), JSON.parse(payload));
  } finally {
    server.close();
  }
});
