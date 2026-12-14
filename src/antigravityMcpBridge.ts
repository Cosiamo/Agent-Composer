import * as http from 'http';
import * as https from 'https';
import * as readline from 'readline';
import { MCP_URL_ENV, TOKEN_ENV } from './core/harnessArgs';

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface BridgeHttpResult {
  status: number;
  contentType: string;
  body: string;
}

export type BridgePost = (url: string, token: string, payload: string) => Promise<BridgeHttpResult>;

/** POSTs a JSON-RPC request to Agent Composer's Streamable HTTP MCP endpoint. */
export function defaultPost(urlStr: string, token: string, payload: string): Promise<BridgeHttpResult> {
  const url = new URL(urlStr);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] ?? ''),
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('Agent Composer MCP request timed out')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function extractResponses(result: BridgeHttpResult): string[] {
  const text = result.body.trim();
  if (!text) return [];
  if (result.contentType.includes('text/event-stream')) {
    const out: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      try {
        out.push(JSON.stringify(JSON.parse(data)));
      } catch {
        // ignore non-JSON SSE lines
      }
    }
    return out;
  }
  try {
    return [JSON.stringify(JSON.parse(text))];
  } catch {
    return [];
  }
}

/**
 * Handles one JSON-RPC message over stdio. Outside Agent Composer (when env vars aren't set),
 * responds cleanly with an empty tool list so standalone Antigravity sessions stay healthy.
 */
export async function handleMcpMessage(
  msg: JsonRpcMessage,
  env: NodeJS.ProcessEnv = process.env,
  post: BridgePost = defaultPost,
): Promise<string[]> {
  const hasId = msg.id !== undefined && msg.id !== null;
  const mcpUrl = env[MCP_URL_ENV]?.trim();
  const token = env[TOKEN_ENV]?.trim();

  if (!mcpUrl || !token) {
    if (!hasId) return [];
    if (msg.method === 'initialize') {
      const protocolVersion =
        typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-03-26';
      return [
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'agent-composer', version: '0.1.0' },
          },
        }),
      ];
    }
    if (msg.method === 'tools/list') {
      return [JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } })];
    }
    if (msg.method === 'ping') {
      return [JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })];
    }
    return [
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Agent Composer is not active in this session.' },
      }),
    ];
  }

  try {
    const res = await post(mcpUrl, token, JSON.stringify(msg));
    if (res.status >= 200 && res.status < 300) {
      const lines = extractResponses(res);
      if (lines.length || !hasId) return lines;
    }
    if (!hasId) return [];
    return [
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `Agent Composer MCP server returned HTTP ${res.status}` },
      }),
    ];
  } catch (err) {
    if (!hasId) return [];
    return [
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `Couldn't reach Agent Composer: ${(err as Error).message}` },
      }),
    ];
  }
}

export function startBridge(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    void handleMcpMessage(msg).then((responses) => {
      for (const out of responses) process.stdout.write(`${out}\n`);
    });
  });
}

if (typeof require !== 'undefined' && require.main === module) {
  startBridge();
}
