import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { currentBranch } from '../../../src/core/git';
import { closeAgentCommand, copyAgentOutputCommand, resumeAgentCommand, viewAgentUsageCommand } from '../../../src/vscode/commands/agentActions';
import { openUncommittedChanges } from '../../../src/vscode/commands/diff';
import { startAgent } from '../../../src/vscode/commands/newAgent';
import { removeProjectFlow } from '../../../src/vscode/commands/projects';
import { sendSelectionTo } from '../../../src/vscode/commands/sendSelection';
import type { GitBranchTreeNode } from '../../../src/webview/protocol';
import { test } from './harness';
import { getApi, mcpCall, norm, request, waitFor } from './helpers';

function flattenBranchNames(nodes: GitBranchTreeNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.kind === 'folder') out.push(...flattenBranchNames(n.children));
    else out.push(n.remote ? (n.remoteRef ?? n.fullName) : n.fullName);
  }
  return out.sort();
}

test('activates in Agent View by default, toggles to Git View, and serves MCP window context', async () => {
  const api = await getApi();
  assert.equal(api.sidebar.mode, 'agent');

  await vscode.commands.executeCommand('agentComposer.showGitView');
  assert.equal(api.sidebar.mode, 'git');

  await vscode.commands.executeCommand('agentComposer.showAgentView');
  assert.equal(api.sidebar.mode, 'agent');

  const repo = process.env.AC_TEST_REPO!;
  const doc = await vscode.workspace.openTextDocument(path.join(repo, 'src', 'a.ts'));
  const editor = await vscode.window.showTextDocument(doc);
  editor.selection = new vscode.Selection(0, 0, 1, 19);

  // Wait for VS Code's asynchronous selection event to update WindowState and target this window explicitly.
  let selRes: any;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    selRes = await mcpCall(api, 'get_selection', { windowId: api.windowId });
    if (selRes?.selection) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const windowsRes = await mcpCall(api, 'list_windows');
  assert.ok(windowsRes.windows.length >= 1);
  assert.ok(selRes?.selection);
  assert.equal(norm(selRes.selection.path), norm(path.join(repo, 'src', 'a.ts')));
  assert.equal(selRes.selection.startLine, 1);
  assert.equal(selRes.selection.endLine, 2);
});

test('associates project, lists all local and remote branches in Git View, and separates worktrees only in Agent View', async () => {
  const api = await getApi();
  const repo = process.env.AC_TEST_REPO!;

  const mainProject = await api.projects.addFolder(repo);
  assert.equal(mainProject.isWorktree, false);
  assert.equal(mainProject.branch, 'master');

  let state = api.sidebar.buildState();
  assert.equal(state.agentProjects.length, 1);
  assert.equal(state.gitProjects.length, 1);
  assert.deepEqual(flattenBranchNames(state.gitProjects[0].localBranches), ['feature/checkout-test', 'master']);
  assert.deepEqual(flattenBranchNames(state.gitProjects[0].remoteBranches), [
    'origin/feature/remote-only',
    'origin/master',
  ]);

  // Default mode: checkout checks out branch in place inside the main project
  const checkedOutAgent = await startAgent(
    { projects: api.projects, agents: api.agents },
    {
      project: mainProject,
      branchChoice: { kind: 'existing', branch: 'feature/checkout-test' },
      openMode: 'checkout',
      harness: 'antigravity',
    },
  );
  assert.equal(await currentBranch(repo), 'feature/checkout-test');
  assert.equal(checkedOutAgent.projectId, mainProject.id);
  assert.equal(checkedOutAgent.worktree, false);

  // Switch back to master so we can open feature/checkout-test as a worktree
  await vscode.commands.executeCommand('agentComposer.checkoutBranch', {
    mainRoot: repo,
    branch: 'master',
    remote: false,
  });
  assert.equal(await currentBranch(repo), 'master');

  // Worktree mode: creates a SEPARATE project in Agent View, while Git View still shows 1 deduplicated project!
  const wtAgent = await startAgent(
    { projects: api.projects, agents: api.agents },
    {
      project: mainProject,
      branchChoice: { kind: 'existing', branch: 'feature/checkout-test' },
      openMode: 'worktree',
      harness: 'antigravity',
    },
  );
  assert.equal(wtAgent.worktree, true);
  assert.notEqual(wtAgent.projectId, mainProject.id);

  state = api.sidebar.buildState();
  assert.equal(state.agentProjects.length, 2, 'Agent View lists main project and worktree as separate projects');
  assert.equal(state.gitProjects.length, 1, 'Git View deduplicates worktrees under the single repository');

  const wtProject = state.agentProjects.find((p) => p.isWorktree);
  assert.ok(wtProject);
  assert.equal(wtProject.branch, 'feature/checkout-test');
  assert.equal(wtProject.agents.length, 1);

  // Clean up worktree agent & worktree project cleanly
  await api.agents.remove(checkedOutAgent.id);
  await removeProjectFlow(
    {
      projects: api.projects,
      agents: api.agents,
      ask: async () => 'Remove and Delete Worktree Folder',
    },
    wtProject.id,
  );
  await api.projects.refreshGit();
  assert.equal(api.projects.list().length, 1);
  assert.equal(fs.existsSync(wtProject.root), false);
});

