import * as http from 'http';
import type { RegistryEntry } from '../core/registry';

export const PEER_TIMEOUT_MS = 1500;

function request<T>(entry: RegistryEntry, method: string, urlPath: string, body?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: entry.port,
        path: urlPath,
        method,
        headers: {
          Authorization: `Bearer ${entry.token}`,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          clearTimeout(timer);
          const status = res.statusCode ?? 0;
          let parsed: any;
          try {
            parsed = data ? JSON.parse(data) : undefined;
          } catch {
            parsed = undefined;
          }
          if (status >= 200 && status < 300) resolve(parsed as T);
          else reject(new Error(parsed?.error ?? `HTTP ${status}`));
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('peer timed out')), PEER_TIMEOUT_MS);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export function peerGet<T>(entry: RegistryEntry, urlPath: string): Promise<T> {
  return request<T>(entry, 'GET', urlPath);
}

export function peerPost<T>(entry: RegistryEntry, urlPath: string, body: unknown): Promise<T> {
  return request<T>(entry, 'POST', urlPath, body);
}
