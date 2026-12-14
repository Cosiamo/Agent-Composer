import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentInfo, AgentRecord, AgentUsage, HarnessId } from '../types';
import {
  antigravityArgs,
  claudeArgs,
  codexArgs,
  MCP_URL_ENV,
  mcpUrl,
  TOKEN_ENV,
  type LaunchContext,
} from '../core/harnessArgs';
import { antigravityMcpConfigPath, ensureAntigravityMcpServer } from '../core/antigravityMcp';
import { antigravityStatusUpdate, claudeHookUpdate, codexNotifyUpdate } from '../core/status';
import {
  readAntigravityLastResponse,
  readSessionLastOutput,
  readSessionUsage,
  sessionHomes,
  type SessionHomes,
} from '../core/sessions';
import { SessionTitles } from '../core/sessionTitles';
import { pidAlive } from '../core/registry';
import { bracketedPaste, insertableText } from '../core/insertText';
import { fallbackAfterFailedStart } from '../core/fallback';
import { currentBranch } from '../core/git';
import { normPath } from '../core/paths';
import { branchLabel } from '../core/branchTree';
import { HARNESS_ICON_DIR, harnessIconFile } from '../core/harnessIcons';
import { HARNESS_SHORT, missingHarnessMessage, resolveHarness } from './harnesses';

const STATE_KEY = 'agentComposer.agents';
const EARLY_EXIT_MS = 15_000;
const REFRESH_MS = 5000;
const GRACEFUL_EXIT_WAIT_MS = 2500;

function terminalTitle(record: AgentRecord): string {
  return `${record.projectName} · ${branchLabel(record)}`;
}

async function waitForExit(pid: number, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (pidAlive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 150));
}

