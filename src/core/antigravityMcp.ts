import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const ANTIGRAVITY_MCP_SERVER_NAME = 'agent-composer';

export interface AntigravityMcpEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** Antigravity's global customization directory (`~/.gemini/config`, or `$GEMINI_HOME/config`). */
export function geminiConfigDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const root = env.GEMINI_HOME?.trim() || path.join(home, '.gemini');
  return path.join(root, 'config');
}

/** Global Antigravity MCP configuration file (`~/.gemini/config/mcp_config.json`). */
export function antigravityMcpConfigPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(geminiConfigDir(env, home), 'mcp_config.json');
}

export type EnsureMcpResult = 'unchanged' | 'updated' | 'skipped-invalid';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Ensures Antigravity's global `mcp_config.json` registers the bundled stdio-to-HTTP bridge under
 * `mcpServers['agent-composer']`. All other entries and top-level keys are preserved, and an unreadable or
 * malformed user config file is never overwritten.
 */
export function ensureAntigravityMcpServer(
  configPath: string,
  bridgeScriptPath: string,
  nodeExecPath: string = process.execPath,
  useElectronRunAsNode = 'electron' in process.versions,
): EnsureMcpResult {
  const desired: AntigravityMcpEntry = {
    command: nodeExecPath,
    args: [bridgeScriptPath],
    ...(useElectronRunAsNode ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
  };

  let doc: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    let raw: string;
    try {
      raw = fs.readFileSync(configPath, 'utf8');
    } catch {
      return 'skipped-invalid';
    }
    if (raw.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return 'skipped-invalid';
      }
      if (!isRecord(parsed)) return 'skipped-invalid';
      if (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)) return 'skipped-invalid';
      doc = parsed;
    }
  }

  const servers: Record<string, unknown> = isRecord(doc.mcpServers) ? { ...doc.mcpServers } : {};
  const existing = servers[ANTIGRAVITY_MCP_SERVER_NAME];
  if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(desired)) {
    return 'unchanged';
  }

  servers[ANTIGRAVITY_MCP_SERVER_NAME] = desired;
  const next = { ...doc, mcpServers: servers };
  const serialized = `${JSON.stringify(next, null, 2)}\n`;

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, configPath);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    fs.writeFileSync(configPath, serialized, 'utf8');
  }
  return 'updated';
}
