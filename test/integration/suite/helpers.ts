import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentComposerApi } from '../../../src/extension';

export async function getApi(): Promise<AgentComposerApi> {
  const ext = vscode.extensions.getExtension<AgentComposerApi>('local.agent-composer');
  if (!ext) throw new Error('extension not found');
  return ext.activate();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(cond: () => boolean, timeoutMs = 8000, what = 'condition'): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

export const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').toLowerCase();

export function request(
  port: number,
  method: string,
  urlPath: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; body: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload
            ? {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let parsed: any = data;
          try {
            parsed = data ? JSON.parse(data) : undefined;
          } catch {
            // keep raw
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function mcpCall(api: AgentComposerApi, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await request(
    api.server.port,
    'POST',
    '/mcp',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    api.token,
  );
  if (r.status !== 200 || !r.body?.result) throw new Error(`MCP call failed: ${r.status} ${JSON.stringify(r.body)}`);
  return JSON.parse(r.body.result.content[0].text);
}
