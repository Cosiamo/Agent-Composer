import * as path from 'path';
import * as vscode from 'vscode';
import type { WorkingFileChange } from '../../types';
import {
  applyStash,
  commitChanges,
  discardWorkingChanges,
  dropStash,
  getPushStatus,
  hasHeadCommit,
  isDirty,
  listWorkingChanges,
  popStash,
  pushCurrentBranch,
  stageAll,
  stageFiles,
  stashChanges,
  unstageAll,
  unstageFiles,
  type PushBranchResult,
} from '../../core/git';
import type { AgentManager } from '../agents';
import { gitUri } from '../gitContentProvider';
import type { ProjectManager } from '../projects';
import { modalAsk, type Ask } from './context';

export interface WorkingTreeCommandDeps {
  projects: ProjectManager;
  agents: AgentManager;
  refreshTree?: () => Promise<void>;
  onCommitSucceeded?: (checkoutRoot: string) => void;
  ask?: Ask;
  promptStashMessage?: () => Promise<string | undefined>;
  pickRemote?: (remotes: string[], branch: string) => Promise<string | undefined>;
  notify?: (message: string) => Thenable<unknown>;
}

async function refreshAll(deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree'>): Promise<void> {
  await deps.projects.refreshGit();
  await deps.agents.refreshBranches();
  await deps.refreshTree?.();
}

/** Opens a single working-tree file's diff (or the file directly when untracked / on an unborn branch). */
export async function openWorkingFileDiffCommand(arg: {
  checkoutRoot: string;
  file: WorkingFileChange;
}): Promise<boolean> {
  if (!arg?.checkoutRoot || !arg.file?.path) return false;
  const { checkoutRoot, file } = arg;
  const fileUri = vscode.Uri.file(path.join(checkoutRoot, file.path));

  if (file.untracked) {
    await vscode.commands.executeCommand('vscode.open', fileUri);
    return true;
  }

  const hasHead = await hasHeadCommit(checkoutRoot);
  if (!hasHead) {
    if (file.status === 'D') return false;
    const emptyLeft = gitUri(checkoutRoot, '', file.path);
    await vscode.commands.executeCommand('vscode.diff', emptyLeft, fileUri, `${path.basename(file.path)} (New)`);
    return true;
  }

  const leftUri =
    file.status === 'A'
      ? gitUri(checkoutRoot, '', file.path)
      : gitUri(checkoutRoot, 'HEAD', file.oldPath ?? file.path);
  const rightUri = file.status === 'D' ? gitUri(checkoutRoot, '', file.path) : fileUri;
  const title = `${path.basename(file.path)} (Working Tree)`;
  await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
  return true;
}

export async function stageFilesCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree'>,
  checkoutRoot: string,
  paths: string[],
): Promise<void> {
  await stageFiles(checkoutRoot, paths);
  await refreshAll(deps);
}

export async function unstageFilesCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree'>,
  checkoutRoot: string,
  paths: string[],
): Promise<void> {
  await unstageFiles(checkoutRoot, paths);
  await refreshAll(deps);
}

export async function stageAllCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree'>,
  checkoutRoot: string,
): Promise<void> {
  await stageAll(checkoutRoot);
  await refreshAll(deps);
}

export async function unstageAllCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree'>,
  checkoutRoot: string,
): Promise<void> {
  await unstageAll(checkoutRoot);
  await refreshAll(deps);
}

/**
 * Discards uncommitted changes (for specific `paths` or for the entire working tree when `paths` is omitted)
 * after an explicit modal confirmation.
 */
export async function discardWorkingChangesCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree' | 'ask' | 'notify'>,
  checkoutRoot: string,
  paths?: string[],
): Promise<boolean> {
  const ask = deps.ask ?? modalAsk;
  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  const allChanges = await listWorkingChanges(checkoutRoot);
  if (allChanges.length === 0) {
    void notify('Working tree is already clean.');
    return false;
  }

  const isSubset = Array.isArray(paths) && paths.length > 0;
  const wanted = isSubset ? new Set(paths) : undefined;
  const targetFiles = wanted ? allChanges.filter((f) => wanted.has(f.path)) : allChanges;
  if (targetFiles.length === 0) return false;

  const deletableCount = targetFiles.filter((f) => f.untracked || f.indexStatus === 'A').length;
  let heading: string;
  let detail: string;
  let confirmLabel = 'Discard Changes';

  if (targetFiles.length === 1) {
    const file = targetFiles[0];
    if (deletableCount === 1) {
      heading = `Discard and delete ${file.path}?`;
      detail = 'This newly created file is not in HEAD and will be permanently deleted. This cannot be undone.';
      confirmLabel = 'Delete File';
    } else {
      heading = `Discard changes to ${file.path}?`;
      detail = 'This will revert the file back to HEAD (including any staged changes) and cannot be undone.';
    }
  } else {
    const preview = targetFiles
      .slice(0, 6)
      .map((f) => `• ${f.path}`)
      .join('\n');
    const overflow = targetFiles.length > 6 ? `\n…and ${targetFiles.length - 6} more` : '';
    const deleteNote =
      deletableCount > 0
        ? `\n\n${deletableCount} untracked/new ${deletableCount === 1 ? 'file' : 'files'} will be permanently deleted.`
        : '';
    heading = isSubset
      ? `Revert ${targetFiles.length} selected files?`
      : `Revert all ${targetFiles.length} uncommitted changes?`;
    detail = `${preview}${overflow}${deleteNote}\n\nThis cannot be undone.`;
  }

  const choice = await ask(heading, detail, confirmLabel);
  if (choice !== confirmLabel) return false;

  await discardWorkingChanges(checkoutRoot, isSubset ? targetFiles.map((f) => f.path) : undefined);
  await refreshAll(deps);
  return true;
}

