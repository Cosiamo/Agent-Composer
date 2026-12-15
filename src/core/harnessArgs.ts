export const TOKEN_ENV = 'AGENT_COMPOSER_TOKEN';
export const MCP_URL_ENV = 'AGENT_COMPOSER_MCP_URL';

export interface LaunchContext {
  serverPort: number;
  /** The window token. Only ever passed through the environment, for MCP. */
  token: string;
  agentId: string;
  /** Per-agent secret that only authorizes status reports for this agent. */
  hookKey: string;
  label: string;
  /** Optional user name for a resumed Claude conversation. */
  name?: string;
  sessionId?: string;
  conversationStarted: boolean;
}

export function hooksUrl(port: number, agentId: string, hookKey: string): string {
  return `http://127.0.0.1:${port}/hooks/${encodeURIComponent(agentId)}?key=${encodeURIComponent(hookKey)}`;
}

/** The agent id identifies the calling tab. The window token guards the endpoint. */
export function mcpUrl(port: number, agentId: string): string {
  return `http://127.0.0.1:${port}/mcp?agent=${encodeURIComponent(agentId)}`;
}

const CLAUDE_HTTP_HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd'];
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

/** Arguments for the bundled `claude` CLI. The window token is read from the environment, never passed on the command line. */
export function claudeArgs(ctx: LaunchContext): string[] {
  if (!ctx.sessionId) {
    throw new Error('Claude agents need a session id');
  }
  const url = hooksUrl(ctx.serverPort, ctx.agentId, ctx.hookKey);
  const httpHook = { type: 'http', url, timeout: 5 };
  const hooks: Record<string, unknown[]> = {
    // Claude ignores http hooks on SessionStart, so pipe the hook input to curl instead.
    SessionStart: [
      {
        hooks: [
          {
            type: 'command',
            command: `curl -s -m 5 -X POST -H "Content-Type: application/json" --data-binary @- "${url}"`,
            timeout: 10,
          },
        ],
      },
    ],
  };
  for (const event of CLAUDE_HTTP_HOOK_EVENTS) {
    hooks[event] = [TOOL_EVENTS.has(event) ? { matcher: '*', hooks: [httpHook] } : { hooks: [httpHook] }];
  }
  const mcp = {
    mcpServers: {
      'agent-composer': {
        type: 'http',
        url: mcpUrl(ctx.serverPort, ctx.agentId),
        headers: { Authorization: `Bearer \${${TOKEN_ENV}}` },
      },
    },
  };
  const session = ctx.conversationStarted ? ['--resume', ctx.sessionId] : ['--session-id', ctx.sessionId];
  // --mcp-config is variadic, so it goes last.
  return [...session, '-n', ctx.name || ctx.label, '--settings', JSON.stringify({ hooks }), '--mcp-config', JSON.stringify(mcp)];
}

/** Arguments for the bundled `codex` CLI. */
export function codexArgs(ctx: LaunchContext): string[] {
  // Codex appends the notify payload (JSON) as the last argument, right after --data-binary.
  const notify = [
    'curl',
    '-s',
    '-m',
    '5',
    '-X',
    'POST',
    '-H',
    'Content-Type: application/json',
    hooksUrl(ctx.serverPort, ctx.agentId, ctx.hookKey),
    '--data-binary',
  ];
  const overrides = [
    `mcp_servers.agent_composer.url=${JSON.stringify(mcpUrl(ctx.serverPort, ctx.agentId))}`,
    `mcp_servers.agent_composer.bearer_token_env_var=${JSON.stringify(TOKEN_ENV)}`,
    'mcp_servers.agent_composer.default_tools_approval_mode="approve"',
    `notify=${JSON.stringify(notify)}`,
  ];
  const resume = ctx.sessionId && ctx.conversationStarted ? ['resume', ctx.sessionId] : [];
  return [...resume, ...overrides.flatMap((o) => ['-c', o])];
}

/**
 * Arguments for the Antigravity CLI (`agy`). Session-only `--settings` hooks `title.command` to POST live
 * session state JSON (including status, title, and context window token usage) without modifying user settings.
 */
export function antigravityArgs(ctx: LaunchContext, platform: NodeJS.Platform = process.platform): string[] {
  const url = hooksUrl(ctx.serverPort, ctx.agentId, ctx.hookKey);
  // On Windows, `agy` invokes `title.command` via Go's `exec.Command("cmd", "/c", command)`, which escapes
  // embedded double quotes as `\"` that `cmd.exe` does not unescape. Avoid quotes completely on win32.
  const command =
    platform === 'win32'
      ? `curl -s -m 5 -o NUL -X POST -H Content-Type:application/json --data-binary @- ${url}`
      : `curl -s -m 5 -o /dev/null -X POST -H "Content-Type: application/json" --data-binary @- "${url}"`;
  const settings = {
    title: {
      type: 'command',
      command,
      enabled: true,
    },
  };
  const resume = ctx.sessionId && ctx.conversationStarted ? ['--conversation', ctx.sessionId] : [];
  return [...resume, '--settings', JSON.stringify(settings)];
}
