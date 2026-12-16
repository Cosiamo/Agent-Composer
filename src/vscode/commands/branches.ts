import * as fs from 'fs';
import * as vscode from 'vscode';
import {
  addWorktree,
  checkoutBranchFolder,
  currentBranch,
  defaultWorktreePath,
  detachWorktree,
  fetchRemotes,
  listWorktrees,
  pullRemoteBranch,
  switchBranch,
  type FetchRemotesResult,
  type PullRemoteBranchResult,
} from '../../core/git';
import { samePath } from '../../core/paths';
import type { AgentManager } from '../agents';
import type { ContextService } from '../contextService';
import type { ProjectManager } from '../projects';
import { asContextArg, modalAsk, resolveProjectId, type Ask } from './context';

type OpenWindow = (uri: vscode.Uri, options: { forceNewWindow: true }) => Thenable<unknown>;
const defaultOpenWindow: OpenWindow = (uri, options) => vscode.commands.executeCommand('vscode.openFolder', uri, options);

/** Checks out a local or remote branch in the repository's main checkout safely. */
export async function checkoutBranchCommand(
  deps: { projects: ProjectManager; agents: AgentManager },
  arg?: unknown,
): Promise<void> {
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot || !ctx.branch) {
    throw new Error("Right-click a branch in a project's Git Branch View to check it out.");
  }
  try {
    await switchBranch(ctx.mainRoot, {
      branch: ctx.branch,
      remoteRef: ctx.remote ? ctx.remoteRef : undefined,
    });
  } finally {
    await deps.projects.refreshGit();
    await deps.agents.refreshBranches();
  }
}

/** Fetches updates from all configured remotes (or a single remote) for the selected Git repository. */
export async function fetchRemotesCommand(
  deps: { projects: ProjectManager; agents: AgentManager; notify?: (message: string) => Thenable<unknown> },
  arg?: unknown,
): Promise<FetchRemotesResult> {
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot) {
    throw new Error("Right-click Remote in a project's Git Branch View to fetch.");
  }
  const remoteName = ctx.remoteName;
  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: remoteName ? `Fetching ${remoteName}…` : 'Fetching remotes…',
      },
      () => fetchRemotes(ctx.mainRoot!, remoteName),
    );
    if (result.remotes.length === 0) {
      void notify('No remotes are configured for this repository.');
    } else if (result.remotes.length === 1) {
      void notify(`Fetched ${result.remotes[0]}.`);
    } else {
      void notify(`Fetched ${result.remotes.join(', ')}.`);
    }
    return result;
  } finally {
    await deps.projects.refreshGit();
    await deps.agents.refreshBranches();
  }
}

