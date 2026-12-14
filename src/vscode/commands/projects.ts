import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ProjectRecord } from '../../types';
import { isDirty, removeWorktreeRobust } from '../../core/git';
import { normPath, samePath } from '../../core/paths';
import type { AgentManager } from '../agents';
import type { ContextService } from '../contextService';
import type { ProjectManager } from '../projects';
import { asContextArg, modalAsk, resolveProjectId, type Ask } from './context';

const RECENT_KEY = 'agentComposer.recentProjects';
const MAX_RECENT = 15;

export const REMOVE_ONLY = 'Remove from List Only';
export const REMOVE_AND_DELETE_WORKTREE = 'Remove and Delete Worktree Folder';
export const KEEP_FOLDER = 'Keep Folder';
export const DELETE_CHANGES = 'Delete Changes and Remove';

interface FolderPickItem extends vscode.QuickPickItem {
  folder?: string;
  browse?: boolean;
}

export async function rememberRecentFolder(memento: vscode.Memento, folder: string): Promise<void> {
  const recent = memento.get<string[]>(RECENT_KEY, []).filter((p) => !samePath(p, folder));
  await memento.update(RECENT_KEY, [folder, ...recent].slice(0, MAX_RECENT));
}

export interface AddProjectDeps {
  projects: ProjectManager;
  context: ContextService;
  memento: vscode.Memento;
  pickFolder?: () => Promise<string | undefined>;
}

/** Lets the user associate a project folder (from any open VS Code window, recent projects, or disk) with Agent Composer. */
export async function addProjectFlow(deps: AddProjectDeps): Promise<ProjectRecord | undefined> {
  const folder = deps.pickFolder ? await deps.pickFolder() : await pickProjectFolder(deps);
  if (!folder) return undefined;
  const project = await deps.projects.addFolder(folder);
  await rememberRecentFolder(deps.memento, project.mainRoot);
  return project;
}

async function pickProjectFolder(deps: AddProjectDeps): Promise<string | undefined> {
  const existing = new Set(deps.projects.list().map((p) => normPath(p.root)));
  const items: FolderPickItem[] = [];
  const seen = new Set<string>();
  const add = (folder: string, description: string) => {
    const key = normPath(folder);
    if (seen.has(key) || existing.has(key)) return;
    seen.add(key);
    items.push({ label: `$(folder) ${path.basename(folder)}`, description, detail: folder, folder });
  };
  for (const w of (await deps.context.windows()).windows) {
    for (const f of w.folders) {
      add(f.path, w.windowId === deps.context.selfId ? 'open in this window' : `open in ${w.name}`);
    }
  }
  for (const f of deps.memento.get<string[]>(RECENT_KEY, [])) {
    if (fs.existsSync(f)) add(f, 'recent');
  }
  items.push({ label: '$(folder-opened) Browse for a folder…', browse: true });

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Add Project to Agent Composer',
    placeHolder: 'Choose a project folder to associate with Agent Composer',
    matchOnDetail: true,
  });
  if (!picked) return undefined;
  if (!picked.browse) return picked.folder;
  const chosen = await vscode.window.showOpenDialog({
    canSelectFolders: true,
    canSelectFiles: false,
    openLabel: 'Add Project',
  });
  return chosen?.[0]?.fsPath;
}

export interface RemoveProjectDeps {
  projects: ProjectManager;
  agents: AgentManager;
  ask?: Ask;
  inUseElsewhere?: (folder: string) => Promise<boolean>;
}

/**
 * Removes an associated project (or worktree project) from Agent Composer, closing its open agent tabs.
 * For Agent Composer-created worktrees not used elsewhere, optionally offers removing the worktree folder.
 */
export async function removeProjectFlow(deps: RemoveProjectDeps, arg?: unknown): Promise<boolean> {
  const ask = deps.ask ?? modalAsk;
  const ctx = asContextArg(arg);
  const projectId = await resolveProjectId(deps.projects, arg, 'Project to remove');
  if (!projectId) return false;
  const project = deps.projects.get(projectId);
  if (!project) return false;

  // Removing from Git View removes the main repo and any linked worktree entries for that repo from the panel.
  const removingWholeRepo = ctx?.webviewSection === 'git-project';
  if (removingWholeRepo) {
    const matching = deps.projects.list().filter((p) => samePath(p.mainRoot, project.mainRoot));
    const ids = matching.map((p) => p.id);
    const openCount = deps.agents.list().filter((a) => ids.includes(a.projectId) && deps.agents.isOpen(a.id)).length;
    const answer = await ask(
      `Remove ${project.name} from Agent Composer?`,
      (openCount ? `This closes ${openCount} open agent tab${openCount === 1 ? '' : 's'} for this project. ` : '') +
        'Repository files, branches, and worktrees on disk are kept.',
      'Remove Project',
    );
    if (answer !== 'Remove Project') return false;
    await deps.agents.removeForProjects(ids);
    await deps.projects.removeByMainRoot(project.mainRoot);
    return true;
  }

  const openCount = deps.agents.listForProject(project.id).filter((a) => deps.agents.isOpen(a.id)).length;
  const canOfferDelete =
    project.isWorktree &&
    !!project.createdWorktree &&
    fs.existsSync(project.root) &&
    !(await (deps.inUseElsewhere?.(project.root) ?? Promise.resolve(false)).catch(() => true));

  const displayName = project.isWorktree ? `${project.name} (${project.branch ?? path.basename(project.root)})` : project.name;
  const choice = canOfferDelete
    ? await ask(
        `Remove worktree project ${displayName}?`,
        (openCount ? `This closes ${openCount} open agent tab${openCount === 1 ? '' : 's'}. ` : '') +
          `Its worktree is at ${project.root}. Deleting the folder removes all files inside it; the Git branch is always kept.`,
        REMOVE_ONLY,
        REMOVE_AND_DELETE_WORKTREE,
      )
    : await ask(
        `Remove ${displayName} from Agent Composer?`,
        (openCount ? `This closes ${openCount} open agent tab${openCount === 1 ? '' : 's'}. ` : '') +
          'Repository files, worktrees, and Git branches are kept.',
        'Remove Project',
      );
  if (!choice) return false;

  let deleteFolder = choice === REMOVE_AND_DELETE_WORKTREE;
  let force = false;
  if (deleteFolder && (await isDirty(project.root))) {
    const dirtyChoice = await ask(
      'The worktree has uncommitted changes.',
      `Deleting ${project.root} permanently removes those uncommitted changes. Committed changes on the branch are kept.`,
      KEEP_FOLDER,
      DELETE_CHANGES,
    );
    if (!dirtyChoice) return false;
    force = dirtyChoice === DELETE_CHANGES;
    deleteFolder = force;
  }

  await deps.agents.removeForProjects([project.id]);
  await deps.projects.remove(project.id);

  if (deleteFolder) {
    try {
      await removeWorktreeRobust(project.mainRoot, project.root, force);
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Removed ${displayName}, but couldn't delete its worktree folder: ${(err as Error).message}`,
      );
    }
    await deps.projects.refreshGit();
  }
  return true;
}
