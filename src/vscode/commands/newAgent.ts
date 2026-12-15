import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentRecord, HarnessId, ProjectRecord } from '../../types';
import {
  addWorktree,
  defaultBranch,
  defaultWorktreePath,
  listBranches,
  listWorktrees,
  repoInfo,
  runGit,
  switchBranch,
} from '../../core/git';
import { samePath } from '../../core/paths';
import type { AgentManager } from '../agents';
import type { ContextService } from '../contextService';
import { HARNESS_DESCRIPTIONS, HARNESS_EXTENSIONS, HARNESS_NAMES, installedHarnesses } from '../harnesses';
import type { ProjectManager } from '../projects';
import { asContextArg } from './context';
import { addProjectFlow, rememberRecentFolder } from './projects';

export type BranchChoice =
  | { kind: 'current' }
  | { kind: 'existing'; branch: string; remoteRef?: string; checkedOutAt?: string }
  | { kind: 'new'; branch: string; base: string };

/** Checkout is the default; worktree creates a separate project in Agent View. */
export type OpenMode = 'checkout' | 'worktree';

export interface StartAgentOptions {
  project: ProjectRecord;
  branchChoice: BranchChoice;
  openMode: OpenMode;
  harness: HarnessId;
}

/**
 * Resolves the target project/branch (checking out by default, or opening a worktree as a separate project
 * in Agent View), refreshes Git state, and starts the chosen LLM harness tab.
 */
export async function startAgent(
  deps: { projects: ProjectManager; agents: AgentManager },
  opts: StartAgentOptions,
): Promise<AgentRecord> {
  const { project, branchChoice, openMode, harness } = opts;

  if (!project.isGitRepo) {
    return deps.agents.create({
      harness,
      projectId: project.id,
      projectRoot: project.mainRoot,
      projectName: project.name,
      cwd: project.root,
      worktree: false,
    });
  }

  let targetProject = project;
  let branch = project.branch;

  if (branchChoice.kind !== 'current') {
    if (openMode === 'worktree') {
      const override = vscode.workspace.getConfiguration('agentComposer').get<string>('worktreesFolder')?.trim() || undefined;
      const result = await addWorktree(project.mainRoot, {
        branch: branchChoice.branch,
        newBranch: branchChoice.kind === 'new',
        base: branchChoice.kind === 'new' ? branchChoice.base : undefined,
        remoteRef: branchChoice.kind === 'existing' ? branchChoice.remoteRef : undefined,
        path: defaultWorktreePath(project.mainRoot, branchChoice.branch, override),
      });
      // Worktrees are represented as a separate project in Agent View (deduplicated in Git View).
      targetProject = await deps.projects.addFolder(result.path, { createdWorktree: result.created });
      branch = branchChoice.branch;
    } else {
      // Default: check out the chosen branch in this project folder.
      await switchBranch(project.root, {
        branch: branchChoice.branch,
        newBranch: branchChoice.kind === 'new',
        base: branchChoice.kind === 'new' ? branchChoice.base : undefined,
        remoteRef: branchChoice.kind === 'existing' ? branchChoice.remoteRef : undefined,
      });
      branch = branchChoice.branch;
      await deps.projects.refreshGit();
      await deps.agents.refreshBranches(
        deps.agents
          .listForProject(project.id)
          .filter((a) => deps.agents.isOpen(a.id))
          .map((a) => a.id),
      );
    }
  } else {
    const info = await repoInfo(project.root);
    branch = info?.branch;
  }

  const record = await deps.agents.create({
    harness,
    projectId: targetProject.id,
    projectRoot: targetProject.mainRoot,
    projectName: targetProject.name,
    cwd: targetProject.root,
    branch,
    worktree: targetProject.isWorktree,
    createdWorktree: targetProject.createdWorktree,
  });
  await deps.projects.refreshGit();
  return record;
}

export interface NewAgentUi {
  pickProject(projects: ProjectManager, context: ContextService, memento: vscode.Memento): Promise<ProjectRecord | undefined>;
  pickBranch(project: ProjectRecord): Promise<BranchChoice | undefined>;
  pickOpenMode(project: ProjectRecord, choice: BranchChoice): Promise<OpenMode | undefined>;
  pickHarness(title: string): Promise<HarnessId | undefined>;
}

