import * as path from 'path';

/** Path comparison that ignores case and slash style on Windows. */
export function samePath(a: string, b: string): boolean {
  return normPath(a) === normPath(b);
}

export function normPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `child` is `parent` or inside it. */
export function isInside(child: string, parent: string): boolean {
  const c = normPath(child);
  const p = normPath(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
