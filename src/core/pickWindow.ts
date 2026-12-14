/** What one VS Code window reports about itself. All paths are absolute. */
export interface WindowSnapshot {
  windowId: string;
  name: string;
  focused: boolean;
  /** Last time the user focused the window, changed editors or changed a selection (epoch ms). */
  lastActiveAt: number;
  folders: { path: string; branch?: string }[];
  /** URI of a saved or untitled multi-folder workspace, used to bring its existing window forward. */
  workspaceFile?: string;
  activeFile?: string;
  cursor?: { path: string; line: number; column: number };
  openEditors: string[];
  selection?: { path: string; startLine: number; endLine: number; text: string; at: number };
}

export interface DiagnosticItem {
  path: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  message: string;
  source?: string;
  code?: string;
}

export interface WindowsResult {
  windows: WindowSnapshot[];
  /** Windows that are open but didn't answer in time. */
  unreachable: { windowId: string; name: string }[];
}

/** Everything the MCP tools can read. */
export interface ContextSource {
  /** The window serving these tools (the one hosting the agent). */
  selfId: string;
  windows(): Promise<WindowsResult>;
  /** Rejects when the window can't be reached, so a failure is never mistaken for "no problems". */
  diagnostics(windowId: string, path?: string): Promise<DiagnosticItem[]>;
}

/**
 * The window an agent most likely means by "what I'm looking at": the most recently used window
 * other than the one hosting the agent, or the host itself when it's the only window.
 */
export function pickDefaultWindow(snaps: WindowSnapshot[], selfId: string): WindowSnapshot | undefined {
  const others = snaps.filter((s) => s.windowId !== selfId);
  if (others.length === 0) return snaps.find((s) => s.windowId === selfId);
  return others.reduce((best, s) => (s.lastActiveAt > best.lastActiveAt ? s : best));
}
