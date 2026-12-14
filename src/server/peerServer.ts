import * as http from 'http';
import { timingSafeEqual } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';

export interface HandlerRequest {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  raw: IncomingMessage;
  res: ServerResponse;
}

/** Return a JSON response, or 'handled' if the handler wrote to `res` itself. */
export type HandlerResult = { status: number; json?: unknown } | 'handled';
export type Handler = (req: HandlerRequest) => Promise<HandlerResult>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
  /** Public routes skip the window token; the handler must check its own credentials. */
  public: boolean;
}

export interface RouteOptions {
  public?: boolean;
}

const MAX_BODY = 5 * 1024 * 1024;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function send(res: ServerResponse, status: number, json?: unknown): void {
  if (res.headersSent) return;
  const body = json === undefined ? '' : JSON.stringify(json);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Token-protected JSON HTTP server bound to 127.0.0.1. */
export class PeerServer {
  private readonly routes: Route[] = [];
  private readonly server: http.Server;
  private _port = 0;

  constructor(private readonly token: string) {
    this.server = http.createServer((req, res) => {
      this.dispatch(req, res).catch((err) => send(res, 500, { error: String(err?.message ?? err) }));
    });
  }

  get port(): number {
    return this._port;
  }

  route(method: string, pattern: string, handler: Handler, options: RouteOptions = {}): void {
    this.routes.push({
      method: method.toUpperCase(),
      segments: pattern.split('/').filter(Boolean),
      handler,
      public: !!options.public,
    });
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this._port = (this.server.address() as { port: number }).port;
        resolve(this._port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization ?? '';
    return header.startsWith('Bearer ') && safeEqual(header.slice(7).trim(), this.token);
  }

  private match(method: string, segments: string[]): { route: Route; params: Record<string, string> } | undefined {
    for (const route of this.routes) {
      if (route.method !== method || route.segments.length !== segments.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segments.length; i++) {
        const want = route.segments[i];
        if (want.startsWith(':')) params[want.slice(1)] = decodeURIComponent(segments[i]);
        else if (want !== segments[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { route, params };
    }
    return undefined;
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const found = this.match(method, url.pathname.split('/').filter(Boolean));
    if (!found?.route.public && !this.authorized(req)) {
      send(res, 401, { error: 'unauthorized' });
      return;
    }
    if (!found) {
      send(res, 404, { error: 'not found' });
      return;
    }
    let body: any;
    if (method !== 'GET' && method !== 'HEAD') {
      const text = await readBody(req);
      if (text.trim()) {
        try {
          body = JSON.parse(text);
        } catch {
          send(res, 400, { error: 'invalid JSON body' });
          return;
        }
      }
    }
    const result = await found.route.handler({
      method,
      path: url.pathname,
      params: found.params,
      query: url.searchParams,
      body,
      raw: req,
      res,
    });
    if (result !== 'handled') send(res, result.status, result.json);
  }
}