/** Fetches from the remote and pulls the selected remote branch into its local tracking branch. */
export async function pullRemoteBranchCommand(
  deps: { projects: ProjectManager; agents: AgentManager; notify?: (message: string) => Thenable<unknown> },
  arg?: unknown,
): Promise<PullRemoteBranchResult> {
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot || !ctx.branch || !ctx.remoteRef) {
    throw new Error("Right-click a remote branch or an out-of-sync local branch in a project's Git Branch View to pull it.");
  }
  const remoteRef = ctx.remoteRef;
  const branch = ctx.branch;
  const notify = deps.notify ?? ((msg: string) => vscode.window.showInformationMessage(msg));
  try {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Fetching and pulling ${remoteRef}…`,
      },
      () =>
        pullRemoteBranch(ctx.mainRoot!, {
          branch,
          remoteRef,
          remoteName: ctx.remoteName,
        }),
    );
    if (result.status === 'created') {
      void notify(`Pulled ${remoteRef} into new local branch ${branch}.`);
    } else if (result.status === 'pulled') {
      void notify(`Pulled ${remoteRef} into ${branch}.`);
    } else if (result.status === 'ahead') {
      void notify(`Local branch ${branch} is ahead of ${remoteRef}.`);
    } else {
      void notify(`${branch} is already up to date with ${remoteRef}.`);
    }
    return result;
  } finally {
    await deps.projects.refreshGit();
    await deps.agents.refreshBranches();
  }
}

/** Opens a branch as a linked Git worktree and associates it as a separate project in Agent View. */
export async function openBranchWorktreeCommand(
  deps: { projects: ProjectManager },
  arg?: unknown,
): Promise<string> {
  const ctx = asContextArg(arg);
  if (!ctx?.mainRoot || !ctx.branch) {
    throw new Error("Right-click a branch in a project's Git Branch View to open it as a worktree.");
  }
  const override = vscode.workspace.getConfiguration('agentComposer').get<string>('worktreesFolder')?.trim() || undefined;
  const result = await addWorktree(ctx.mainRoot, {
    branch: ctx.branch,
    remoteRef: ctx.remote ? ctx.remoteRef : undefined,
    path: defaultWorktreePath(ctx.mainRoot, ctx.branch, override),
  });
  await deps.projects.addFolder(result.path, { createdWorktree: result.created });
  return result.path;
}

/** Detaches a worktree's branch so it can be checked out elsewhere, keeping uncommitted changes in the worktree folder. */
export async function detachWorktreeCommand(
  deps: {
    projects: ProjectManager;
    agents: AgentManager;
    ask?: Ask;
    inUseElsewhere?: (folder: string) => Promise<boolean>;
  },
  arg?: unknown,
): Promise<boolean> {
  const ask = deps.ask ?? modalAsk;
  const ctx = asContextArg(arg);
  let mainRoot = ctx?.mainRoot;
  let branch = ctx?.branch;
  if (!mainRoot && ctx?.projectId) {
    const p = deps.projects.get(ctx.projectId);
    if (p?.isWorktree) {
      mainRoot = p.mainRoot;
      branch = p.branch;
    }
  }
  if (!mainRoot || !branch) {
    throw new Error('Right-click a worktree or worktree branch to detach it.');
  }
  const worktree = (await listWorktrees(mainRoot)).find((w) => w.branch === branch);
  if (!worktree || samePath(worktree.path, mainRoot)) {
    throw new Error('This branch is not checked out in a linked worktree.');
  }
  const folder = worktree.path;
  const check = async () => {
    if ((await currentBranch(folder)) !== branch) {
      throw new Error('The worktree branch changed. Refresh and try again.');
    }
    if (await (deps.inUseElsewhere?.(folder) ?? Promise.resolve(false))) {
      throw new Error('This worktree is open in another VS Code window. Close it there first.');
    }
  };
  await check();
  const openAgents = () => deps.agents.list().filter((a) => samePath(a.cwd, folder) && deps.agents.isOpen(a.id));
  const count = openAgents().length;
  const answer = await ask(
    `Detach worktree for ${branch}?`,
    (count ? `This stops ${count} open agent tab${count === 1 ? '' : 's'} in this worktree. ` : '') +
      `The folder ${folder} and any uncommitted changes stay intact; the branch becomes free to check out elsewhere.`,
    'Detach Worktree',
  );
  if (answer !== 'Detach Worktree') return false;
  await check();
  await Promise.all(openAgents().map((a) => deps.agents.stop(a.id)));
  await check();
  await detachWorktree(mainRoot, folder, branch);
  await deps.projects.refreshGit();
  await deps.agents.refreshBranches(
    deps.agents
      .list()
      .filter((a) => samePath(a.cwd, folder) && deps.agents.isOpen(a.id))
      .map((a) => a.id),
  );
  void vscode.window.showInformationMessage(`Detached worktree for ${branch}.`);
  return true;
}

/** Opens a folder in VS Code, bringing an existing window for that folder forward if one is already open. */
export async function openFolderWindow(
  folder: string,
  context: Pick<ContextService, 'windows'>,
  open: OpenWindow = defaultOpenWindow,
): Promise<void> {
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    throw new Error(`The folder does not exist: ${folder}.`);
  }
  const { windows } = await context.windows();
  const existing = windows.find((w) => w.folders.some((f) => samePath(f.path, folder)));
  const uri = existing?.workspaceFile ? vscode.Uri.parse(existing.workspaceFile) : vscode.Uri.file(folder);
  await open(uri, { forceNewWindow: true });
}

/** Opens a project or branch checkout in a VS Code window. */
export async function openProjectWindowCommand(
  deps: { projects: ProjectManager; agents: AgentManager; context: Pick<ContextService, 'windows'> },
  arg?: unknown,
  open: OpenWindow = defaultOpenWindow,
): Promise<string | undefined> {
  const ctx = asContextArg(arg);
  let folder: string | undefined;

  if (ctx?.webviewSection === 'branch-local' || ctx?.webviewSection === 'branch-worktree') {
    if (!ctx.mainRoot || !ctx.branch) throw new Error('Branch information is missing.');
    folder = await checkoutBranchFolder(ctx.mainRoot, ctx.branch, ctx.remote ? ctx.remoteRef : undefined);
    await deps.projects.refreshGit();
    await deps.agents.refreshBranches();
  } else if (ctx?.root) {
    folder = ctx.root;
  } else {
    const projectId = await resolveProjectId(deps.projects, arg, 'Project to open in VS Code');
    if (!projectId) return undefined;
    folder = deps.projects.get(projectId)?.root;
  }

  if (!folder) return undefined;
  await openFolderWindow(folder, deps.context, open);
  return folder;
}
