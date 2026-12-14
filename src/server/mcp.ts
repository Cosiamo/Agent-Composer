import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Handler } from './peerServer';
import { pickDefaultWindow, type ContextSource, type WindowSnapshot } from '../core/pickWindow';

export const MAX_DIAGNOSTICS = 500;

const INSTRUCTIONS =
  'Agent Composer gives you read-only context from every VS Code window the user has open on this machine, ' +
  'including windows for other projects. Use it when the user refers to code they are looking at, have selected, ' +
  'or have open somewhere else. Paths are absolute; open and explore the files with your normal file tools.';

const WINDOW_ID_DESCRIPTION =
  'Window to inspect (from list_windows). Defaults to the window the user used most recently, other than the one running you.';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

async function resolveWindow(source: ContextSource, windowId?: string): Promise<WindowSnapshot | ToolResult> {
  const { windows, unreachable } = await source.windows();
  if (windowId) {
    const found = windows.find((w) => w.windowId === windowId);
    if (found) return found;
    const silent = unreachable.find((w) => w.windowId === windowId);
    if (silent) return fail(`Window ${silent.name} (${silent.windowId}) didn't answer in time. Try again in a moment.`);
    return fail(`Unknown windowId ${windowId}. Call list_windows to see open windows.`);
  }
  return pickDefaultWindow(windows, source.selfId) ?? fail('No VS Code windows are available.');
}

function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/');
}

function isResult<T extends object>(x: T | ToolResult): x is ToolResult {
  return (x as ToolResult).content !== undefined;
}

export function createMcpServer(source: ContextSource): McpServer {
  const server = new McpServer({ name: 'agent-composer', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'list_windows',
    {
      annotations: READ_ONLY,
      title: 'List VS Code windows',
      description:
        'List every open VS Code window on this machine (including the one running you): its project folders and git branches, ' +
        'whether it is focused, when it was last used, and its active file.',
      inputSchema: {},
    },
    async () => {
      const { windows, unreachable } = await source.windows();
      return ok({
        windows: windows.map((w) => ({
          windowId: w.windowId,
          name: w.name,
          isAgentHost: w.windowId === source.selfId,
          focused: w.focused,
          lastActiveAt: new Date(w.lastActiveAt).toISOString(),
          folders: w.folders,
          activeFile: w.activeFile ?? null,
        })),
        unreachable: unreachable.map((w) => ({ ...w, note: "Didn't answer in time; its context is unavailable." })),
      });
    },
  );

  server.registerTool(
    'get_window_context',
    {
      annotations: READ_ONLY,
      title: 'Get window context',
      description:
        'What is open in one VS Code window: open editor tabs, the active file and cursor position, and the most recent text selection.',
      inputSchema: { windowId: z.string().optional().describe(WINDOW_ID_DESCRIPTION) },
    },
    async ({ windowId }) => {
      const w = await resolveWindow(source, windowId);
      if (isResult(w)) return w;
      return ok({
        windowId: w.windowId,
        name: w.name,
        folders: w.folders,
        activeFile: w.activeFile ?? null,
        cursor: w.cursor ?? null,
        openEditors: w.openEditors,
        selection: w.selection ?? null,
      });
    },
  );

  server.registerTool(
    'get_selection',
    {
      annotations: READ_ONLY,
      title: 'Get highlighted code',
      description:
        'The text the user most recently highlighted in a VS Code window: file path, 1-based line range and the text itself.',
      inputSchema: { windowId: z.string().optional().describe(WINDOW_ID_DESCRIPTION) },
    },
    async ({ windowId }) => {
      const w = await resolveWindow(source, windowId);
      if (isResult(w)) return w;
      return ok({
        windowId: w.windowId,
        name: w.name,
        selection: w.selection ?? null,
        ...(w.selection ? {} : { note: `Nothing is highlighted in ${w.name}. The active file is ${w.activeFile ?? 'none'}.` }),
      });
    },
  );

  server.registerTool(
    'get_diagnostics',
    {
      annotations: READ_ONLY,
      title: 'Get errors and warnings',
      description: "Errors and warnings VS Code is showing in a window's Problems panel, optionally for a single file.",
      inputSchema: {
        windowId: z.string().optional().describe(WINDOW_ID_DESCRIPTION),
        path: z.string().optional().describe('Absolute path of one file to limit results to.'),
        minSeverity: z.enum(['error', 'warning']).optional().describe('"error" returns only errors. Defaults to "warning" (both).'),
      },
    },
    async ({ windowId, path: filePath, minSeverity }) => {
      if (filePath && !isAbsolutePath(filePath)) return fail(`path must be an absolute path (got "${filePath}").`);
      const w = await resolveWindow(source, windowId);
      if (isResult(w)) return w;
      let items;
      try {
        items = await source.diagnostics(w.windowId, filePath);
      } catch (err) {
        return fail(`Couldn't get diagnostics from ${w.name}: ${(err as Error).message}`);
      }
      if (minSeverity === 'error') items = items.filter((d) => d.severity === 'error');
      return ok({
        windowId: w.windowId,
        name: w.name,
        truncated: items.length > MAX_DIAGNOSTICS,
        diagnostics: items.slice(0, MAX_DIAGNOSTICS),
      });
    },
  );

  return server;
}

/** Stateless streamable-HTTP MCP endpoint: a fresh server per request, JSON responses. */
export function mcpHandler(source: ContextSource): Handler {
  return async (req) => {
    const server = createMcpServer(source);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    req.res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, req.res, req.body);
    return 'handled';
  };
}
