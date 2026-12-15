import type { AgentStatus, DiffStats, HarnessId } from '../types';

export type ViewMode = 'agent' | 'git';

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

export interface GitProjectView {
  id: string;
  mainRoot: string;
  name: string;
  isGitRepo: boolean;
  currentBranch?: string;
  detachedHead?: boolean;
  diff?: DiffStats;
  localBranches: GitBranchTreeNode[];
  remoteBranches: GitBranchTreeNode[];
  localCount: number;
  remoteCount: number;
}

export interface SidebarState {
  mode: ViewMode;
  agentProjects: AgentProjectView[];
  /** Selected repository's Git tree when `mode === 'git'`. */
  gitProject?: GitProjectView;
}

export type ExtensionToWebviewMessage = { type: 'state'; state: SidebarState };

export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | { type: 'addProject' }
  | { type: 'newAgent'; projectId?: string }
  | { type: 'openDiff'; projectId: string }
  | { type: 'activateAgent'; agentId: string }
  | { type: 'showOlderSessions'; projectId: string }
  | { type: 'openGitTree'; mainRoot: string }
  | { type: 'showAgentView' }
  | { type: 'openAgentOnBranch'; mainRoot: string; branch: string; remote: boolean; remoteRef?: string }
  | { type: 'checkoutBranch'; mainRoot: string; branch: string; remote: boolean; remoteRef?: string }
  | { type: 'pullRemoteBranch'; mainRoot: string; branch: string; remoteRef: string; remoteName?: string };