async function pickProject(
  projects: ProjectManager,
  context: ContextService,
  memento: vscode.Memento,
): Promise<ProjectRecord | undefined> {
  const list = projects.list();
  if (list.length === 0) {
    return addProjectFlow({ projects, context, memento });
  }
  interface ProjectItem extends vscode.QuickPickItem {
    project?: ProjectRecord;
    addNew?: boolean;
  }
  const items: ProjectItem[] = list.map((p) => ({
    label: p.isWorktree ? `$(repo-forked) ${p.name} (${p.branch ?? path.basename(p.root)})` : `$(repo) ${p.name}`,
    description: p.isWorktree ? 'worktree' : p.branch,
    detail: p.root,
    project: p,
  }));
  items.push({ label: '$(folder-opened) Add another project…', addNew: true });

  const picked = await vscode.window.showQuickPick(items, {
    title: 'New Agent: Project',
    placeHolder: 'Which associated project should the agent work on?',
    matchOnDetail: true,
  });
  if (!picked) return undefined;
  if (picked.addNew) return addProjectFlow({ projects, context, memento });
  return picked.project;
}

async function pickBranch(project: ProjectRecord): Promise<BranchChoice | undefined> {
  if (!project.isGitRepo) return { kind: 'current' };
  const info = await repoInfo(project.root);
  const current = info?.branch;
  const branches = await listBranches(project.mainRoot);

  interface BranchItem extends vscode.QuickPickItem {
    choice: BranchChoice | 'new';
  }
  const items: BranchItem[] = [];
  if (current) {
    items.push({
      label: `$(git-branch) ${current}`,
      description: 'current branch',
      choice: { kind: 'current' },
    });
  } else {
    items.push({
      label: '$(git-commit) Detached HEAD (current checkout)',
      choice: { kind: 'current' },
    });
  }
  for (const b of branches) {
    if (!b.remote && b.name === current) continue;
    const desc = b.remote
      ? `remote (${b.remoteRef})`
      : b.checkedOutAt && !samePath(b.checkedOutAt, project.root)
        ? `worktree at ${path.basename(b.checkedOutAt)}`
        : 'local';
    items.push({
      label: `$(git-branch) ${b.name}`,
      description: desc,
      choice: { kind: 'existing', branch: b.name, remoteRef: b.remoteRef, checkedOutAt: b.checkedOutAt },
    });
  }
  items.push({ label: '$(add) Create new branch…', choice: 'new' });

  const picked = await vscode.window.showQuickPick(items, {
    title: `New Agent (${project.name}): Branch`,
    placeHolder: 'Select a branch to work on',
    matchOnDescription: true,
  });
  if (!picked) return undefined;
  if (picked.choice !== 'new') return picked.choice;

  const localNames = new Set(branches.filter((b) => !b.remote).map((b) => b.name));
  const name = await vscode.window.showInputBox({
    title: `New Branch (${project.name})`,
    placeHolder: 'feature/my-change',
    validateInput: async (value) => {
      const v = value.trim();
      if (!v) return 'Enter a branch name.';
      if (localNames.has(v)) return 'That branch already exists. Pick it from the list instead.';
      try {
        await runGit(project.mainRoot, ['check-ref-format', '--branch', v]);
        return undefined;
      } catch {
        return "That isn't a valid Git branch name.";
      }
    },
  });
  if (!name) return undefined;
  const def = await defaultBranch(project.mainRoot);
  const bases = [def, ...branches.filter((b) => !b.remote && b.name !== def).map((b) => b.name)];
  const base = await vscode.window.showQuickPick(
    bases.map((b) => ({ label: b, description: b === def ? 'default branch' : undefined })),
    { title: `Start ${name.trim()} from` },
  );
  return base ? { kind: 'new', branch: name.trim(), base: base.label } : undefined;
}

async function pickOpenMode(project: ProjectRecord, choice: BranchChoice): Promise<OpenMode | undefined> {
  if (!project.isGitRepo || choice.kind === 'current') return 'checkout';
  if (choice.kind === 'existing' && choice.checkedOutAt) {
    if (samePath(choice.checkedOutAt, project.root)) return 'checkout';
    // Already checked out in another worktree: open in that worktree directly.
    return 'worktree';
  }
  // If invoked from a linked worktree project, switching inside that worktree or creating another worktree:
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: `$(git-branch) Checkout ${choice.branch}`,
        description: 'default — switches this project folder to the branch',
        mode: 'checkout' as const,
      },
      {
        label: `$(repo-forked) Open ${choice.branch} as worktree`,
        description: 'separate folder and separate project in Agent View',
        mode: 'worktree' as const,
      },
    ],
    {
      title: `Open ${choice.branch}`,
      placeHolder: 'Check out in place (default) or open as a separate git worktree?',
    },
  );
  return picked?.mode;
}

