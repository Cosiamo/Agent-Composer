export type HarnessId = 'claude' | 'codex' | 'antigravity';

export type AgentStatus = 'starting' | 'idle' | 'working' | 'needs-you' | 'done' | 'running' | 'stopped';

export type CommitGraphScope = 'all' | 'current';

export type CommitRefKind = 'head' | 'local' | 'remote' | 'tag';

export type WorkingPanelPosition = 'top' | 'bottom' | 'left' | 'right';

export type WorkingFileStatus = 'M' | 'A' | 'D' | 'R' | 'U' | 'C';

/** A single file with staged, unstaged, or untracked working-tree changes. */
export interface WorkingFileChange {
  /** Path relative to the checkout root, forward slashes. */
  path: string;
  oldPath?: string;
  status: WorkingFileStatus;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
  added?: number;
  removed?: number;
}

export interface GitStashEntry {
  /** Stash selector such as `stash@{0}`. */
  ref: string;
  index: number;
  message: string;
  /** Unix timestamp in seconds. */
  timestamp: number;
}

export interface GitPushStatus {
  branch?: string;
  detachedHead: boolean;
  hasHeadCommit: boolean;
  upstreamRef?: string;
  remoteName?: string;
  aheadCount: number;
  behindCount: number;
  canPush: boolean;
  needsPublish: boolean;
  remotes: string[];
}

/** 1-based, inclusive line range. */
export interface LineRange {
  start: number;
  end: number;
}

/** Uncommitted working-tree line changes for a project or worktree. */
export interface DiffStats {
  added: number;
  removed: number;
  files: number;
  dirty: boolean;
}

/** Token and context usage reported by a harness or read from its saved session log. */
export interface AgentUsage {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  contextWindowSize?: number;
  contextUsedTokens?: number;
  contextUsedPercent?: number;
  turns?: number;
  costUsd?: number;
  source: 'live' | 'session';
  updatedAt: number;
}

/** A project (main repository/folder or linked worktree) associated with Agent Composer. */
export interface ProjectRecord {
  id: string;
  /** Working directory for this entry: the main checkout, non-git folder, or a linked worktree. */
  root: string;
  /** Main git repository root (equals `root` for non-worktree entries). */
  mainRoot: string;
  /** Display name of the repository or folder. */
  name: string;
  /** True when this entry represents a linked git worktree (shown as its own project in Agent View). */
  isWorktree: boolean;
  /** True only when Agent Composer created this worktree via `git worktree add`. */
  createdWorktree?: boolean;
  /** Currently checked-out branch name, if any. */
  branch?: string;
  /** True when Git confirmed detached HEAD (distinct from a non-Git folder). */
  detachedHead?: boolean;
  /** True when the folder is inside a Git repository. */
  isGitRepo: boolean;
  createdAt: number;
}

export interface AgentRecord {
  id: string;
  harness: HarnessId;
  /** Associated ProjectRecord id (main project or worktree project). */
  projectId: string;
  /** Main repository root (or the folder itself when it isn't a git repo). */
  projectRoot: string;
  projectName: string;
  /** Folder the harness runs in: the main checkout or a worktree. */
  cwd: string;
  branch?: string;
  /** A successful Git query found a detached HEAD, rather than a non-Git folder. */
  detachedHead?: boolean;
  worktree: boolean;
  /** True only when Agent Composer ran `git worktree add` for this checkout. */
  createdWorktree?: boolean;
  /** Per-agent secret that authorizes this agent's status reports. */
  hookKey?: string;
  label: string;
  /** Claude: minted --session-id. Codex: thread id from notify. Antigravity: conversation id from title hook. */
  sessionId?: string;
  /** Optional user-defined name for the session. */
  sessionName?: string;
  /** Live or cached one-line summary of the conversation topic. */
  sessionTitle?: string;
  conversationStarted: boolean;
  status: AgentStatus;
  /** The agent's final reply of its most recent turn, as reported via hooks. Never sent to other windows. */
  lastResponse?: string;
  /** Latest usage metrics reported live by the harness (such as Antigravity context_window payloads). */
  usage?: AgentUsage;
  /** True while the tab should exist (also true across a VS Code shutdown so it gets restored). */
  running: boolean;
  createdAt: number;
  /** Last status report or user interaction. Orders Agent View newest-first. */
  lastActiveAt?: number;
}

/** What one window tells others about an agent tab it hosts. */
export interface AgentInfo
  extends Omit<AgentRecord, 'sessionId' | 'sessionName' | 'sessionTitle' | 'hookKey' | 'lastResponse' | 'usage'> {
  windowId: string;
  windowName: string;
}
