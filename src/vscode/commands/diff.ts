import * as path from 'path';
import * as vscode from 'vscode';
import { hasHeadCommit, uncommittedChangedFiles } from '../../core/git';
import { gitUri } from '../gitContentProvider';
import type { ProjectManager } from '../projects';
import { resolveProjectId } from './context';

/**
 * Opens VS Code's multi-file diff viewer showing every uncommitted change (staged, unstaged, and untracked)
 * in the selected project or worktree.
 */
export async function openUncommittedChanges(projects: ProjectManager, arg?: unknown): Promise<boolean> {
  const projectId = await resolveProjectId(projects, arg, 'Project whose uncommitted changes to view');
  if (!projectId) return false;
  const project = projects.get(projectId);
  if (!project) return false;
  if (!project.isGitRepo) {
    void vscode.window.showInformationMessage(`${project.name} is not a Git repository.`);
    return false;
  }

  const files = await uncommittedChangedFiles(project.root);
  if (files.length === 0) {
    void vscode.window.showInformationMessage(`No uncommitted changes in ${project.name}.`);
    await projects.refreshGit();
    return false;
  }

  const hasHead = await hasHeadCommit(project.root);
  const resources = files.map((f) => {
    const fileUri = vscode.Uri.file(path.join(project.root, f.path));
    const original = !hasHead || f.status === 'A' ? undefined : gitUri(project.root, 'HEAD', f.oldPath ?? f.path);
    const modified = f.status === 'D' ? undefined : fileUri;
    return [fileUri, original, modified];
  });

  const title = project.isWorktree
    ? `${project.name} (${project.branch ?? 'worktree'}): Uncommitted Changes`
    : `${project.name}: Uncommitted Changes`;
  await vscode.commands.executeCommand('vscode.changes', title, resources);
  return true;
}
