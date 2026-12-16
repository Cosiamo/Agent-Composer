import { randomBytes, randomUUID } from 'crypto';
import * as vscode from 'vscode';
import { Registry } from './core/registry';
import { PeerServer } from './server/peerServer';
import { mcpHandler } from './server/mcp';
import { AgentManager } from './vscode/agents';
import { ContextService } from './vscode/contextService';
import { GIT_SCHEME, GitContentProvider } from './vscode/gitContentProvider';
import { ProjectManager } from './vscode/projects';
import { SidebarViewProvider, VIEW_ID } from './vscode/sidebarView';
import { UsagePanelManager } from './vscode/usagePanel';
import { WindowState } from './vscode/windowState';
import {
  closeAgentCommand,
  copyAgentOutputCommand,
  removeAgentCommand,
  resumeAgentCommand,
  viewAgentUsageCommand,
} from './vscode/commands/agentActions';
import {
  checkoutBranchCommand,
  detachWorktreeCommand,
  fetchRemotesCommand,
  openBranchWorktreeCommand,
  openFolderWindow,
  openProjectWindowCommand,
  pullRemoteBranchCommand,
} from './vscode/commands/branches';
import {
  copyCommitHashCommand,
  copyCommitMessageCommand,
  createBranchFromCommitCommand,
  openCommitChangesCommand,
} from './vscode/commands/commits';
import { resolveAgentId, resolveGitRepoTarget } from './vscode/commands/context';
import { openUncommittedChanges } from './vscode/commands/diff';
import { newAgentCommand, openAgentOnBranchCommand } from './vscode/commands/newAgent';
import { addProjectFlow, removeProjectFlow } from './vscode/commands/projects';
import { sendSelectionCommand } from './vscode/commands/sendSelection';

export interface AgentComposerApi {
  windowId: string;
  token: string;
  server: PeerServer;
  registry: Registry;
  projects: ProjectManager;
  agents: AgentManager;
  context: ContextService;
  state: WindowState;
  sidebar: SidebarViewProvider;
  usagePanel: UsagePanelManager;
}

function guarded<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R | undefined> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (err) {
      void vscode.window.showErrorMessage(`Agent Composer: ${(err as Error).message}`);
      return undefined;
    }
  };
}

