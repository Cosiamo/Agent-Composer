import type {
  AgentStatus,
  CommitGraphScope,
  CommitRefKind,
  DiffStats,
  GitPushStatus,
  HarnessId,
  WorkingFileChange,
  WorkingPanelPosition,
} from '../types';

export type ViewMode = 'agent' | 'git';
export type GitSubView = 'branches' | 'tree';

export interface AgentItemView {
  id: string;
  harness: HarnessId;
  harnessName: string;
  /** One-line summary of the topic discussed with the agent (fallback to harness name before first prompt). */
  summary: string;
  hasConversationSummary: boolean;
  status: AgentStatus;
  statusLabel: string;
  /** True when the agent terminal tab is running; false when closed/stopped (grayed out, resumable). */
  open: boolean;
  /** True when discovered on disk from a standalone CLI session rather than created inside Agent Composer. */
  external?: boolean;
  branch?: string;
  detachedHead?: boolean;
  /** Shown when a closed session was previously on a different branch than the project's current branch. */
  previousBranchNotice?: string;
  cwd: string;
  worktree: boolean;
  iconUri: string;
  lastActiveLabel: string;
}

export interface AgentProjectView {
  id: string;
  root: string;
  mainRoot: string;
  name: string;
  isWorktree: boolean;
  isGitRepo: boolean;
  branch?: string;
  detachedHead?: boolean;
  diff?: DiffStats;
  agents: AgentItemView[];
  /** Number of additional older discovered sessions available behind "Show older sessions…". */
  hiddenSessionCount: number;
}

export interface GitBranchFolderView {
  kind: 'folder';
  id: string;
  label: string;
  prefix: string;
  children: GitBranchTreeNode[];
}

export interface GitBranchLeafView {
  kind: 'branch';
  id: string;
  label: string;
  fullName: string;
  remote: boolean;
  remoteRef?: string;
  remoteName?: string;
  /** True when checked out in the repository's main folder. */
  isCurrent: boolean;
  /** True when checked out in a linked git worktree. */
  checkedOutInWorktree: boolean;
  checkedOutAt?: string;
  /** Number of commits on the matching remote branch that need to be pulled into the local branch. */
  behindCount?: number;
  /** For behind local branches: the matched remote ref to pull from (e.g. `origin/feature/x`). */
  behindRemoteRef?: string;
  /** For behind local branches: the matched remote name (e.g. `origin`). */
  behindRemoteName?: string;
}

export type GitBranchTreeNode = GitBranchFolderView | GitBranchLeafView;

export interface GitCommitRefView {
  kind: CommitRefKind;
  name: string;
  isHead: boolean;
  isWorktree?: boolean;
}

export interface GitCommitGraphEdgeView {
  fromCol: number;
  toCol: number;
  color: number;
}

export interface GitCommitLaneSlotView {
  col: number;
  color: number;
}

export interface GitCommitRowView {
  hash: string;
  shortHash: string;
  parents: string[];
  subject: string;
  author: string;
  relativeTime: string;
  dateLabel: string;
  refs: GitCommitRefView[];
  col: number;
  color: number;
  isMerge: boolean;
  isHead: boolean;
  hasIncomingLine: boolean;
  passThrough: GitCommitLaneSlotView[];
  topMerges: GitCommitGraphEdgeView[];
  bottomEdges: GitCommitGraphEdgeView[];
  outLanes: GitCommitLaneSlotView[];
}

export interface GitCommitFileView {
  status: 'A' | 'M' | 'D' | 'R';
  path: string;
  oldPath?: string;
  added?: number;
  removed?: number;
}

export interface GitCommitDetailsView {
  hash: string;
  shortHash: string;
  parents: string[];
  subject: string;
  body: string;
  author: string;
  authorEmail: string;
  dateLabel: string;
  files: GitCommitFileView[];
}

export interface GitStashItemView {
  ref: string;
  index: number;
  message: string;
  relativeTime: string;
}

export interface GitWorkingPanelPrefs {
  position: WorkingPanelPosition;
  /** Size of the Working Changes panel as a percentage (15–75) of the Git Tree workspace. */
  sizePct: number;
  open: boolean;
}