test('tracks uncommitted diff stats per project and opens multi-file diff viewer', async () => {
  const api = await getApi();
  const repo = process.env.AC_TEST_REPO!;
  const project = await api.projects.addFolder(repo);

  const fileA = path.join(repo, 'src', 'a.ts');
  const original = fs.readFileSync(fileA, 'utf8');
  const untracked = path.join(repo, 'src', 'draft.ts');

  try {
    fs.writeFileSync(fileA, 'export const a = 1;\nexport const b = 20;\nexport const c = 3;\nexport const d = 4;\n');
    fs.writeFileSync(untracked, 'export const draft = 1;\nexport const extra = 2;\n');
    await api.projects.refreshGit();

    const state = api.sidebar.buildState();
    const projView = state.agentProjects.find((p) => p.id === project.id);
    assert.ok(projView?.diff?.dirty);
    assert.equal(projView?.diff?.added, 4); // 2 lines in a.ts + 2 in draft.ts
    assert.equal(projView?.diff?.removed, 1); // 1 line in a.ts
    assert.equal(projView?.diff?.files, 2);

    const opened = await openUncommittedChanges(api.projects, project.id);
    assert.equal(opened, true);
  } finally {
    fs.writeFileSync(fileA, original);
    fs.rmSync(untracked, { force: true });
    await api.projects.refreshGit();
  }
});

test('supports topic summary hooks, live usage view, copy output, graceful /exit close (grayed out), and resume', async () => {
  const api = await getApi();
  const repo = process.env.AC_TEST_REPO!;
  const project = await api.projects.addFolder(repo);

  const agent = await startAgent(
    { projects: api.projects, agents: api.agents },
    {
      project,
      branchChoice: { kind: 'current' },
      openMode: 'checkout',
      harness: 'antigravity',
    },
  );
  assert.equal(api.agents.isOpen(agent.id), true);

  // Send live hook reporting conversation topic summary + usage + working -> done
  const hookUrl = `/hooks/${encodeURIComponent(agent.id)}?key=${encodeURIComponent(agent.hookKey!)}`;
  const workRes = await request(api.server.port, 'POST', hookUrl, {
    agent_state: 'working',
    conversation_id: '11111111-1111-4111-8111-111111111111',
    conversation_title: 'Investigate flaky branch switcher',
    model: { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
    context_window: {
      total_input_tokens: 12000,
      total_output_tokens: 3000,
      context_window_size: 1000000,
      used_percentage: 1.5,
      current_usage: { input_tokens: 12000, output_tokens: 3000 },
    },
  });
  assert.equal(workRes.status, 200);

  let state = api.sidebar.buildState();
  let agentView = state.agentProjects.find((p) => p.id === project.id)?.agents.find((a) => a.id === agent.id);
  assert.equal(agentView?.summary, 'Investigate flaky branch switcher');
  assert.equal(agentView?.open, true);
  assert.equal(agentView?.status, 'working');

  // Send selection pointer into running agent
  const targetInfo = api.agents.infos(api.windowId, api.state.name()).find((i) => i.id === agent.id)!;
  await sendSelectionTo({ agent: targetInfo, local: true }, path.join(repo, 'src', 'a.ts'), { start: 1, end: 2 }, api.agents);

  // Simulate Claude-style Stop payload or store lastResponse via Antigravity transcript
  const claudeAgent = await startAgent(
    { projects: api.projects, agents: api.agents },
    {
      project,
      branchChoice: { kind: 'current' },
      openMode: 'checkout',
      harness: 'claude',
    },
  );
  const claudeHook = `/hooks/${encodeURIComponent(claudeAgent.id)}?key=${encodeURIComponent(claudeAgent.hookKey!)}`;
  await request(api.server.port, 'POST', claudeHook, {
    hook_event_name: 'Stop',
    session_id: claudeAgent.sessionId,
    last_assistant_message: 'Implemented the fix and verified all tests.',
  });

  // Copy output reads the assistant output and writes to clipboard
  let copied = '';
  const output = await copyAgentOutputCommand(api.agents, claudeAgent.id, async (txt) => {
    copied = txt;
  });
  assert.equal(output, 'Implemented the fix and verified all tests.');
  assert.equal(copied, 'Implemented the fix and verified all tests.');

  // View usage opens usage view with the live metrics
  let shownModel: string | undefined;
  const usage = await viewAgentUsageCommand(
    api.agents,
    (a, u, s) => {
      shownModel = u?.model;
      api.usagePanel.show(a, u, s);
    },
    agent.id,
  );
  assert.equal(usage?.model, 'Gemini 3 Pro');
  assert.equal(usage?.totalTokens, 15000);
  assert.equal(shownModel, 'Gemini 3 Pro');

  // Graceful close (/exit): terminal closes, agent remains in list grayed out (open: false, status: 'stopped')
  await closeAgentCommand(api.agents, agent.id);
  assert.equal(api.agents.isOpen(agent.id), false);
  state = api.sidebar.buildState();
  agentView = state.agentProjects.find((p) => p.id === project.id)?.agents.find((a) => a.id === agent.id);
  assert.ok(agentView, 'Closed agent remains listed so it can be resumed');
  assert.equal(agentView?.open, false);
  assert.equal(agentView?.status, 'stopped');
  assert.equal(agentView?.statusLabel, 'Closed');

  // Resuming closed agent reopens its terminal tab
  await resumeAgentCommand(api.agents, agent.id);
  await waitFor(() => api.agents.isOpen(agent.id), 5000, 'resumed agent to open');
  assert.equal(api.agents.isOpen(agent.id), true);

  // Clean up
  await api.agents.remove(agent.id);
  await api.agents.remove(claudeAgent.id);
  await api.projects.remove(project.id);
});