export async function activate(ctx: vscode.ExtensionContext): Promise<AgentComposerApi> {
  const windowId = randomUUID();
  const token = randomBytes(24).toString('hex');
  const startedAt = Date.now();

  const registry = new Registry();
  const server = new PeerServer(token);
  const state = new WindowState(windowId);
  const context = new ContextService(windowId, state, registry);
  const projects = new ProjectManager(ctx.workspaceState);
  const agents = new AgentManager(
    ctx,
    {
      get port() {
        return server.port;
      },
      token,
    },
    { getProjects: () => projects.list() },
  );

  const sidebar = new SidebarViewProvider(ctx.extensionUri, projects, agents, ctx.globalState);
  const usagePanel = new UsagePanelManager(agents);

  await vscode.commands.executeCommand('setContext', 'agentComposer.viewMode', 'agent');
  await vscode.commands.executeCommand('setContext', 'agentComposer.workingPanelPosition', sidebar.panelPrefs.position);

  ctx.subscriptions.push(
    state,
    projects,
    projects.onDidChange(() => {
      void agents.refreshDiscovered(projects.list());
    }),
    agents,
    sidebar,
    usagePanel,
    vscode.window.registerWebviewViewProvider(VIEW_ID, sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, new GitContentProvider()),
  );

  // --- HTTP API for other windows, harness status hooks, and MCP ---
  server.route('GET', '/window', async () => ({ status: 200, json: await state.snapshot() }));
  server.route('GET', '/diagnostics', async (req) => ({
    status: 200,
    json: state.diagnostics(req.query.get('path') ?? undefined),
  }));
  server.route('GET', '/agents', async () => ({ status: 200, json: agents.infos(windowId, state.name()) }));
  server.route('POST', '/agents/:id/insert', async (req) => {
    const result = agents.insert(req.params.id, req.body?.text);
    if (result === 'ok') return { status: 200, json: { ok: true } };
    if (result === 'invalid') {
      return { status: 400, json: { error: 'Only a single line of plain text can be sent to an agent tab.' } };
    }
    if (result === 'busy') {
      return {
        status: 409,
        json: { error: 'The agent tab is waiting for you to answer a prompt in it. Answer it first, then send again.' },
      };
    }
    return { status: 409, json: { error: "The agent tab isn't running. Resume it from Agent View first." } };
  });
  server.route(
    'POST',
    '/hooks/:id',
    async (req) => {
      const result = await agents.applyHook(req.params.id, req.body, req.query.get('key') ?? undefined);
      if (result === 'ok') void projects.refreshGit();
      return result === 'unauthorized' ? { status: 401, json: { error: 'unauthorized' } } : { status: 200, json: {} };
    },
    { public: true },
  );
  const mcp = mcpHandler(context);
  for (const method of ['POST', 'GET', 'DELETE']) server.route(method, '/mcp', mcp);

  await server.listen();

  const publish = () =>
    registry.write({
      windowId,
      pid: process.pid,
      port: server.port,
      token,
      name: state.name(),
      folders: state.folders(),
      startedAt,
    });
  publish();
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(publish),
    new vscode.Disposable(() => {
      registry.remove(windowId);
      void server.close();
    }),
  );

  // --- Commands ---
  const register = (id: string, fn: (...args: any[]) => Promise<unknown>) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, guarded(fn)));

  register('agentComposer.showAgentView', async () => {
    await sidebar.showAgentView();
  });
  register('agentComposer.showGitView', async (arg?: unknown) => {
    const target = await resolveGitRepoTarget(projects, arg);
    if (target) await sidebar.showGitTree(target.mainRoot, 'branches', target.checkoutRoot);
  });

  register('agentComposer.addProject', () =>
    addProjectFlow({ projects, context, memento: ctx.globalState }),
  );
  register('agentComposer.removeProject', (arg?: unknown) =>
    removeProjectFlow(
      { projects, agents, inUseElsewhere: (folder) => context.folderInUseElsewhere(folder) },
      arg,
    ),
  );
  register('agentComposer.newAgent', (arg?: unknown) =>
    newAgentCommand({ projects, agents, context, memento: ctx.globalState }, arg),
  );
  register('agentComposer.openAgentOnBranch', (arg?: unknown) =>
    openAgentOnBranchCommand({ projects, agents, context, memento: ctx.globalState }, arg),
  );
  register('agentComposer.openUncommittedChanges', (arg?: unknown) =>
    openUncommittedChanges(projects, arg),
  );
  register('agentComposer.focusAgent', (arg?: unknown) => resumeAgentCommand(agents, arg));
  register('agentComposer.resumeAgent', (arg?: unknown) => resumeAgentCommand(agents, arg));
  register('agentComposer.closeAgent', (arg?: unknown) => closeAgentCommand(agents, arg));
  register('agentComposer.removeAgent', (arg?: unknown) => removeAgentCommand(agents, arg));
  register('agentComposer.copyAgentOutput', (arg?: unknown) => copyAgentOutputCommand(agents, arg));
  register('agentComposer.viewAgentUsage', (arg?: unknown) =>
    viewAgentUsageCommand(agents, (a, u, s) => usagePanel.show(a, u, s), arg),
  );
  register('agentComposer.openAgentFolder', async (arg?: unknown) => {
    const id = await resolveAgentId(agents, arg, 'Agent whose folder to open');
    const agent = id ? agents.getInspectable(id) : undefined;
    if (agent) await openFolderWindow(agent.cwd, context);
  });
  register('agentComposer.checkoutBranch', (arg?: unknown) =>
    checkoutBranchCommand({ projects, agents }, arg),
  );
  register('agentComposer.fetchRemotes', (arg?: unknown) =>
    fetchRemotesCommand({ projects, agents }, arg),
  );
  register('agentComposer.pullRemoteBranch', (arg?: unknown) =>
    pullRemoteBranchCommand({ projects, agents }, arg),
  );
  register('agentComposer.openBranchWorktree', (arg?: unknown) =>
    openBranchWorktreeCommand({ projects }, arg),
  );
  register('agentComposer.detachWorktree', (arg?: unknown) =>
    detachWorktreeCommand(
      { projects, agents, inUseElsewhere: (folder) => context.folderInUseElsewhere(folder) },
      arg,
    ),
  );
  register('agentComposer.openCommitChanges', (arg?: unknown) => openCommitChangesCommand(arg));
  register('agentComposer.createBranchFromCommit', (arg?: unknown) =>
    createBranchFromCommitCommand(
      { projects, agents, refreshCommitGraph: () => sidebar.refreshGitTree() },
      arg,
    ),
  );
  register('agentComposer.copyCommitHash', (arg?: unknown) => copyCommitHashCommand(arg));
  register('agentComposer.copyCommitMessage', (arg?: unknown) => copyCommitMessageCommand(arg));
  register('agentComposer.dockWorkingPanelTop', () => sidebar.setWorkingPanelPrefs({ position: 'top' }));
  register('agentComposer.dockWorkingPanelBottom', () => sidebar.setWorkingPanelPrefs({ position: 'bottom' }));
  register('agentComposer.dockWorkingPanelLeft', () => sidebar.setWorkingPanelPrefs({ position: 'left' }));
  register('agentComposer.dockWorkingPanelRight', () => sidebar.setWorkingPanelPrefs({ position: 'right' }));
  register('agentComposer.openProjectWindow', (arg?: unknown) =>
    openProjectWindowCommand({ projects, agents, context }, arg),
  );
  register('agentComposer.sendSelection', (uri?: vscode.Uri) =>
    sendSelectionCommand({ agents, context, state, windowId }, uri),
  );
  register('agentComposer.refresh', async () => {
    await Promise.all([
      projects.refreshGit(),
      agents.refreshBranches(),
      agents.refreshTitles(),
      agents.refreshDiscovered(projects.list()),
      sidebar.refreshGitTree(),
    ]);
    sidebar.pushState();
  });

  await Promise.all([projects.refreshGit(), agents.restore()]);
  await agents.refreshDiscovered(projects.list());
  sidebar.updateBadge();
  sidebar.pushState();

  return { windowId, token, server, registry, projects, agents, context, state, sidebar, usagePanel };
}

export function deactivate(): void {
  // Cleanup runs through ctx.subscriptions.
}
