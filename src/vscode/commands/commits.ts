import * as path from 'path';
import * as vscode from 'vscode';
import { createBranchAtCommit, getCommitDetails, refExists, runGit, switchBranch } from '../../core/git';
import type { AgentManager } from '../agents';
import { gitUri } from '../gitContentProvider';
import type { ProjectManager } from '../projects';
import { asContextArg } from './context';

export interface OpenCommitFileDiffArg {
  mainRoot: string;
  hash: string;
  parentHash?: string;
  status: 'A' | 'M' | 'D' | 'R';
  path: string;
  oldPath?: string;
}

/** Opens a single file's diff for a commit against its first parent (or empty file for added/root commits). */
export async function openCommitFileDiffCommand(arg: OpenCommitFileDiffArg): Promise<boolean> {
  if (!arg?.mainRoot || !arg.hash || !arg.path) return false;
  const shortHash = arg.hash.slice(0, 7);
  const leftRef = arg.status === 'A' || !arg.parentHash ? '' : arg.parentHash;
  const rightRef = arg.status === 'D' ? '' : arg.hash;
  const leftPath = arg.oldPath ?? arg.path;
  const leftUri = gitUri(arg.mainRoot, leftRef, leftPath);
  const rightUri = gitUri(arg.mainRoot, rightRef, arg.path);
  const title = `${path.basename(arg.path)} (${shortHash})`;
  await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
  return true;
}

/** Opens all changed files in a commit inside VS Code's multi-file diff viewer. */
export async function openCommitChangesCommand(arg?: unknown): Promise<boolean> {
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot || !ctx.hash) {
    throw new Error("Right-click a commit in a project's Git Tree to view its changes.");
  }
  const details = await getCommitDetails(ctx.mainRoot, ctx.hash);
  if (details.files.length === 0) {
    void vscode.window.showInformationMessage(`Commit ${details.shortHash} has no file changes.`);
    return false;
  }
  const parentHash = details.parents[0];
  const resources = details.files.map((f) => {
    const fileUri = vscode.Uri.file(path.join(ctx.mainRoot!, f.path));
    const original = f.status === 'A' || !parentHash ? undefined : gitUri(ctx.mainRoot!, parentHash, f.oldPath ?? f.path);
    const modified = f.status === 'D' ? undefined : gitUri(ctx.mainRoot!, details.hash, f.path);
    return [fileUri, original, modified];
  });
  const repoName = path.basename(ctx.mainRoot);
  const title = `${repoName} (${details.shortHash}): ${details.subject}`;
  await vscode.commands.executeCommand('vscode.changes', title, resources);
  return true;
}

/** Copies the selected commit's full hash to the clipboard. */
export async function copyCommitHashCommand(
  arg?: unknown,
  writeClipboard: (text: string) => Thenable<void> = (text) => vscode.env.clipboard.writeText(text),
): Promise<string | undefined> {
  const ctx = asContextArg(arg);
  const hash = typeof arg === 'string' ? arg : ctx?.hash;
  if (!hash) {
    throw new Error("Right-click a commit in a project's Git Tree to copy its hash.");
  }
  await writeClipboard(hash);
  void vscode.window.showInformationMessage(`Copied commit hash ${hash.slice(0, 7)}.`);
  return hash;
}

/** Copies the selected commit's full message (subject + body) to the clipboard. */
export async function copyCommitMessageCommand(
  arg?: unknown,
  writeClipboard: (text: string) => Thenable<void> = (text) => vscode.env.clipboard.writeText(text),
): Promise<string | undefined> {
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot || !ctx.hash) {
    throw new Error("Right-click a commit in a project's Git Tree to copy its message.");
  }
  const details = await getCommitDetails(ctx.mainRoot, ctx.hash);
  const message = details.body ? `${details.subject}\n\n${details.body}` : details.subject;
  await writeClipboard(message);
  void vscode.window.showInformationMessage(`Copied commit message for ${details.shortHash}.`);
  return message;
}

export interface CreateBranchFromCommitDeps {
  projects: ProjectManager;
  agents: AgentManager;
  refreshCommitGraph?: () => Promise<void>;
  promptBranchName?: (shortHash: string, mainRoot: string) => Promise<string | undefined>;
  notifyCreated?: (branchName: string, shortHash: string) => Thenable<string | undefined>;
}

/** Prompts for a branch name and creates a new local branch at the selected commit. */
export async function createBranchFromCommitCommand(
  deps: CreateBranchFromCommitDeps,
  arg?: unknown,
): Promise<string | undefined> {
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot || !ctx.hash) {
    throw new Error("Right-click a commit in a project's Git Tree to create a branch from it.");
  }
  const mainRoot = ctx.mainRoot;
  const hash = ctx.hash;
  const shortHash = ctx.shortHash || hash.slice(0, 7);

  const branchName = deps.promptBranchName
    ? await deps.promptBranchName(shortHash, mainRoot)
    : await vscode.window.showInputBox({
        title: `Create Branch from ${shortHash}`,
        placeHolder: 'feature/my-branch',
        prompt: `Enter a name for the new branch starting at commit ${shortHash}`,
        validateInput: async (value) => {
          const v = value.trim();
          if (!v) return 'Enter a branch name.';
          if (v.startsWith('-')) return 'Branch name cannot start with "-".';
          if (await refExists(mainRoot, `refs/heads/${v}`)) {
            return `Branch "${v}" already exists.`;
          }
          try {
            await runGit(mainRoot, ['check-ref-format', '--branch', v]);
            return undefined;
          } catch {
            return "That isn't a valid Git branch name.";
          }
        },
      });

  if (!branchName?.trim()) return undefined;
  const trimmed = branchName.trim();

  await createBranchAtCommit(mainRoot, trimmed, hash);
  await deps.projects.refreshGit();
  await deps.refreshCommitGraph?.();

  const notify =
    deps.notifyCreated ??
    ((name: string, short: string) =>
      vscode.window.showInformationMessage(`Created branch "${name}" at ${short}.`, 'Checkout'));
  const choice = await notify(trimmed, shortHash);
  if (choice === 'Checkout') {
    await switchBranch(mainRoot, { branch: trimmed });
    await deps.projects.refreshGit();
    await deps.agents.refreshBranches();
    await deps.refreshCommitGraph?.();
  }
  return trimmed;
}
