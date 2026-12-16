import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import type {
  AgentStatus,
  GitPushStatus,
  WorkingFileChange,
  WorkingPanelPosition,
} from '../types';
import { buildBranchTree } from '../core/branchTree';
import { layoutCommitGraph } from '../core/commitGraph';
import {
  getCommitDetails,
  getPushStatus,
  listCommitLog,
  listStashes,
  listWorkingChanges,
  type CommitGraphScope,
} from '../core/git';
import { HARNESS_ICON_DIR, harnessIconFile, type IconTheme } from '../core/harnessIcons';
import { samePath } from '../core/paths';
import { DEFAULT_VISIBLE_EXTERNAL_SESSIONS, previousBranchNotice } from '../core/sessionDiscovery';
import { timeAgo } from '../core/sessions';
import { STATUS_LABELS } from '../core/status';
import type {
  AgentItemView,
  AgentProjectView,
  GitCommitDetailsView,
  GitCommitRowView,
  GitProjectView,
  GitStashItemView,
  GitSubView,
  GitTreeViewState,
  GitWorkingPanelPrefs,
  GitWorkingTreeState,
  SidebarState,
  ViewMode,
  WebviewToExtensionMessage,
} from '../webview/protocol';
import type { AgentManager } from './agents';
import { openCommitFileDiffCommand } from './commands/commits';
import {
  applyStashCommand,
  commitChangesCommand,
  discardWorkingChangesCommand,
  dropStashCommand,
  openWorkingFileDiffCommand,
  popStashCommand,
  pushCurrentBranchCommand,
  stageAllCommand,
  stageFilesCommand,
  stashChangesCommand,
  unstageAllCommand,
  unstageFilesCommand,
} from './commands/workingTree';
import { HARNESS_NAMES } from './harnesses';
import type { ProjectManager } from './projects';

export const VIEW_ID = 'agentComposer.main';
export const VIEW_TITLES: Record<ViewMode, string> = {
  agent: 'Agent View',
  git: 'Git Branch View',
};
export const GIT_SUBVIEW_TITLES: Record<GitSubView, string> = {
  branches: 'Git Branch View',
  tree: 'Git Tree',
};
export const DEFAULT_COMMIT_LIMIT = 50;
const WORKING_PANEL_PREFS_KEY = 'agentComposer.workingPanelPrefs';
const WORKING_TREE_POLL_MS = 4000;
const DEFAULT_WORKING_PANEL_PREFS: GitWorkingPanelPrefs = {
  position: 'bottom',
  sizePct: 42,
  open: true,
};
const VALID_PANEL_POSITIONS = new Set<WorkingPanelPosition>(['top', 'bottom', 'left', 'right']);

function clampPanelSizePct(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WORKING_PANEL_PREFS.sizePct;
  return Math.round(Math.max(15, Math.min(75, value)));
}

function sanitizePanelPrefs(raw: Partial<GitWorkingPanelPrefs> | undefined): GitWorkingPanelPrefs {
  const position =
    raw?.position && VALID_PANEL_POSITIONS.has(raw.position) ? raw.position : DEFAULT_WORKING_PANEL_PREFS.position;
  const sizePct =
    typeof raw?.sizePct === 'number' ? clampPanelSizePct(raw.sizePct) : DEFAULT_WORKING_PANEL_PREFS.sizePct;
  const open = typeof raw?.open === 'boolean' ? raw.open : DEFAULT_WORKING_PANEL_PREFS.open;
  return { position, sizePct, open };
}

function emptyPushStatus(branch?: string, detachedHead = false): GitPushStatus {
  return {
    branch,
    detachedHead,
    hasHeadCommit: false,
    aheadCount: 0,
    behindCount: 0,
    canPush: false,
    needsPublish: false,
    remotes: [],
  };
}