export interface GitWorkingTreeState {
  checkoutRoot: string;
  files: WorkingFileChange[];
  stagedCount: number;
  stashes: GitStashItemView[];
  pushStatus: GitPushStatus;
  panel: GitWorkingPanelPrefs;
  loading?: boolean;
  error?: string;
}

export interface GitTreeViewState {
  scope: CommitGraphScope;
  rows: GitCommitRowView[];
  maxColumns: number;
  hasMore: boolean;
  loading?: boolean;
  error?: string;
  workingTree?: GitWorkingTreeState;
}

export interface GitProjectView {
  id: string;
  mainRoot: string;
  /** Active checkout folder for working-tree actions (mainRoot or linked worktree root). */
  checkoutRoot: string;
  isWorktreeCheckout?: boolean;
  name: string;
  isGitRepo: boolean;
  currentBranch?: string;
  detachedHead?: boolean;
  diff?: DiffStats;
  subView: GitSubView;
  localBranches: GitBranchTreeNode[];
  remoteBranches: GitBranchTreeNode[];
  localCount: number;
  remoteCount: number;
  /** Commit graph state when `subView === 'tree'`. */
  commitGraph?: GitTreeViewState;
}

export interface SidebarState {
  mode: ViewMode;
  agentProjects: AgentProjectView[];
  /** Selected repository's branches when `mode === 'git'`. */
  gitProject?: GitProjectView;
}

export type ExtensionToWebviewMessage =
  | { type: 'state'; state: SidebarState }
  | { type: 'commitDetails'; mainRoot: string; hash: string; details?: GitCommitDetailsView; error?: string }
  | { type: 'commitSucceeded'; checkoutRoot: string };

export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | { type: 'addProject' }
  | { type: 'newAgent'; projectId?: string }
  | { type: 'openDiff'; projectId: string }
  | { type: 'activateAgent'; agentId: string }
  | { type: 'showOlderSessions'; projectId: string }
  | { type: 'openGitTree'; mainRoot: string; checkoutRoot?: string }
  | { type: 'showAgentView' }
  | { type: 'setGitSubView'; subView: GitSubView }
  | { type: 'setGitTreeScope'; scope: CommitGraphScope }
  | { type: 'loadMoreCommits' }
  | { type: 'requestCommitDetails'; mainRoot: string; hash: string }
  | {
      type: 'openCommitFileDiff';
      mainRoot: string;
      hash: string;
      parentHash?: string;
      status: 'A' | 'M' | 'D' | 'R';
      path: string;
      oldPath?: string;
    }
  | { type: 'openCommitChanges'; mainRoot: string; hash: string }
  | { type: 'copyCommitHash'; hash: string }
  | { type: 'createBranchFromCommit'; mainRoot: string; hash: string }
  | { type: 'setWorkingPanelPrefs'; position?: WorkingPanelPosition; sizePct?: number; open?: boolean }
  | { type: 'stageFiles'; checkoutRoot: string; paths: string[] }
  | { type: 'unstageFiles'; checkoutRoot: string; paths: string[] }
  | { type: 'stageAll'; checkoutRoot: string }
  | { type: 'unstageAll'; checkoutRoot: string }
  | { type: 'openWorkingFileDiff'; checkoutRoot: string; file: WorkingFileChange }
  | { type: 'discardWorkingChanges'; checkoutRoot: string; paths?: string[] }
  | { type: 'stashChanges'; checkoutRoot: string }
  | { type: 'popStash'; checkoutRoot: string; ref: string }
  | { type: 'applyStash'; checkoutRoot: string; ref: string }
  | { type: 'dropStash'; checkoutRoot: string; ref: string }
  | { type: 'commitChanges'; checkoutRoot: string; message: string }
  | { type: 'pushBranch'; checkoutRoot: string }
  | { type: 'openAgentOnBranch'; mainRoot: string; branch: string; remote: boolean; remoteRef?: string }
  | { type: 'checkoutBranch'; mainRoot: string; branch: string; remote: boolean; remoteRef?: string }
  | { type: 'pullRemoteBranch'; mainRoot: string; branch: string; remoteRef: string; remoteName?: string };
