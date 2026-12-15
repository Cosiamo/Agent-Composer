import * as vscode from 'vscode';
import type { AgentRecord } from '../../types';
import { STATUS_LABELS } from '../../core/status';
import type { AgentManager } from '../agents';
import { HARNESS_NAMES } from '../harnesses';
import type { ProjectManager } from '../projects';

export type Ask = (message: string, detail: string, ...choices: string[]) => Promise<string | undefined>;

export const modalAsk: Ask = async (message, detail, ...choices) =>
  vscode.window.showWarningMessage(message, { modal: true, detail }, ...choices);

export interface WebviewContextArg {
  webviewSection?: string;
  agentId?: string;
  projectId?: string;
  mainRoot?: string;
  root?: string;
  branch?: string;
  remote?: boolean;
  remoteRef?: string;
  remoteName?: string;
  worktreePath?: string;
  hash?: string;
  shortHash?: string;
  subject?: string;
}

export function asContextArg(arg: unknown): WebviewContextArg | undefined {
  return arg && typeof arg === 'object' ? (arg as WebviewContextArg) : undefined;
}

export async function resolveAgentId(
  agents: AgentManager,
  arg: unknown,
  placeHolder: string,
  filter?: (open: boolean) => boolean,
): Promise<string | undefined> {
  if (typeof arg === 'string') return arg;
  const ctx = asContextArg(arg);
  if (ctx?.agentId) return ctx.agentId;
  const managed = agents.list().filter((a) => (filter ? filter(agents.isOpen(a.id)) : true));
  const includeClosed = !filter || filter(false);
  const discovered = includeClosed
    ? agents
        .listAllDiscovered()
        .map((d) => agents.getInspectable(d.agentId))
        .filter((r): r is AgentRecord => !!r)
    : [];
  const list = [...managed, ...discovered];
  if (list.length === 0) {
    void vscode.window.showInformationMessage('There are no matching agents.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    list.map((a) => {
      const open = agents.isOpen(a.id);
      const summary = agents.summaryFor(a);
      return {
        label: summary ?? HARNESS_NAMES[a.harness],
        description: `${HARNESS_NAMES[a.harness]} · ${a.projectName}${a.branch ? ` (${a.branch})` : ''}`,
        detail: open ? STATUS_LABELS[a.status] : STATUS_LABELS.stopped,
        id: a.id,
      };
    }),
    { placeHolder },
  );
  return picked?.id;
}

export async function resolveProjectId(
  projects: ProjectManager,
  arg: unknown,
  placeHolder: string,
): Promise<string | undefined> {
  if (typeof arg === 'string') return arg;
  const ctx = asContextArg(arg);
  if (ctx?.projectId) return ctx.projectId;
  if (ctx?.root) {
    const found = projects.findByRoot(ctx.root);
    if (found) return found.id;
  }
  if (ctx?.mainRoot) {
    const found = projects.findMainByMainRoot(ctx.mainRoot);
    if (found) return found.id;
  }
  const list = projects.list();
  if (list.length === 0) {
    void vscode.window.showInformationMessage('No projects are associated with Agent Composer yet.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    list.map((p) => ({
      label: p.isWorktree ? `${p.name} (${p.branch ?? 'worktree'})` : p.name,
      description: p.isWorktree ? 'worktree' : p.branch,
      detail: p.root,
      id: p.id,
    })),
    { placeHolder },
  );
  return picked?.id;
}

export interface GitRepoTarget {
  mainRoot: string;
  checkoutRoot: string;
}

/** Resolves a Git repository's `mainRoot` and active `checkoutRoot` from a command arg, webview context, or QuickPick. */
export async function resolveGitRepoTarget(projects: ProjectManager, arg: unknown): Promise<GitRepoTarget | undefined> {
  if (typeof arg === 'string') {
    const byId = projects.get(arg);
    const repo = byId ? projects.getGitRepo(byId.mainRoot) : projects.getGitRepo(arg);
    if (!repo) return undefined;
    if (!repo.isGitRepo) {
      void vscode.window.showInformationMessage(`${repo.name} is not a Git repository.`);
      return undefined;
    }
    return { mainRoot: repo.mainRoot, checkoutRoot: byId?.root ?? repo.mainRoot };
  }

  const ctx = asContextArg(arg);
  if (ctx && (ctx.projectId || ctx.mainRoot || ctx.root)) {
    const target =
      (ctx.projectId ? projects.get(ctx.projectId) : undefined) ??
      (ctx.root ? projects.findByRoot(ctx.root) : undefined);
    const repo = target
      ? projects.getGitRepo(target.mainRoot)
      : ctx.mainRoot
        ? projects.getGitRepo(ctx.mainRoot)
        : undefined;
    if (!repo) return undefined;
    if (!repo.isGitRepo) {
      void vscode.window.showInformationMessage(`${repo.name} is not a Git repository.`);
      return undefined;
    }
    const checkoutRoot = ctx.root ?? target?.root ?? repo.mainRoot;
    return { mainRoot: repo.mainRoot, checkoutRoot };
  }

  const repos = projects.listGitRepos().filter((r) => r.isGitRepo);
  if (repos.length === 0) {
    void vscode.window.showInformationMessage('No Git repositories are associated with Agent Composer yet.');
    return undefined;
  }
  if (repos.length === 1) return { mainRoot: repos[0].mainRoot, checkoutRoot: repos[0].mainRoot };

  const picked = await vscode.window.showQuickPick(
    repos.map((r) => ({
      label: `$(repo) ${r.name}`,
      description: r.currentBranch ?? (r.detachedHead ? 'Detached HEAD' : undefined),
      detail: r.mainRoot,
      mainRoot: r.mainRoot,
    })),
    {
      title: 'Git Branch View',
      placeHolder: 'Choose a project to open in Git Branch View',
      matchOnDetail: true,
    },
  );
  return picked ? { mainRoot: picked.mainRoot, checkoutRoot: picked.mainRoot } : undefined;
}

/** Resolves a Git repository's `mainRoot` from a command arg, webview context, or QuickPick. */
export async function resolveGitRepoRoot(projects: ProjectManager, arg: unknown): Promise<string | undefined> {
  return (await resolveGitRepoTarget(projects, arg))?.mainRoot;
}
