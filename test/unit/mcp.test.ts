import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pickDefaultWindow, type ContextSource, type WindowSnapshot } from '../../src/core/pickWindow';
import { Registry } from '../../src/core/registry';
import { PeerServer } from '../../src/server/peerServer';
import { peerGet, peerPost } from '../../src/server/peerClient';
import { mcpHandler } from '../../src/server/mcp';
import { handleMcpMessage } from '../../src/antigravityMcpBridge';
import { MCP_URL_ENV, TOKEN_ENV } from '../../src/core/harnessArgs';

const snap = (id: string, lastActiveAt: number): WindowSnapshot => ({
  windowId: id,
  name: `win-${id}`,
  focused: false,
  lastActiveAt,
  folders: [{ path: `/repos/${id}`, branch: 'master' }],
  activeFile: `/repos/${id}/index.ts`,
  openEditors: [`/repos/${id}/index.ts`],
  selection: { path: `/repos/${id}/index.ts`, startLine: 1, endLine: 2, text: 'const x = 1;', at: lastActiveAt },
});

test('pickDefaultWindow prefers most recently active peer window over self', () => {
  const a = snap('self', 500);
  const b = snap('peer1', 100);
  const c = snap('peer2', 300);
  assert.equal(pickDefaultWindow([a, b, c], 'self')?.windowId, 'peer2');
  assert.equal(pickDefaultWindow([a], 'self')?.windowId, 'self');
});

test('Registry writes, lists live peers, and removes dead or corrupted entries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-reg-'));
  const reg = new Registry(dir, (pid) => pid === 100);
  reg.write({ windowId: 'self', pid: 100, port: 1, token: 't', name: 'Self', folders: [], startedAt: 1 });
  reg.write({ windowId: 'alive', pid: 100, port: 2, token: 't2', name: 'Alive', folders: [], startedAt: 2 });
  reg.write({ windowId: 'dead', pid: 999, port: 3, token: 't3', name: 'Dead', folders: [], startedAt: 3 });
  fs.writeFileSync(path.join(dir, 'bad.json'), 'not-json');

  const peers = reg.listPeers('self');
  assert.deepEqual(peers.map((p) => p.windowId), ['alive']);
  assert.equal(fs.existsSync(path.join(dir, 'dead.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'bad.json')), false);

  reg.remove('self');
  assert.equal(fs.existsSync(path.join(dir, 'self.json')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('PeerServer enforces bearer token and serves MCP tools and Antigravity bridge', async () => {
  const token = 'secret-window-token';
  const server = new PeerServer(token);
  const source: ContextSource = {
    selfId: 'self',
    windows: async () => ({ windows: [snap('self', 100), snap('other', 200)], unreachable: [] }),
    diagnostics: async () => [
      { path: '/repos/other/index.ts', line: 3, column: 1, severity: 'error', message: 'Oops' },
      { path: '/repos/other/index.ts', line: 5, column: 1, severity: 'warning', message: 'Warn' },
    ],
  };

  server.route('GET', '/ping', async () => ({ status: 200, json: { ok: true } }));
  server.route('POST', '/echo/:id', async (req) => ({ status: 200, json: { id: req.params.id, body: req.body } }));
  for (const m of ['POST', 'GET', 'DELETE']) server.route(m, '/mcp', mcpHandler(source));
  const port = await server.listen();

  try {
    const entry = { windowId: 'w', pid: process.pid, port, token, name: 'W', folders: [], startedAt: 1 };
    assert.deepEqual(await peerGet(entry, '/ping'), { ok: true });
    assert.deepEqual(await peerPost(entry, '/echo/abc', { hi: 1 }), { id: 'abc', body: { hi: 1 } });
    await assert.rejects(() => peerGet({ ...entry, token: 'wrong' }, '/ping'), /unauthorized/);

    // Antigravity stdio bridge without env stays silent with empty tools
    const emptyTools = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {});
    assert.deepEqual(JSON.parse(emptyTools[0]).result.tools, []);

    // Antigravity stdio bridge with env forwards to PeerServer MCP endpoint
    const env = { [MCP_URL_ENV]: `http://127.0.0.1:${port}/mcp`, [TOKEN_ENV]: token };
    const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, env);
    const toolNames = JSON.parse(listRes[0]).result.tools.map((t: any) => t.name).sort();
    assert.deepEqual(toolNames, ['get_diagnostics', 'get_selection', 'get_window_context', 'list_windows']);

    const selRes = await handleMcpMessage(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_selection', arguments: {} } },
      env,
    );
    const selData = JSON.parse(JSON.parse(selRes[0]).result.content[0].text);
    assert.equal(selData.windowId, 'other');
    assert.equal(selData.selection.text, 'const x = 1;');

    const diagRes = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_diagnostics', arguments: { minSeverity: 'error' } },
      },
      env,
    );
    const diagData = JSON.parse(JSON.parse(diagRes[0]).result.content[0].text);
    assert.equal(diagData.diagnostics.length, 1);
    assert.equal(diagData.diagnostics[0].severity, 'error');
  } finally {
    await server.close();
  }
});