function formatCommitDate(timestampSec: number): string {
  if (!timestampSec) return '';
  return new Date(timestampSec * 1000).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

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
  private gitSubView: GitSubView = 'branches';
  private gitTreeScope: CommitGraphScope = 'all';
  private gitTreeLimit = DEFAULT_COMMIT_LIMIT;
  private selectedGitMainRoot: string | undefined;
  private selectedGitCheckoutRoot: string | undefined;
  private commitGraphCache:
    | {
        mainRoot: string;
        checkoutRoot: string;
        scope: CommitGraphScope;
        rows: GitCommitRowView[];
        maxColumns: number;
        hasMore: boolean;
        error?: string;
      }
    | undefined;
  private commitGraphLoading = false;
  private commitGraphSeq = 0;
  private commitGraphRefreshing: Promise<void> | undefined;
  private commitGraphAgain = false;
  private workingTreeCache:
    | {
        checkoutRoot: string;
        files: WorkingFileChange[];
        stagedCount: number;
        stashes: GitStashItemView[];
        pushStatus: GitPushStatus;
        error?: string;
      }
    | undefined;
  private workingTreeLoading = false;
  private workingTreeSeq = 0;
  private workingTreeRefreshing: Promise<void> | undefined;
  private workingTreeAgain = false;
  private workingTreeAgainSilent = true;
  private disposed = false;
  private workingPanelPrefs: GitWorkingPanelPrefs;
  private readonly externalLimits = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly projects: ProjectManager,
    private readonly agents: AgentManager,
    private readonly storage?: vscode.Memento,
  ) {
    this.workingPanelPrefs = sanitizePanelPrefs(storage?.get<Partial<GitWorkingPanelPrefs>>(WORKING_PANEL_PREFS_KEY));
    const pollTimer = setInterval(() => {
      if (this.viewMode === 'git' && this.gitSubView === 'tree' && this.view?.visible) {
        void this.refreshWorkingTree({ silentIfUnchanged: true });
      }
    }, WORKING_TREE_POLL_MS);
    this.disposables.push(
      new vscode.Disposable(() => clearInterval(pollTimer)),
      projects.onDidChange(() => {
        if (this.viewMode === 'git' && this.selectedGitMainRoot) {
          const repo = this.projects.getGitRepo(this.selectedGitMainRoot);
          if (!repo || !repo.isGitRepo) {
            void this.showAgentView();
            return;
          }
          if (this.selectedGitCheckoutRoot && !this.projects.findByRoot(this.selectedGitCheckoutRoot)) {
            this.selectedGitCheckoutRoot = repo.mainRoot;
          }
          this.syncViewHeader(repo.name);
          if (this.gitSubView === 'tree') {
            void this.refreshGitTree();
          }
        }
        this.pushState();
      }),
      agents.onDidChange(() => {
        this.updateBadge();
        this.pushState();
      }),
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused && this.viewMode === 'git' && this.gitSubView === 'tree') {
          void this.refreshWorkingTree({ silentIfUnchanged: true });
        }
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.pushState()),
    );
  }

  get mode(): ViewMode {
    return this.viewMode;
  }

  get subView(): GitSubView {
    return this.gitSubView;
  }

  get treeScope(): CommitGraphScope {
    return this.gitTreeScope;
  }

  get selectedGitRoot(): string | undefined {
    return this.selectedGitMainRoot;
  }

  get selectedCheckoutRoot(): string | undefined {
    return this.selectedGitCheckoutRoot ?? this.selectedGitMainRoot;
  }

  get panelPrefs(): GitWorkingPanelPrefs {
    return { ...this.workingPanelPrefs };
  }

  private activeCheckoutRoot(): string | undefined {
    return this.selectedGitCheckoutRoot ?? this.selectedGitMainRoot;
  }

  private syncViewHeader(repoName?: string): void {
    if (!this.view) return;
    this.view.title = this.viewMode === 'git' ? GIT_SUBVIEW_TITLES[this.gitSubView] : VIEW_TITLES.agent;
    this.view.description = this.viewMode === 'git' ? repoName : undefined;
  }

  /** Updates and persists the Working Changes panel position, size percentage, or open state. */
  async setWorkingPanelPrefs(patch: Partial<GitWorkingPanelPrefs>): Promise<GitWorkingPanelPrefs> {
    const next = sanitizePanelPrefs({
      position: patch.position ?? this.workingPanelPrefs.position,
      sizePct: patch.sizePct ?? this.workingPanelPrefs.sizePct,
      open: patch.open ?? this.workingPanelPrefs.open,
    });
    const changed =
      next.position !== this.workingPanelPrefs.position ||
      next.sizePct !== this.workingPanelPrefs.sizePct ||
      next.open !== this.workingPanelPrefs.open;
    this.workingPanelPrefs = next;
    await vscode.commands.executeCommand('setContext', 'agentComposer.workingPanelPosition', next.position);
    if (changed && this.storage) {
      await this.storage.update(WORKING_PANEL_PREFS_KEY, next);
    }
    this.pushState();
    return { ...next };
  }

  /** Switches the sidebar to Git Branch View (or Git Tree) for a single repository (and optional worktree checkout). */
  async showGitTree(mainRoot: string, subView: GitSubView = 'branches', checkoutRoot?: string): Promise<boolean> {
    const repo = this.projects.getGitRepo(mainRoot);
    if (!repo || !repo.isGitRepo) return false;
    const resolvedCheckout =
      checkoutRoot && this.projects.findByRoot(checkoutRoot) ? checkoutRoot : repo.mainRoot;
    const repoChanged =
      !this.selectedGitMainRoot ||
      !samePath(this.selectedGitMainRoot, repo.mainRoot) ||
      !this.selectedGitCheckoutRoot ||
      !samePath(this.selectedGitCheckoutRoot, resolvedCheckout);
    this.viewMode = 'git';
    this.gitSubView = subView;
    this.selectedGitMainRoot = repo.mainRoot;
    this.selectedGitCheckoutRoot = resolvedCheckout;
    if (repoChanged) {
      this.gitTreeLimit = DEFAULT_COMMIT_LIMIT;
      this.commitGraphCache = undefined;
      this.workingTreeCache = undefined;
    }
    this.syncViewHeader(repo.name);
    await vscode.commands.executeCommand('setContext', 'agentComposer.viewMode', 'git');
    this.pushState();
    void this.projects.refreshGit();
    if (subView === 'tree') {
      await this.refreshGitTree();
    }
    return true;
  }

  /** Switches between Git Branch View (`branches`) and the commit graph (`tree`) for the active repository. */
  async setGitSubView(subView: GitSubView): Promise<void> {
    if (this.viewMode !== 'git' || !this.selectedGitMainRoot) return;
    const repo = this.projects.getGitRepo(this.selectedGitMainRoot);
    if (!repo || !repo.isGitRepo) return;
    const checkoutRoot = this.activeCheckoutRoot() ?? repo.mainRoot;
    this.gitSubView = subView;
    this.syncViewHeader(repo.name);
    if (subView === 'tree') {
      const graphCacheValid =
        this.commitGraphCache &&
        samePath(this.commitGraphCache.mainRoot, repo.mainRoot) &&
        samePath(this.commitGraphCache.checkoutRoot, checkoutRoot) &&
        this.commitGraphCache.scope === this.gitTreeScope;
      if (!graphCacheValid) {
        this.commitGraphLoading = true;
      }
      const wtCacheValid = this.workingTreeCache && samePath(this.workingTreeCache.checkoutRoot, checkoutRoot);
      if (!wtCacheValid) {
        this.workingTreeLoading = true;
      }
      this.pushState();
      await this.refreshGitTree();
    } else {
      this.pushState();
    }
  }

  /** Changes the commit graph scope (`all` branches vs `current` branch) and reloads commits. */
  async setGitTreeScope(scope: CommitGraphScope): Promise<void> {
    if (this.gitTreeScope === scope && this.commitGraphCache) return;
    this.gitTreeScope = scope;
    this.gitTreeLimit = DEFAULT_COMMIT_LIMIT;
    if (this.viewMode === 'git' && this.gitSubView === 'tree') {
      this.commitGraphLoading = true;
      this.pushState();
      await this.refreshCommitGraph();
    }
  }

  /** Loads the next page of commits in the active Git Tree view. */
  async loadMoreCommits(): Promise<void> {
    if (this.viewMode !== 'git' || this.gitSubView !== 'tree') return;
    this.gitTreeLimit += DEFAULT_COMMIT_LIMIT;
    this.commitGraphLoading = true;
    this.pushState();
    await this.refreshCommitGraph();
  }

  /** Refreshes both the commit graph and working-tree status/stashes/push state for the active Git Tree view. */
  async refreshGitTree(): Promise<void> {
    if (this.viewMode !== 'git' || this.gitSubView !== 'tree') return;
    await Promise.all([this.refreshCommitGraph(), this.refreshWorkingTree()]);
  }

  /** Refreshes the commit graph for the currently selected repository when viewing Git Tree (coalesced). */
  refreshCommitGraph(): Promise<void> {
    if (this.disposed || this.viewMode !== 'git' || this.gitSubView !== 'tree' || !this.selectedGitMainRoot) {
      return Promise.resolve();
    }
    this.commitGraphAgain = true;
    if (!this.commitGraphRefreshing) {
      this.commitGraphRefreshing = (async () => {
        do {
          this.commitGraphAgain = false;
          await this.runCommitGraphRefresh();
        } while (
          this.commitGraphAgain &&
          !this.disposed &&
          this.viewMode === 'git' &&
          this.gitSubView === 'tree' &&
          !!this.selectedGitMainRoot
        );
      })().finally(() => {
        this.commitGraphRefreshing = undefined;
      });
    }
    return this.commitGraphRefreshing;
  }

  private async runCommitGraphRefresh(): Promise<void> {
    if (this.viewMode !== 'git' || this.gitSubView !== 'tree' || !this.selectedGitMainRoot) return;
    const mainRoot = this.selectedGitMainRoot;
    const checkoutRoot = this.activeCheckoutRoot() ?? mainRoot;
    const scope = this.gitTreeScope;
    const limit = this.gitTreeLimit;
    const seq = ++this.commitGraphSeq;
    this.commitGraphLoading = true;
    try {
      const page = await listCommitLog(checkoutRoot, { scope, limit });
      if (
        this.disposed ||
        seq !== this.commitGraphSeq ||
        this.viewMode !== 'git' ||
        this.gitSubView !== 'tree' ||
        !this.selectedGitMainRoot ||
        !samePath(this.selectedGitMainRoot, mainRoot)
      ) {
        return;
      }
      const layout = layoutCommitGraph(page.commits);
      const rows: GitCommitRowView[] = layout.rows.map((r) => ({
        hash: r.commit.hash,
        shortHash: r.commit.shortHash,
        parents: r.commit.parents,
        subject: r.commit.subject,
        author: r.commit.author,
        relativeTime: r.commit.authorTimestamp ? timeAgo(r.commit.authorTimestamp * 1000) : '',
        dateLabel: formatCommitDate(r.commit.authorTimestamp),
        refs: r.commit.refs,
        col: r.col,
        color: r.color,
        isMerge: r.isMerge,
        isHead: r.isHead,
        hasIncomingLine: r.hasIncomingLine,
        passThrough: r.passThrough,
        topMerges: r.topMerges,
        bottomEdges: r.bottomEdges,
        outLanes: r.outLanes,
      }));
      this.commitGraphCache = {
        mainRoot,
        checkoutRoot,
        scope,
        rows,
        maxColumns: layout.maxColumns,
        hasMore: page.hasMore,
      };
    } catch (err) {
      if (this.disposed || seq !== this.commitGraphSeq) return;
      this.commitGraphCache = {
        mainRoot,
        checkoutRoot,
        scope,
        rows: [],
        maxColumns: 0,
        hasMore: false,
        error: (err as Error).message,
      };
    } finally {
      if (!this.disposed && seq === this.commitGraphSeq) {
        this.commitGraphLoading = false;
        this.pushState();
      }
    }
  }

  /** Refreshes changed files, saved stashes, and ahead/push counts for the active Git Tree checkout (coalesced). */
  refreshWorkingTree(opts: { silentIfUnchanged?: boolean } = {}): Promise<void> {
    if (this.disposed || this.viewMode !== 'git' || this.gitSubView !== 'tree' || !this.selectedGitMainRoot) {
      return Promise.resolve();
    }
    this.workingTreeAgain = true;
    if (!opts.silentIfUnchanged) {
      this.workingTreeAgainSilent = false;
    }
    if (!this.workingTreeRefreshing) {
      this.workingTreeRefreshing = (async () => {
        do {
          this.workingTreeAgain = false;
          const silent = this.workingTreeAgainSilent;
          this.workingTreeAgainSilent = true;
          await this.runWorkingTreeRefresh(silent);
        } while (
          this.workingTreeAgain &&
          !this.disposed &&
          this.viewMode === 'git' &&
          this.gitSubView === 'tree' &&
          !!this.selectedGitMainRoot
        );
      })().finally(() => {
        this.workingTreeRefreshing = undefined;
      });
    }
    return this.workingTreeRefreshing;
  }

  private async runWorkingTreeRefresh(silentIfUnchanged: boolean): Promise<void> {
    if (this.viewMode !== 'git' || this.gitSubView !== 'tree' || !this.selectedGitMainRoot) return;
    const checkoutRoot = this.activeCheckoutRoot() ?? this.selectedGitMainRoot;
    const seq = ++this.workingTreeSeq;
    const prevSerialized =
      silentIfUnchanged && this.workingTreeCache && samePath(this.workingTreeCache.checkoutRoot, checkoutRoot)
        ? JSON.stringify(this.workingTreeCache)
        : undefined;
    if (!silentIfUnchanged) {
      this.workingTreeLoading = true;
    }
    try {
      const [files, rawStashes, pushStatus] = await Promise.all([
        listWorkingChanges(checkoutRoot),
        listStashes(checkoutRoot),
        getPushStatus(checkoutRoot),
      ]);
      if (
        this.disposed ||
        seq !== this.workingTreeSeq ||
        this.viewMode !== 'git' ||
        this.gitSubView !== 'tree' ||
        !samePath(this.activeCheckoutRoot() ?? '', checkoutRoot)
      ) {
        return;
      }
      const stashes: GitStashItemView[] = rawStashes.map((s) => ({
        ref: s.ref,
        index: s.index,
        message: s.message,
        relativeTime: s.timestamp ? timeAgo(s.timestamp * 1000) : '',
      }));
      const nextCache = {
        checkoutRoot,
        files,
        stagedCount: files.filter((f) => f.staged).length,
        stashes,
        pushStatus,
      };
      this.workingTreeCache = nextCache;
      this.workingTreeLoading = false;
      if (prevSerialized && JSON.stringify(nextCache) === prevSerialized) {
        return;
      }
      this.pushState();
    } catch (err) {
      if (this.disposed || seq !== this.workingTreeSeq) return;
      const checkoutProject = this.projects.findByRoot(checkoutRoot);
      const nextCache = {
        checkoutRoot,
        files: [],
        stagedCount: 0,
        stashes: [],
        pushStatus: emptyPushStatus(checkoutProject?.branch, !!checkoutProject?.detachedHead),
        error: (err as Error).message,
      };
      this.workingTreeCache = nextCache;
      this.workingTreeLoading = false;
      if (prevSerialized && JSON.stringify(nextCache) === prevSerialized) {
        return;
      }
      this.pushState();
    }
  }

  /** Fetches full commit metadata & changed files and sends them directly to the webview. */
  private async sendCommitDetails(mainRoot: string, hash: string): Promise<void> {
    if (!this.view) return;
    try {
      const raw = await getCommitDetails(mainRoot, hash);
      const details: GitCommitDetailsView = {
        hash: raw.hash,
        shortHash: raw.shortHash,
        parents: raw.parents,
        subject: raw.subject,
        body: raw.body,
        author: raw.author,
        authorEmail: raw.authorEmail,
        dateLabel: formatCommitDate(raw.authorTimestamp),
        files: raw.files,
      };
      void this.view.webview.postMessage({ type: 'commitDetails', mainRoot, hash, details });
    } catch (err) {
      void this.view.webview.postMessage({
        type: 'commitDetails',
        mainRoot,
        hash,
        error: (err as Error).message,
      });
    }
  }

  /** Returns the sidebar to Agent View and clears the selected Git Branch View repository. */
  async showAgentView(): Promise<void> {
    this.viewMode = 'agent';
    this.gitSubView = 'branches';
    this.selectedGitMainRoot = undefined;
    this.selectedGitCheckoutRoot = undefined;
    this.commitGraphCache = undefined;
    this.commitGraphLoading = false;
    this.commitGraphSeq++;
    this.workingTreeCache = undefined;
    this.workingTreeLoading = false;
    this.workingTreeSeq++;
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
        const checkoutRoot = this.activeCheckoutRoot() ?? repo.mainRoot;
        const checkoutProject = this.projects.findByRoot(checkoutRoot);
        const isWorktreeCheckout = !samePath(checkoutRoot, repo.mainRoot);
        const currentBranch = checkoutProject ? checkoutProject.branch : repo.currentBranch;
        const detachedHead = checkoutProject ? checkoutProject.detachedHead : repo.detachedHead;
        const diff = checkoutProject ? this.projects.diffFor(checkoutProject.id) : repo.diff;

        let commitGraph: GitTreeViewState | undefined;
        if (this.gitSubView === 'tree') {
          const cache =
            this.commitGraphCache &&
            samePath(this.commitGraphCache.mainRoot, repo.mainRoot) &&
            samePath(this.commitGraphCache.checkoutRoot, checkoutRoot) &&
            this.commitGraphCache.scope === this.gitTreeScope
              ? this.commitGraphCache
              : undefined;
          const wtCache =
            this.workingTreeCache && samePath(this.workingTreeCache.checkoutRoot, checkoutRoot)
              ? this.workingTreeCache
              : undefined;
          const workingTree: GitWorkingTreeState = {
            checkoutRoot,
            files: wtCache?.files ?? [],
            stagedCount: wtCache?.stagedCount ?? 0,
            stashes: wtCache?.stashes ?? [],
            pushStatus: wtCache?.pushStatus ?? emptyPushStatus(currentBranch, !!detachedHead),
            panel: { ...this.workingPanelPrefs },
            loading: this.workingTreeLoading,
            ...(wtCache?.error ? { error: wtCache.error } : {}),
          };
          commitGraph = {
            scope: this.gitTreeScope,
            rows: cache?.rows ?? [],
            maxColumns: cache?.maxColumns ?? 0,
            hasMore: cache?.hasMore ?? false,
            loading: this.commitGraphLoading,
            ...(cache?.error ? { error: cache.error } : {}),
            workingTree,
          };
        }
        const gitProject: GitProjectView = {
          id: checkoutProject?.id ?? repo.id,
          mainRoot: repo.mainRoot,
          checkoutRoot,
          ...(isWorktreeCheckout ? { isWorktreeCheckout: true } : {}),
          name: repo.name,
          isGitRepo: repo.isGitRepo,
          currentBranch,
          detachedHead,
          diff,
          subView: this.gitSubView,
          localBranches: buildBranchTree(repo.local, repo.mainRoot, repo.currentBranch, `local:${repo.mainRoot}`),
          remoteBranches: buildBranchTree(repo.remote, repo.mainRoot, repo.currentBranch, `remote:${repo.mainRoot}`),
          localCount: repo.local.length,
          remoteCount: repo.remote.length,
          ...(commitGraph ? { commitGraph } : {}),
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

  private async runWorkingAction(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      void vscode.window.showErrorMessage(`Agent Composer: ${(err as Error).message}`);
    }
  }

  private workingDeps() {
    return {
      projects: this.projects,
      agents: this.agents,
      refreshTree: () => this.refreshGitTree(),
      onCommitSucceeded: (checkoutRoot: string) => {
        void this.view?.webview.postMessage({ type: 'commitSucceeded', checkoutRoot });
      },
    };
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
        await vscode.commands.executeCommand('agentComposer.showGitView', {
          mainRoot: msg.mainRoot,
          ...(msg.checkoutRoot ? { root: msg.checkoutRoot } : {}),
        });
        break;
      case 'showAgentView':
        await vscode.commands.executeCommand('agentComposer.showAgentView');
        break;
      case 'setGitSubView':
        await this.setGitSubView(msg.subView);
        break;
      case 'setGitTreeScope':
        await this.setGitTreeScope(msg.scope);
        break;
      case 'loadMoreCommits':
        await this.loadMoreCommits();
        break;
      case 'requestCommitDetails':
        await this.sendCommitDetails(msg.mainRoot, msg.hash);
        break;
      case 'openCommitFileDiff':
        await this.runWorkingAction(() => openCommitFileDiffCommand(msg));
        break;
      case 'openCommitChanges':
        await vscode.commands.executeCommand('agentComposer.openCommitChanges', {
          mainRoot: msg.mainRoot,
          hash: msg.hash,
        });
        break;
      case 'copyCommitHash':
        await vscode.commands.executeCommand('agentComposer.copyCommitHash', {
          hash: msg.hash,
        });
        break;
      case 'createBranchFromCommit':
        await vscode.commands.executeCommand('agentComposer.createBranchFromCommit', {
          mainRoot: msg.mainRoot,
          hash: msg.hash,
        });
        break;
      case 'setWorkingPanelPrefs':
        await this.setWorkingPanelPrefs({
          ...(msg.position !== undefined ? { position: msg.position } : {}),
          ...(msg.sizePct !== undefined ? { sizePct: msg.sizePct } : {}),
          ...(msg.open !== undefined ? { open: msg.open } : {}),
        });
        break;
      case 'stageFiles':
        await this.runWorkingAction(() => stageFilesCommand(this.workingDeps(), msg.checkoutRoot, msg.paths));
        break;
      case 'unstageFiles':
        await this.runWorkingAction(() => unstageFilesCommand(this.workingDeps(), msg.checkoutRoot, msg.paths));
        break;
      case 'stageAll':
        await this.runWorkingAction(() => stageAllCommand(this.workingDeps(), msg.checkoutRoot));
        break;
      case 'unstageAll':
        await this.runWorkingAction(() => unstageAllCommand(this.workingDeps(), msg.checkoutRoot));
        break;
      case 'openWorkingFileDiff':
        await this.runWorkingAction(() => openWorkingFileDiffCommand(msg));
        break;
      case 'discardWorkingChanges':
        await this.runWorkingAction(() =>
          discardWorkingChangesCommand(this.workingDeps(), msg.checkoutRoot, msg.paths),
        );
        break;
      case 'stashChanges':
        await this.runWorkingAction(() => stashChangesCommand(this.workingDeps(), msg.checkoutRoot));
        break;
      case 'popStash':
        await this.runWorkingAction(() => popStashCommand(this.workingDeps(), msg.checkoutRoot, msg.ref));
        break;
      case 'applyStash':
        await this.runWorkingAction(() => applyStashCommand(this.workingDeps(), msg.checkoutRoot, msg.ref));
        break;
      case 'dropStash':
        await this.runWorkingAction(() => dropStashCommand(this.workingDeps(), msg.checkoutRoot, msg.ref));
        break;
      case 'commitChanges':
        await this.runWorkingAction(() => commitChangesCommand(this.workingDeps(), msg.checkoutRoot, msg.message));
        break;
      case 'pushBranch':
        await this.runWorkingAction(() => pushCurrentBranchCommand(this.workingDeps(), msg.checkoutRoot));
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
    this.disposed = true;
    this.disposables.forEach((d) => d.dispose());
  }
}
