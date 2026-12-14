import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The `claude` CLI bundled in the Claude Code extension (`anthropic.claude-code`). */
export function claudeExecutable(extensionPath: string, platform: NodeJS.Platform): string | undefined {
  const exe = path.join(extensionPath, 'resources', 'native-binary', platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(exe) ? exe : undefined;
}

export function codexPlatformDir(platform: NodeJS.Platform, arch: string): string {
  const osName = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
  const cpu = arch === 'arm64' ? 'aarch64' : 'x86_64';
  return `${osName}-${cpu}`;
}

/** The `codex` CLI bundled in the Codex extension (`openai.chatgpt`). */
export function codexExecutable(extensionPath: string, platform: NodeJS.Platform, arch: string): string | undefined {
  const name = platform === 'win32' ? 'codex.exe' : 'codex';
  const bin = path.join(extensionPath, 'bin');
  const preferred = path.join(bin, codexPlatformDir(platform, arch), name);
  if (fs.existsSync(preferred)) return preferred;
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(bin);
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    const candidate = path.join(bin, dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * The Antigravity CLI (`agy`), located at its standard installer path (`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows,
 * `~/.local/bin/agy` on macOS/Linux) or anywhere on `PATH`.
 */
export function antigravityExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): string | undefined {
  const isWin = platform === 'win32';
  const name = isWin ? 'agy.exe' : 'agy';
  const standard = isWin
    ? path.join(env.LOCALAPPDATA?.trim() || path.join(home, 'AppData', 'Local'), 'agy', 'bin', name)
    : path.join(home, '.local', 'bin', name);
  if (isFile(standard)) return standard;

  const rawPath = env.PATH ?? env.Path ?? '';
  const sep = isWin ? ';' : ':';
  for (const entry of rawPath.split(sep)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}
