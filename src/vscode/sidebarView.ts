import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import type { AgentStatus } from '../types';
import { buildBranchTree } from '../core/branchTree';
import { HARNESS_ICON_DIR, harnessIconFile, type IconTheme } from '../core/harnessIcons';
import { DEFAULT_VISIBLE_EXTERNAL_SESSIONS, previousBranchNotice } from '../core/sessionDiscovery';
import { timeAgo } from '../core/sessions';
import { STATUS_LABELS } from '../core/status';
import type {
  AgentItemView,
  AgentProjectView,
  GitProjectView,
  SidebarState,
  ViewMode,
  WebviewToExtensionMessage,
} from '../webview/protocol';
import type { AgentManager } from './agents';
import { HARNESS_NAMES } from './harnesses';
import type { ProjectManager } from './projects';

export const VIEW_ID = 'agentComposer.main';
export const VIEW_TITLES: Record<ViewMode, string> = {
  agent: 'Agent View',
  git: 'Git Branch View',
};

function currentIconTheme(): IconTheme {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
}

/**
 * Single Activity Bar WebviewView supporting Agent View (default) and a per-project Git Branch View,
 * entered from a project's Git branch button and exited via the Back button.
 */
export class SidebarViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private viewMode: ViewMode = 'agent';
  private selectedGitMainRoot: string | undefined;
  private readonly externalLimits = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly projects: ProjectManager,
    private readonly agents: AgentManager,
  ) {
    this.disposables.push(
      projects.onDidChange(() => {
        if (this.viewMode === 'git' && this.selectedGitMainRoot) {
          const repo = this.projects.getGitRepo(this.selectedGitMainRoot);
          if (!repo || !repo.isGitRepo) {
            void this.showAgentView();
            return;
          }
          this.syncViewHeader(repo.name);
        }
        this.pushState();
      }),
      agents.onDidChange(() => {
        this.updateBadge();
        this.pushState();
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.pushState()),
    );
  }

  get mode(): ViewMode {
    return this.viewMode;
  }

  get selectedGitRoot(): string | undefined {
    return this.selectedGitMainRoot;
  }

  private syncViewHeader(repoName?: string): void {
    if (!this.view) return;
    this.view.title = VIEW_TITLES[this.viewMode];
    this.view.description = this.viewMode === 'git' ? repoName : undefined;
  }

  /** Switches the sidebar to Git Branch View for a single repository (identified by `mainRoot`). */
  async showGitTree(mainRoot: string): Promise<boolean> {
    const repo = this.projects.getGitRepo(mainRoot);
    if (!repo || !repo.isGitRepo) return false;
    this.viewMode = 'git';
    this.selectedGitMainRoot = repo.mainRoot;
    this.syncViewHeader(repo.name);
    await vscode.commands.executeCommand('setContext', 'agentComposer.viewMode', 'git');
    this.pushState();
    void this.projects.refreshGit();
    return true;
  }

  /** Returns the sidebar to Agent View and clears the selected Git Branch View repository. */
  async showAgentView(): Promise<void> {
    this.viewMode = 'agent';
    this.selectedGitMainRoot = undefined;
    this.syncViewHeader();
    await vscode.commands.executeCommand('setContext', 'agentComposer.viewMode', 'agent');
    this.pushState();
  }

  /** Expands the number of visible discovered external sessions for one project by 10. */
  showOlderSessions(projectId: string): void {
    const current = this.externalLimits.get(projectId) ?? DEFAULT_VISIBLE_EXTERNAL_SESSIONS;
    this.externalLimits.set(projectId, current + DEFAULT_VISIBLE_EXTERNAL_SESSIONS);
    this.pushState();
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    const activeRepo = this.selectedGitMainRoot ? this.projects.getGitRepo(this.selectedGitMainRoot) : undefined;
    if (this.viewMode === 'git' && (!activeRepo || !activeRepo.isGitRepo)) {
      this.viewMode = 'agent';
      this.selectedGitMainRoot = undefined;
      void vscode.commands.executeCommand('setContext', 'agentComposer.viewMode', 'agent');
    }
    this.syncViewHeader(activeRepo?.name);
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist'),
        vscode.Uri.joinPath(this.extensionUri, 'media'),
      ],
    };
    webviewView.webview.html = this.buildHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((msg: WebviewToExtensionMessage) => {
      void this.onMessage(msg);
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = undefined;
    });
    this.updateBadge();
    this.pushState();
  }

  /** Builds the full SidebarState snapshot for both Agent View and Git View (also exposed for integration testing). */
  buildState(webview?: vscode.Webview): SidebarState {
    const theme = currentIconTheme();
    const iconUriFor = (harness: 'claude' | 'codex' | 'antigravity', status: AgentStatus): string => {
      const fileUri = vscode.Uri.joinPath(this.extensionUri, HARNESS_ICON_DIR, harnessIconFile(harness, status, theme));
      return webview ? webview.asWebviewUri(fileUri).toString() : fileUri.toString();
    };

    const currentProjects = this.projects.list();
    const projectIds = new Set(currentProjects.map((p) => p.id));
    for (const id of [...this.externalLimits.keys()]) {
      if (!projectIds.has(id)) this.externalLimits.delete(id);
    }

    const agentProjects: AgentProjectView[] = currentProjects.map((p) => {
      const managed = this.agents.listForProject(p.id);
      const openManaged: Array<{ sortTime: number; view: AgentItemView }> = [];
      const closedItems: Array<{ sortTime: number; view: AgentItemView }> = [];

      for (const a of managed) {
        const open = this.agents.isOpen(a.id);
        const status: AgentStatus = open ? a.status : 'stopped';
        const summary = this.agents.summaryFor(a);
        const sortTime = a.lastActiveAt ?? a.createdAt;
        const view: AgentItemView = {
          id: a.id,
          harness: a.harness,
          harnessName: HARNESS_NAMES[a.harness],
          summary: summary ?? HARNESS_NAMES[a.harness],
          hasConversationSummary: !!summary,
          status,
          statusLabel: STATUS_LABELS[status],
          open,
          branch: a.branch,
          detachedHead: a.detachedHead,
          ...(!open ? { previousBranchNotice: previousBranchNotice(a.branch, p) } : {}),
          cwd: a.cwd,
          worktree: a.worktree,
          iconUri: iconUriFor(a.harness, status),
          lastActiveLabel: timeAgo(sortTime),
        };
        if (open) openManaged.push({ sortTime, view });
        else closedItems.push({ sortTime, view });
      }

      const allDiscovered = this.agents.listDiscoveredForProject(p.id);
      const limit = this.externalLimits.get(p.id) ?? DEFAULT_VISIBLE_EXTERNAL_SESSIONS;
      const shownDiscovered = allDiscovered.slice(0, limit);
      const hiddenSessionCount = Math.max(0, allDiscovered.length - shownDiscovered.length);

      for (const d of shownDiscovered) {
        closedItems.push({
          sortTime: d.modified,
          view: {
            id: d.agentId,
            harness: d.harness,
            harnessName: HARNESS_NAMES[d.harness],
            summary: d.title,
            hasConversationSummary: true,
            status: 'stopped',
            statusLabel: STATUS_LABELS.stopped,
            open: false,
            external: true,
            branch: d.branch,
            previousBranchNotice: previousBranchNotice(d.branch, p),
            cwd: d.cwd,
            worktree: p.isWorktree,
            iconUri: iconUriFor(d.harness, 'stopped'),
            lastActiveLabel: timeAgo(d.modified),
          },
        });
      }

      openManaged.sort((a, b) => b.sortTime - a.sortTime);
      closedItems.sort((a, b) => b.sortTime - a.sortTime);
      const agents = [...openManaged.map((x) => x.view), ...closedItems.map((x) => x.view)];

      return {
        id: p.id,
        root: p.root,
        mainRoot: p.mainRoot,
        name: p.name,
        isWorktree: p.isWorktree,
        isGitRepo: p.isGitRepo,
        branch: p.branch,
        detachedHead: p.detachedHead,
        diff: this.projects.diffFor(p.id),
        agents,
        hiddenSessionCount,
      };
    });

    if (this.viewMode === 'git' && this.selectedGitMainRoot) {
      const repo = this.projects.getGitRepo(this.selectedGitMainRoot);
      if (repo && repo.isGitRepo) {
        const gitProject: GitProjectView = {
          id: repo.id,
          mainRoot: repo.mainRoot,
          name: repo.name,
          isGitRepo: repo.isGitRepo,
          currentBranch: repo.currentBranch,
          detachedHead: repo.detachedHead,
          diff: repo.diff,
          localBranches: buildBranchTree(repo.local, repo.mainRoot, repo.currentBranch, `local:${repo.mainRoot}`),
          remoteBranches: buildBranchTree(repo.remote, repo.mainRoot, repo.currentBranch, `remote:${repo.mainRoot}`),
          localCount: repo.local.length,
          remoteCount: repo.remote.length,
        };
        return { mode: 'git', agentProjects, gitProject };
      }
    }

    return { mode: 'agent', agentProjects };
  }

  pushState(): void {
    if (!this.view) return;
    const state = this.buildState(this.view.webview);
    void this.view.webview.postMessage({ type: 'state', state });
  }

  updateBadge(): void {
    if (!this.view) return;
    const n = this.agents.needsYouCount();
    this.view.badge = n ? { value: n, tooltip: `${n} agent${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you` } : undefined;
  }

  private async onMessage(msg: WebviewToExtensionMessage): Promise<void> {
    if (!msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'ready':
        this.pushState();
        break;
      case 'addProject':
        await vscode.commands.executeCommand('agentComposer.addProject');
        break;
      case 'newAgent':
        await vscode.commands.executeCommand('agentComposer.newAgent', msg.projectId);
        break;
      case 'openDiff':
        await vscode.commands.executeCommand('agentComposer.openUncommittedChanges', msg.projectId);
        break;
      case 'activateAgent':
        await vscode.commands.executeCommand('agentComposer.resumeAgent', msg.agentId);
        break;
      case 'showOlderSessions':
        this.showOlderSessions(msg.projectId);
        break;
      case 'openGitTree':
        await vscode.commands.executeCommand('agentComposer.showGitView', { mainRoot: msg.mainRoot });
        break;
      case 'showAgentView':
        await vscode.commands.executeCommand('agentComposer.showAgentView');
        break;
      case 'openAgentOnBranch':
        await vscode.commands.executeCommand('agentComposer.openAgentOnBranch', {
          mainRoot: msg.mainRoot,
          branch: msg.branch,
          remote: msg.remote,
          remoteRef: msg.remoteRef,
        });
        break;
      case 'checkoutBranch':
        await vscode.commands.executeCommand('agentComposer.checkoutBranch', {
          mainRoot: msg.mainRoot,
          branch: msg.branch,
          remote: msg.remote,
          remoteRef: msg.remoteRef,
        });
        break;
      case 'pullRemoteBranch':
        await vscode.commands.executeCommand('agentComposer.pullRemoteBranch', {
          mainRoot: msg.mainRoot,
          branch: msg.branch,
          remote: true,
          remoteRef: msg.remoteRef,
          remoteName: msg.remoteName,
        });
        break;
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'webview.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
      "object-src 'none'",
      "base-uri 'none'",
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <title>Agent Composer</title>
  <link rel="stylesheet" href="${styleUri}">
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
