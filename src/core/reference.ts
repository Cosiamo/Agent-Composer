import * as path from 'path';
import type { HarnessId, LineRange } from '../types';

function pathApi(p: string): typeof path.win32 {
  return /^[a-zA-Z]:[\\/]|\\/.test(p) ? path.win32 : path.posix;
}

/** Path relative to `cwd` (forward slashes) when the file is inside it, otherwise the absolute path as given. */
function displayPath(filePath: string, cwd: string): string {
  const api = pathApi(filePath);
  const isWin = api === path.win32;
  const from = isWin ? cwd.toLowerCase() : cwd;
  const to = isWin ? filePath.toLowerCase() : filePath;
  const rel = api.relative(from, to);
  if (!rel || rel.startsWith('..') || api.isAbsolute(rel)) {
    return filePath;
  }
  const tail = filePath.slice(filePath.length - rel.length);
  return tail.split(api.sep).join('/');
}

/**
 * Text typed into an agent's prompt so it can open the file (and look around it) itself.
 * Always ends with a space so the user can keep typing.
 */
export function formatPointer(harness: HarnessId, filePath: string, agentCwd: string, range?: LineRange): string {
  const shown = displayPath(filePath, agentCwd);
  const canMention = harness === 'claude' && !/[\s#"]/.test(shown);
  if (canMention) {
    const suffix = range ? (range.start === range.end ? `#L${range.start}` : `#L${range.start}-${range.end}`) : '';
    return `@${shown}${suffix} `;
  }
  const lines = range ? (range.start === range.end ? ` (line ${range.start})` : ` (lines ${range.start}-${range.end})`) : '';
  return `\`${shown}\`${lines} `;
}