/** Prompts for an optional message and stashes all uncommitted working changes (including untracked files). */
export async function stashChangesCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree' | 'promptStashMessage' | 'notify'>,
  checkoutRoot: string,
): Promise<boolean> {
  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  if (!(await hasHeadCommit(checkoutRoot))) {
    throw new Error('Cannot stash changes before the first commit.');
  }
  if (!(await isDirty(checkoutRoot))) {
    void notify('No uncommitted changes to stash.');
    return false;
  }

  const message = deps.promptStashMessage
    ? await deps.promptStashMessage()
    : await vscode.window.showInputBox({
        title: 'Stash Working Changes',
        placeHolder: 'Optional stash message (press Enter to stash without a message)',
        prompt: 'All staged, unstaged, and untracked changes will be stashed.',
      });

  if (message === undefined) return false;

  const stashed = await stashChanges(checkoutRoot, message);
  await refreshAll(deps);
  if (stashed) {
    void notify(message.trim() ? `Stashed changes: "${message.trim()}".` : 'Stashed working changes.');
  }
  return stashed;
}

export async function popStashCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree' | 'notify'>,
  checkoutRoot: string,
  ref: string,
): Promise<void> {
  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  try {
    await popStash(checkoutRoot, ref);
    void notify(`Popped ${ref}.`);
  } finally {
    await refreshAll(deps);
  }
}

export async function applyStashCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree' | 'notify'>,
  checkoutRoot: string,
  ref: string,
): Promise<void> {
  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  try {
    await applyStash(checkoutRoot, ref);
    void notify(`Applied ${ref}.`);
  } finally {
    await refreshAll(deps);
  }
}

export async function dropStashCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree' | 'ask' | 'notify'>,
  checkoutRoot: string,
  ref: string,
): Promise<boolean> {
  const ask = deps.ask ?? modalAsk;
  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  const choice = await ask(`Drop ${ref}?`, 'This permanently removes the saved stash entry and cannot be undone.', 'Drop Stash');
  if (choice !== 'Drop Stash') return false;
  await dropStash(checkoutRoot, ref);
  await refreshAll(deps);
  void notify(`Dropped ${ref}.`);
  return true;
}

/**
 * Commits currently staged files with `message`. If no files are staged yet, asks the user
 * whether to stage all uncommitted changes and commit.
 */
export async function commitChangesCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree' | 'onCommitSucceeded' | 'ask' | 'notify'>,
  checkoutRoot: string,
  message: string,
): Promise<{ hash: string; shortHash: string } | undefined> {
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('Enter a commit message.');
  }

  const changes = await listWorkingChanges(checkoutRoot);
  if (changes.length === 0) {
    throw new Error('There are no uncommitted changes to commit.');
  }

  const hasStaged = changes.some((f) => f.staged);
  if (!hasStaged) {
    const ask = deps.ask ?? modalAsk;
    const count = changes.length;
    const choice = await ask(
      `Stage all ${count} ${count === 1 ? 'change' : 'changes'} and commit?`,
      'No files are currently staged. Stage all uncommitted changes and create the commit?',
      'Stage All & Commit',
    );
    if (choice !== 'Stage All & Commit') return undefined;
    await stageAll(checkoutRoot);
  }

  const result = await commitChanges(checkoutRoot, trimmed);
  deps.onCommitSucceeded?.(checkoutRoot);
  await refreshAll(deps);

  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  void notify(`Committed ${result.shortHash}.`);
  return result;
}

/** Pushes the current branch to its remote (or publishes it with `-u` when no upstream exists yet). */
export async function pushCurrentBranchCommand(
  deps: Pick<WorkingTreeCommandDeps, 'projects' | 'agents' | 'refreshTree' | 'pickRemote' | 'notify'>,
  checkoutRoot: string,
): Promise<PushBranchResult | undefined> {
  const status = await getPushStatus(checkoutRoot);
  if (status.detachedHead || !status.branch) {
    throw new Error('Cannot push from a detached HEAD. Check out a branch first.');
  }
  if (!status.hasHeadCommit) {
    throw new Error('Cannot push before making at least one commit.');
  }
  if (status.remotes.length === 0) {
    throw new Error('No remote repository is configured.');
  }

  let targetRemote = status.remoteName;
  if (status.needsPublish && status.remotes.length > 1) {
    const ordered = status.remotes.includes('origin')
      ? ['origin', ...status.remotes.filter((r) => r !== 'origin').sort()]
      : [...status.remotes].sort();
    targetRemote = deps.pickRemote
      ? await deps.pickRemote(ordered, status.branch)
      : await vscode.window.showQuickPick(ordered, {
          title: `Publish ${status.branch}`,
          placeHolder: `Select the remote to push "${status.branch}" to`,
        });
    if (!targetRemote) return undefined;
  }

  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: status.needsPublish
          ? `Publishing ${status.branch} to ${targetRemote ?? status.remotes[0]}…`
          : `Pushing ${status.branch}…`,
      },
      () => pushCurrentBranch(checkoutRoot, targetRemote ? { remoteName: targetRemote } : undefined),
    );
    void notify(
      result.published
        ? `Published ${result.branch} to ${result.remoteName}.`
        : `Pushed ${result.branch} to ${result.remoteName}.`,
    );
    return result;
  } finally {
    await refreshAll(deps);
  }
}