function sameSecret(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export interface NewAgentInput {
  harness: HarnessId;
  projectId: string;
  projectRoot: string;
  projectName: string;
  cwd: string;
  branch?: string;
  worktree: boolean;
  createdWorktree?: boolean;
  resume?: { sessionId: string; name?: string };
}

export interface ServerInfo {
  readonly port: number;
  readonly token: string;
}

export type InsertResult = 'ok' | 'not-running' | 'busy' | 'invalid';
export type HookResult = 'ok' | 'unknown-agent' | 'unauthorized';

/** Owns this window's agent tabs: records (persisted per workspace), terminals, graceful close/resume, output & usage. */
export class AgentManager implements vscode.Disposable {
  private records: AgentRecord[];
  private readonly terminals = new Map<string, vscode.Terminal>();
  private readonly closingOnPurpose = new Set<vscode.Terminal>();
  private readonly launchedAt = new Map<string, number>();
  private readonly fallbackTried = new Set<string>();
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pendingBranches = new Set<string>();
  private readonly titles: SessionTitles;
  private readonly homes: SessionHomes;
  private branchRefresh: Promise<void> | undefined;
  private disposed = false;

  readonly onDidChange = this.emitter.event;

  constructor(
    private readonly ctx: Pick<vscode.ExtensionContext, 'workspaceState' | 'extensionUri'>,
    private readonly server: ServerInfo,
    options: { homes?: SessionHomes; titles?: SessionTitles } = {},
  ) {
    this.records = ctx.workspaceState.get<AgentRecord[]>(STATE_KEY, []);
    this.homes = options.homes ?? sessionHomes();
    this.titles = options.titles ?? new SessionTitles(this.homes);
    const timer = setInterval(() => {
      this.refreshBranchesSoon();
      void this.refreshTitles();
    }, REFRESH_MS);
    this.disposables.push(
      vscode.window.onDidCloseTerminal((t) => this.onTerminalClosed(t)),
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) {
          this.refreshBranchesSoon();
          void this.refreshTitles();
        }
      }),
      vscode.window.onDidChangeActiveTerminal(() => this.renameActiveTerminal()),
      new vscode.Disposable(() => clearInterval(timer)),
      this.emitter,
    );
  }

  private refreshBranchesSoon(): void {
    void this.refreshBranches().catch((err) => console.warn('Agent Composer: branch refresh failed', err));
  }

  /** One-line topic summary of the conversation, or undefined before the user asks anything. */
  summaryFor(agent: AgentRecord): string | undefined {
    return agent.sessionTitle || this.titles.title(agent);
  }

  async refreshTitles(): Promise<boolean> {
    if (this.disposed) return false;
    const changed = await this.titles.refresh(this.records);
    if (changed && !this.disposed) this.emitter.fire();
    return changed;
  }

  refreshBranches(ids: readonly string[] = [...this.terminals.keys()]): Promise<void> {
    if (this.disposed) return Promise.resolve();
    for (const id of ids) this.pendingBranches.add(id);
    if (!this.branchRefresh) {
      this.branchRefresh = this.flushBranches().finally(() => {
        this.branchRefresh = undefined;
      });
    }
    return this.branchRefresh;
  }

  private async flushBranches(): Promise<void> {
    while (!this.disposed && this.pendingBranches.size) {
      const records = [...this.pendingBranches].map((id) => this.get(id)).filter((r): r is AgentRecord => !!r);
      this.pendingBranches.clear();
      const folders = new Map(records.map((r) => [normPath(r.cwd), r.cwd]));
      const results = await Promise.all(
        [...folders].map(async ([key, cwd]) => {
          try {
            return { key, branch: await currentBranch(cwd) };
          } catch {
            return undefined;
          }
        }),
      );
      if (this.disposed) return;
      let changed = false;
      for (const result of results) {
        if (!result) continue;
        for (const before of records.filter((r) => normPath(r.cwd) === result.key)) {
          const index = this.records.findIndex((r) => r.id === before.id && normPath(r.cwd) === result.key);
          if (index < 0) continue;
          const record = this.records[index];
          const detachedHead = result.branch === undefined;
          const label = `${HARNESS_SHORT[record.harness]} · ${branchLabel({ ...record, branch: result.branch, detachedHead })}`;
          if (record.branch === result.branch && !!record.detachedHead === detachedHead && record.label === label) continue;
          this.records[index] = { ...record, branch: result.branch, detachedHead, label };
          changed = true;
        }
      }
      if (changed) {
        await this.save();
        this.renameActiveTerminal();
      }
    }
  }

  private renameActiveTerminal(): void {
    if (this.disposed) return;
    const terminal = vscode.window.activeTerminal;
    const id = [...this.terminals].find(([, t]) => t === terminal)?.[0];
    const record = id ? this.get(id) : undefined;
    if (!terminal || !record || terminal.name === terminalTitle(record)) return;
    void vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: terminalTitle(record) }).then(
      undefined,
      () => {},
    );
  }

  list(): AgentRecord[] {
    return [...this.records];
  }

  listForProject(projectId: string): AgentRecord[] {
    const active = (a: AgentRecord) => a.lastActiveAt ?? a.createdAt;
    return this.records.filter((r) => r.projectId === projectId).sort((a, b) => active(b) - active(a));
  }

  get(id: string): AgentRecord | undefined {
    return this.records.find((r) => r.id === id);
  }

  isOpen(id: string): boolean {
    return this.terminals.has(id);
  }

  needsYouCount(): number {
    return this.records.filter((a) => this.terminals.has(a.id) && a.status === 'needs-you').length;
  }

  infos(windowId: string, windowName: string): AgentInfo[] {
    return this.records.map(
      ({ sessionId: _s, sessionName: _n, sessionTitle: _t, hookKey: _k, lastResponse: _r, usage: _u, ...rest }) => ({
        ...rest,
        windowId,
        windowName,
      }),
    );
  }

  async create(input: NewAgentInput): Promise<AgentRecord> {
    const now = Date.now();
    const record: AgentRecord = {
      id: randomUUID(),
      harness: input.harness,
      projectId: input.projectId,
      projectRoot: input.projectRoot,
      projectName: input.projectName,
      cwd: input.cwd,
      branch: input.branch,
      worktree: input.worktree,
      createdWorktree: input.createdWorktree ?? false,
      hookKey: randomBytes(16).toString('hex'),
      label: `${HARNESS_SHORT[input.harness]} · ${input.branch ?? path.basename(input.cwd)}`,
      sessionId: input.resume?.sessionId ?? (input.harness === 'claude' ? randomUUID() : undefined),
      sessionName: input.resume?.name,
      conversationStarted: !!input.resume,
      status: 'starting',
      running: true,
      createdAt: now,
      lastActiveAt: now,
    };
    this.records.push(record);
    await this.save();
    try {
      await this.launch(record.id);
    } catch (err) {
      await this.update(record.id, { running: false, status: 'stopped' });
      throw err;
    }
    return this.get(record.id)!;
  }

  /** Opens (or resumes) the agent's terminal tab, continuing its saved conversation when one exists. */
  async launch(id: string, reveal = true): Promise<void> {
    await this.refreshBranches([id]);
    const r = this.get(id);
    if (!r) throw new Error('Unknown agent');
    const existing = this.terminals.get(id);
    if (existing) {
      if (reveal) existing.show(false);
      return;
    }
    const exe = resolveHarness(r.harness);
    if (!exe) throw new Error(missingHarnessMessage(r.harness));
    if (!fs.existsSync(r.cwd)) throw new Error(`The agent's folder no longer exists: ${r.cwd}`);
    if (r.harness === 'antigravity') {
      const bridgeScript = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'antigravityMcpBridge.js').fsPath;
      if (fs.existsSync(bridgeScript)) {
        try {
          const result = ensureAntigravityMcpServer(antigravityMcpConfigPath(), bridgeScript);
          if (result === 'skipped-invalid') {
            console.warn('Agent Composer: skipped updating Antigravity mcp_config.json because it is not valid JSON');
          }
        } catch (err) {
          console.warn('Agent Composer: could not register Antigravity MCP server', err);
        }
      }
    }
    const hookKey = r.hookKey ?? randomBytes(16).toString('hex');
    const ctx: LaunchContext = {
      serverPort: this.server.port,
      token: this.server.token,
      agentId: r.id,
      hookKey,
      label: r.label,
      name: r.sessionName,
      sessionId: r.sessionId,
      conversationStarted: r.conversationStarted,
    };
    const shellArgs =
      r.harness === 'claude' ? claudeArgs(ctx) : r.harness === 'codex' ? codexArgs(ctx) : antigravityArgs(ctx);
    const terminal = vscode.window.createTerminal({
      name: terminalTitle(r),
      shellPath: exe,
      shellArgs,
      cwd: r.cwd,
      env: {
        [TOKEN_ENV]: this.server.token,
        ...(r.harness === 'antigravity' ? { [MCP_URL_ENV]: mcpUrl(this.server.port, r.id) } : {}),
      },
      location: vscode.TerminalLocation.Editor,
      iconPath: {
        light: vscode.Uri.joinPath(this.ctx.extensionUri, HARNESS_ICON_DIR, harnessIconFile(r.harness, 'idle', 'light')),
        dark: vscode.Uri.joinPath(this.ctx.extensionUri, HARNESS_ICON_DIR, harnessIconFile(r.harness, 'idle', 'dark')),
      },
      isTransient: true,
    });
    this.terminals.set(id, terminal);
    this.launchedAt.set(id, Date.now());
    await this.update(id, {
      hookKey,
      running: true,
      status: r.harness === 'codex' ? 'running' : 'starting',
      ...(reveal ? { lastActiveAt: Date.now() } : {}),
    });
    if (reveal) terminal.show(false);
  }

  focus(id: string): boolean {
    const t = this.terminals.get(id);
    t?.show(false);
    return !!t;
  }

  insert(id: string, text: unknown, focus = false): InsertResult {
    const safe = insertableText(text);
    if (safe === undefined) return 'invalid';
    const t = this.terminals.get(id);
    const r = this.get(id);
    if (!t || !r) return 'not-running';
    if (r.status === 'needs-you' || (r.harness !== 'codex' && r.status === 'starting')) return 'busy';
    t.show(!focus);
    t.sendText(bracketedPaste(safe), false);
    return 'ok';
  }

  /** Applies a status / usage report from a harness hook, authorized by the agent's hookKey. */
  async applyHook(id: string, payload: unknown, key: string | undefined): Promise<HookResult> {
    const r = this.get(id);
    if (!r) return 'unknown-agent';
    if (!sameSecret(key, r.hookKey)) return 'unauthorized';
    this.fallbackTried.delete(id);
    const update =
      r.harness === 'claude'
        ? claudeHookUpdate(payload)
        : r.harness === 'codex'
          ? codexNotifyUpdate(payload)
          : antigravityStatusUpdate(payload, r.status);
    if (Object.keys(update).length === 0) return 'ok';
    if (!this.terminals.has(id) && update.status && update.status !== 'stopped') delete update.status;
    if (r.harness === 'antigravity') {
      if (update.sessionId && update.sessionId !== r.sessionId && !('sessionTitle' in update)) {
        update.sessionTitle = undefined;
      }
      if (update.status === 'done' && (r.status === 'working' || r.status === 'needs-you')) {
        const transcriptPath =
          payload && typeof payload === 'object' && typeof (payload as any).transcript_path === 'string'
            ? (payload as any).transcript_path
            : undefined;
        if (transcriptPath) {
          const reply = await readAntigravityLastResponse(transcriptPath).catch(() => undefined);
          if (reply) update.lastResponse = reply;
        }
      }
      const changed =
        (update.status !== undefined && update.status !== r.status) ||
        ('sessionId' in update && update.sessionId !== r.sessionId) ||
        ('sessionTitle' in update && update.sessionTitle !== r.sessionTitle) ||
        (update.conversationStarted !== undefined && update.conversationStarted !== r.conversationStarted) ||
        (update.lastResponse !== undefined && update.lastResponse !== r.lastResponse) ||
        ('usage' in update && JSON.stringify(update.usage) !== JSON.stringify(r.usage));
      if (!changed) return 'ok';
    }
    await this.update(id, { ...update, lastActiveAt: Date.now() });
    this.refreshBranchesSoon();
    void this.refreshTitles();
    return 'ok';
  }

  /**
   * Gracefully closes an active agent tab by sending `/exit`, falling back to disposing the terminal
   * if it does not exit promptly. The agent record stays in the list as `stopped` (grayed out) so the
   * user can resume it later.
   */
  async closeGracefully(id: string): Promise<void> {
    const t = this.terminals.get(id);
    if (!t) {
      await this.update(id, { running: false, status: 'stopped' });
      return;
    }
    this.closingOnPurpose.add(t);
    this.terminals.delete(id);
    const pid = await Promise.race([t.processId, new Promise<undefined>((r) => setTimeout(() => r(undefined), 1000))]);
    try {
      t.sendText('/exit', true);
    } catch {
      // Terminal may already be closing
    }
    if (pid) await waitForExit(pid, GRACEFUL_EXIT_WAIT_MS);
    try {
      t.dispose();
    } catch {
      // Already disposed
    }
    if (pid && pidAlive(pid)) await waitForExit(pid, 4000);
    await this.update(id, { running: false, status: 'stopped' });
    void this.refreshTitles();
  }

  /** Stops an open agent tab immediately and waits for exit confirmation (e.g. before detaching a worktree). */
  async stop(id: string): Promise<void> {
    await Promise.all([this.closeTerminal(id, true), this.update(id, { running: false, status: 'stopped' })]);
  }

  /** Closes the tab (if open) and removes the agent entry from the sidebar list. */
  async remove(id: string): Promise<void> {
    const exited = this.closeTerminal(id);
    this.records = this.records.filter((r) => r.id !== id);
    this.pendingBranches.delete(id);
    this.launchedAt.delete(id);
    this.fallbackTried.delete(id);
    await this.save();
    await exited;
  }

  /** Removes all agents belonging to a specific project entry (or set of project IDs). */
  async removeForProjects(projectIds: readonly string[]): Promise<void> {
    const idSet = new Set(projectIds);
    const agentIds = this.records.filter((r) => idSet.has(r.projectId)).map((r) => r.id);
    if (agentIds.length === 0) return;
    const exited = agentIds.map((id) => this.closeTerminal(id));
    const removed = new Set(agentIds);
    this.records = this.records.filter((r) => !removed.has(r.id));
    for (const id of agentIds) {
      this.pendingBranches.delete(id);
      this.launchedAt.delete(id);
      this.fallbackTried.delete(id);
    }
    await Promise.all([...exited, this.save()]);
  }

  /** Latest assistant output for the agent (captured live via hooks, or read from its saved session transcript). */
  async getOutput(id: string): Promise<string | undefined> {
    const r = this.get(id);
    if (!r) return undefined;
    const fromDisk = await readSessionLastOutput(this.homes, r.harness, r.sessionId, r.cwd).catch(() => undefined);
    return fromDisk ?? r.lastResponse;
  }

  /** Token and context usage for the agent (live hook telemetry combined with saved session transcript metrics). */
  async getUsage(id: string): Promise<AgentUsage | undefined> {
    const r = this.get(id);
    if (!r) return undefined;
    const fromDisk = await readSessionUsage(this.homes, r.harness, r.sessionId, r.cwd).catch(() => undefined);
    if (r.usage && fromDisk) {
      return {
        ...fromDisk,
        ...r.usage,
        turns: r.usage.turns ?? fromDisk.turns,
      };
    }
    return r.usage ?? fromDisk;
  }

  private async closeTerminal(id: string, requireExit = false): Promise<void> {
    const t = this.terminals.get(id);
    if (!t) return;
    this.closingOnPurpose.add(t);
    this.terminals.delete(id);
    const pid = await Promise.race([t.processId, new Promise<undefined>((r) => setTimeout(() => r(undefined), 1000))]);
    t.dispose();
    if (pid) await waitForExit(pid, 8000);
    if (requireExit && (!pid || pidAlive(pid))) {
      throw new Error('Could not confirm that the agent process stopped. Try again after it exits.');
    }
  }

  async restore(): Promise<void> {
    for (const t of vscode.window.terminals) {
      const env = (t.creationOptions as vscode.TerminalOptions).env;
      const token = env?.[TOKEN_ENV];
      if (token && token !== this.server.token && ![...this.terminals.values()].includes(t)) {
        this.closingOnPurpose.add(t);
        t.dispose();
      }
    }
    for (const r of this.records.filter((x) => x.running && !this.terminals.has(x.id))) {
      try {
        await this.launch(r.id, false);
      } catch (err) {
        await this.update(r.id, { running: false, status: 'stopped' });
        void vscode.window.showWarningMessage(`Couldn't reopen ${r.label}: ${(err as Error).message}`);
      }
    }
    void this.refreshTitles();
  }

  private onTerminalClosed(t: vscode.Terminal): void {
    if (this.closingOnPurpose.delete(t)) return;
    const id = [...this.terminals].find(([, term]) => term === t)?.[0];
    if (!id) return;
    this.terminals.delete(id);
    if (t.exitStatus?.reason === vscode.TerminalExitReason.Shutdown) return;
    void this.afterUnexpectedExit(id, t);
  }

  private async afterUnexpectedExit(id: string, t: vscode.Terminal): Promise<void> {
    const r = this.get(id);
    const failedEarly =
      t.exitStatus?.reason === vscode.TerminalExitReason.Process &&
      (t.exitStatus.code ?? 0) !== 0 &&
      Date.now() - (this.launchedAt.get(id) ?? 0) < EARLY_EXIT_MS;
    const patch = r && failedEarly && !this.fallbackTried.has(id) ? fallbackAfterFailedStart(r, randomUUID) : undefined;
    if (!r || !patch) {
      await this.update(id, { running: false, status: 'stopped' });
      return;
    }
    this.fallbackTried.add(id);
    await this.update(
      id,
      patch.conversationStarted ? patch : { ...patch, sessionName: undefined, sessionTitle: undefined, usage: undefined },
    );
    void vscode.window.showInformationMessage(
      patch.conversationStarted
        ? `${r.label} couldn't start a new conversation, so it resumed its earlier one.`
        : `${r.label} couldn't resume its earlier conversation, so it started a new one.`,
    );
    try {
      await this.launch(id, false);
    } catch {
      await this.update(id, { running: false, status: 'stopped' });
    }
  }

  private async update(id: string, patch: Partial<AgentRecord>): Promise<void> {
    const i = this.records.findIndex((r) => r.id === id);
    if (i < 0) return;
    this.records[i] = { ...this.records[i], ...patch };
    await this.save();
  }

  private async save(): Promise<void> {
    await this.ctx.workspaceState.update(STATE_KEY, this.records);
    this.emitter.fire();
  }

  dispose(): void {
    this.disposed = true;
    this.pendingBranches.clear();
    for (const t of this.terminals.values()) {
      this.closingOnPurpose.add(t);
      t.dispose();
    }
    this.terminals.clear();
    this.disposables.forEach((d) => d.dispose());
  }
}