async function pickHarness(title: string): Promise<HarnessId | undefined> {
  const installed = installedHarnesses();
  if (installed.length === 0) {
    const open = 'Find Extensions';
    const answer = await vscode.window.showErrorMessage(
      `Agent Composer runs Claude Code, Codex or Antigravity. Install "${HARNESS_EXTENSIONS.claude}", "${HARNESS_EXTENSIONS.codex}", or the Antigravity CLI (agy) first.`,
      open,
    );
    if (answer === open) await vscode.commands.executeCommand('workbench.extensions.search', 'Claude Code Codex Antigravity');
    return undefined;
  }
  if (installed.length === 1) return installed[0];
  const picked = await vscode.window.showQuickPick(
    installed.map((h) => ({ label: HARNESS_NAMES[h], description: HARNESS_DESCRIPTIONS[h], harness: h })),
    { title, placeHolder: 'Choose an LLM agent' },
  );
  return picked?.harness;
}

const defaultUi: NewAgentUi = { pickProject, pickBranch, pickOpenMode, pickHarness };

export interface NewAgentDeps {
  projects: ProjectManager;
  agents: AgentManager;
  context: ContextService;
  memento: vscode.Memento;
  ui?: NewAgentUi;
}

/** Opens an LLM agent on an associated project and branch (checkout default, optional worktree). */
export async function newAgentCommand(deps: NewAgentDeps, arg?: unknown): Promise<AgentRecord | undefined> {
  const ui = deps.ui ?? defaultUi;
  const ctx = asContextArg(arg);
  let project: ProjectRecord | undefined;
  if (typeof arg === 'string') {
    project = deps.projects.get(arg);
  } else if (ctx?.projectId) {
    project = deps.projects.get(ctx.projectId);
  } else if (ctx?.mainRoot) {
    project = deps.projects.findMainByMainRoot(ctx.mainRoot);
  }
  if (!project) {
    project = await ui.pickProject(deps.projects, deps.context, deps.memento);
  }
  if (!project) return undefined;
  if (!fs.existsSync(project.root)) throw new Error(`The project folder no longer exists: ${project.root}`);

  const branchChoice = await ui.pickBranch(project);
  if (!branchChoice) return undefined;

  const openMode = await ui.pickOpenMode(project, branchChoice);
  if (!openMode) return undefined;

  const harness = await ui.pickHarness(`New Agent (${project.name}): LLM Agent`);
  if (!harness) return undefined;

  const record = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title:
        openMode === 'worktree' && branchChoice.kind !== 'current'
          ? `Opening worktree and starting ${HARNESS_NAMES[harness]}…`
          : `Starting ${HARNESS_NAMES[harness]}…`,
    },
    () => startAgent(deps, { project: project!, branchChoice, openMode, harness }),
  );
  await rememberRecentFolder(deps.memento, record.projectRoot);
  return record;
}

/** Invoked from a branch row in Git Branch View: skips project & branch selection and opens an agent on that branch. */
export async function openAgentOnBranchCommand(deps: NewAgentDeps, arg?: unknown): Promise<AgentRecord | undefined> {
  const ui = deps.ui ?? defaultUi;
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot || !ctx.branch) {
    throw new Error("Right-click a branch in a project's Git Branch View to open an agent on it.");
  }
  const project = (await deps.projects.addFolder(ctx.mainRoot));
  const worktrees = await listWorktrees(project.mainRoot);
  const existing = worktrees.find((w) => w.branch === ctx.branch);

  const branchChoice: BranchChoice = existing && samePath(existing.path, project.root)
    ? { kind: 'current' }
    : {
        kind: 'existing',
        branch: ctx.branch,
        remoteRef: ctx.remote ? ctx.remoteRef : undefined,
        checkedOutAt: existing?.path,
      };

  const openMode = await ui.pickOpenMode(project, branchChoice);
  if (!openMode) return undefined;

  const harness = await ui.pickHarness(`Open Agent on ${ctx.branch}: LLM Agent`);
  if (!harness) return undefined;

  const record = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title:
        openMode === 'worktree'
          ? `Opening worktree for ${ctx.branch} and starting ${HARNESS_NAMES[harness]}…`
          : `Checking out ${ctx.branch} and starting ${HARNESS_NAMES[harness]}…`,
    },
    () => startAgent(deps, { project, branchChoice, openMode, harness }),
  );
  await rememberRecentFolder(deps.memento, record.projectRoot);
  return record;
}
