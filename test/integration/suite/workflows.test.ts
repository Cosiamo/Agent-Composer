import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import * as vscode from 'vscode';
import { loadNodeSqlite } from '../../../src/core/antigravitySessions';
import { currentBranch, runGit } from '../../../src/core/git';
import { claudeProjectDir } from '../../../src/core/sessions';
import { externalAgentId } from '../../../src/core/sessionDiscovery';
import {
  closeAgentCommand,
  copyAgentOutputCommand,
  removeAgentCommand,
  resumeAgentCommand,
  viewAgentUsageCommand,
} from '../../../src/vscode/commands/agentActions';
import {
  copyCommitHashCommand,
  copyCommitMessageCommand,
  createBranchFromCommitCommand,
  openCommitChangesCommand,
  openCommitFileDiffCommand,
} from '../../../src/vscode/commands/commits';
import {
  applyStashCommand,
  commitChangesCommand,
  discardWorkingChangesCommand,
  dropStashCommand,
  openWorkingFileDiffCommand,
  popStashCommand,
  pushCurrentBranchCommand,
  stageAllCommand,
  stageFilesCommand,
  stashChangesCommand,
  unstageAllCommand,
  unstageFilesCommand,
} from '../../../src/vscode/commands/workingTree';
import { openUncommittedChanges } from '../../../src/vscode/commands/diff';
import { startAgent } from '../../../src/vscode/commands/newAgent';
import { removeProjectFlow } from '../../../src/vscode/commands/projects';
import { sendSelectionTo } from '../../../src/vscode/commands/sendSelection';
import type { GitBranchLeafView, GitBranchTreeNode } from '../../../src/webview/protocol';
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

function findBranchNode(nodes: GitBranchTreeNode[], fullName: string, remote = false): GitBranchLeafView | undefined {
  for (const n of nodes) {
    if (n.kind === 'folder') {
      const hit = findBranchNode(n.children, fullName, remote);
      if (hit) return hit;
    } else if (n.remote === remote && (remote ? (n.remoteRef ?? n.fullName) === fullName : n.fullName === fullName)) {
      return n;
    }
  }
  return undefined;
}

test('activates in Agent View by default, ignores Git Branch View with no repos, and serves MCP window context', async () => {
  const api = await getApi();
  assert.equal(api.sidebar.mode, 'agent');
  assert.equal(api.sidebar.selectedGitRoot, undefined);
  assert.equal(api.sidebar.buildState().gitProject, undefined);

  // With no associated Git repositories, showGitView stays cleanly in Agent View.
  await vscode.commands.executeCommand('agentComposer.showGitView');
  assert.equal(api.sidebar.mode, 'agent');
  assert.equal(api.sidebar.selectedGitRoot, undefined);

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

test('opens single-project Git Branch View from Agent View with Back navigation and shared worktree branches', async () => {
  const api = await getApi();
  const repo = process.env.AC_TEST_REPO!;
  const secondRepo = process.env.AC_TEST_REPO_2!;
  const plainDir = process.env.AC_TEST_PLAIN_DIR!;

  const mainProject = await api.projects.addFolder(repo);
  const secondProject = await api.projects.addFolder(secondRepo);
  const plainProject = await api.projects.addFolder(plainDir);

  try {
    assert.equal(mainProject.isWorktree, false);
    assert.equal(mainProject.branch, 'master');
    assert.equal(plainProject.isGitRepo, false);

    let state = api.sidebar.buildState();
    assert.equal(state.mode, 'agent');
    assert.equal(state.gitProject, undefined);
    assert.equal(state.agentProjects.length, 3);
    assert.equal(state.agentProjects.find((p) => p.id === mainProject.id)?.isGitRepo, true);
    assert.equal(state.agentProjects.find((p) => p.id === plainProject.id)?.isGitRepo, false);

    // Opening Git Branch View for repo #1 displays ONLY repo #1's branches
    await vscode.commands.executeCommand('agentComposer.showGitView', { mainRoot: repo });
    assert.equal(api.sidebar.mode, 'git');
    assert.equal(norm(api.sidebar.selectedGitRoot!), norm(repo));
    state = api.sidebar.buildState();
    assert.equal(state.mode, 'git');
    assert.ok(state.gitProject);
    assert.equal(norm(state.gitProject.mainRoot), norm(repo));
    assert.deepEqual(flattenBranchNames(state.gitProject.localBranches), ['feature/checkout-test', 'master']);
    assert.deepEqual(flattenBranchNames(state.gitProject.remoteBranches), [
      'origin/feature/checkout-test',
      'origin/feature/remote-only',
      'origin/master',
    ]);
    // Before fetch, feature/checkout-test is in sync with its stale remote-tracking ref
    assert.equal(findBranchNode(state.gitProject.remoteBranches, 'origin/feature/checkout-test', true)?.behindCount, undefined);
    assert.equal(findBranchNode(state.gitProject.localBranches, 'feature/checkout-test')?.behindCount, undefined);

    // Fetching from Remote updates remote-tracking refs and surfaces behindCount = 2 on matching branches
    await vscode.commands.executeCommand('agentComposer.fetchRemotes', { mainRoot: repo });
    state = api.sidebar.buildState();
    assert.equal(findBranchNode(state.gitProject!.remoteBranches, 'origin/feature/checkout-test', true)?.behindCount, 2);
    const localCheckoutNode = findBranchNode(state.gitProject!.localBranches, 'feature/checkout-test');
    assert.equal(localCheckoutNode?.behindCount, 2);
    assert.equal(localCheckoutNode?.behindRemoteRef, 'origin/feature/checkout-test');
    assert.equal(localCheckoutNode?.behindRemoteName, 'origin');
    assert.equal(
      findBranchNode(state.gitProject!.remoteBranches, 'origin/feature/remote-only', true)?.behindCount,
      undefined,
    );

    // Pulling directly from the out-of-sync local branch context fast-forwards it and clears behindCount
    await vscode.commands.executeCommand('agentComposer.pullRemoteBranch', {
      mainRoot: repo,
      branch: localCheckoutNode!.fullName,
      remote: false,
      remoteRef: localCheckoutNode!.behindRemoteRef,
      remoteName: localCheckoutNode!.behindRemoteName,
    });
    assert.equal(await currentBranch(repo), 'master');
    state = api.sidebar.buildState();
    assert.equal(findBranchNode(state.gitProject!.remoteBranches, 'origin/feature/checkout-test', true)?.behindCount, undefined);
    assert.equal(findBranchNode(state.gitProject!.localBranches, 'feature/checkout-test')?.behindCount, undefined);
    assert.equal(findBranchNode(state.gitProject!.localBranches, 'feature/checkout-test')?.behindRemoteRef, undefined);

    // Pulling a remote-only branch fetches and creates the local tracking branch without switching HEAD
    await vscode.commands.executeCommand('agentComposer.pullRemoteBranch', {
      mainRoot: repo,
      branch: 'feature/remote-only',
      remote: true,
      remoteRef: 'origin/feature/remote-only',
      remoteName: 'origin',
    });
    assert.equal(await currentBranch(repo), 'master');
    state = api.sidebar.buildState();
    assert.deepEqual(flattenBranchNames(state.gitProject!.localBranches), [
      'feature/checkout-test',
      'feature/remote-only',
      'master',
    ]);
    // Pulling an already checked-out branch succeeds cleanly
    await vscode.commands.executeCommand('agentComposer.pullRemoteBranch', {
      mainRoot: repo,
      branch: 'master',
      remote: true,
      remoteRef: 'origin/master',
      remoteName: 'origin',
    });
    await runGit(repo, ['branch', '-D', 'feature/remote-only']);
    await api.projects.refreshGit();

    // Back returns cleanly to Agent View
    await vscode.commands.executeCommand('agentComposer.showAgentView');
    assert.equal(api.sidebar.mode, 'agent');
    assert.equal(api.sidebar.selectedGitRoot, undefined);
    assert.equal(api.sidebar.buildState().gitProject, undefined);

    // Opening Git Branch View for repo #2 displays ONLY repo #2's branches
    await vscode.commands.executeCommand('agentComposer.showGitView', { projectId: secondProject.id });
    state = api.sidebar.buildState();
    assert.equal(state.mode, 'git');
    assert.equal(norm(state.gitProject!.mainRoot), norm(secondRepo));
    assert.deepEqual(flattenBranchNames(state.gitProject!.localBranches), ['dev', 'main']);

    // Non-Git project cannot open Git Branch View
    await vscode.commands.executeCommand('agentComposer.showGitView', { projectId: plainProject.id });
    assert.equal(norm(api.sidebar.selectedGitRoot!), norm(secondRepo));

    // Removing the currently viewed Git project automatically returns to Agent View
    await api.projects.remove(secondProject.id);
    await waitFor(() => api.sidebar.mode === 'agent', 2000, 'fallback to Agent View after removing viewed repo');
    assert.equal(api.sidebar.selectedGitRoot, undefined);

    await api.projects.remove(plainProject.id);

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

    // Worktree mode: creates a SEPARATE project in Agent View, sharing the repository's single Git Branch View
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

    const wtProject = state.agentProjects.find((p) => p.isWorktree);
    assert.ok(wtProject);
    assert.equal(wtProject.branch, 'feature/checkout-test');
    assert.equal(wtProject.agents.length, 1);

    // Opening Git Branch View from the worktree project opens the shared repository branches with worktree badge
    await vscode.commands.executeCommand('agentComposer.showGitView', { projectId: wtProject.id });
    state = api.sidebar.buildState();
    assert.equal(state.mode, 'git');
    assert.equal(norm(state.gitProject!.mainRoot), norm(repo));
    const wtBranchNode = findBranchNode(state.gitProject!.localBranches, 'feature/checkout-test');
    assert.equal(wtBranchNode?.checkedOutInWorktree, true);

    await vscode.commands.executeCommand('agentComposer.showAgentView');
    assert.equal(api.sidebar.mode, 'agent');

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
  } finally {
    await api.sidebar.showAgentView();
    if (api.projects.get(secondProject.id)) await api.projects.remove(secondProject.id);
    if (api.projects.get(plainProject.id)) await api.projects.remove(plainProject.id);
  }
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

test('discovers external Claude Code and Codex sessions, paginates 10 with show older, notifies on branch mismatch, dismisses without deleting, and resumes in VS Code', async () => {
  const api = await getApi();
  const repo = process.env.AC_TEST_REPO!;
  const work = process.env.AC_TEST_WORK!;
  const claudeHome = process.env.AC_TEST_CLAUDE_HOME!;
  const codexHome = process.env.AC_TEST_CODEX_HOME!;
  const otherRepo = path.join(work, 'unrelated-repo');
  const repoSrc = path.join(repo, 'src');

  const uuid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const jsonl = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const now = Date.now();

  const writeClaudeFile = (cwd: string, sid: string, entries: object[], ageMs: number): string => {
    const dir = path.join(claudeHome, 'projects', claudeProjectDir(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(file, jsonl(entries));
    const sec = (now - ageMs) / 1000;
    fs.utimesSync(file, sec, sec);
    return file;
  };

  const writeCodexFile = (cwd: string, sid: string, branch: string, prompt: string, ageMs: number, extra: object[] = []): string => {
    const dir = path.join(codexHome, 'sessions', '2026', '12', '15');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-12-15T12-00-00-${sid}.jsonl`);
    fs.writeFileSync(
      file,
      jsonl([
        { type: 'session_meta', payload: { id: sid, cwd, source: 'cli', model: 'gpt-5.4-codex', git: { branch } } },
        { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
        ...extra,
      ]),
    );
    const sec = (now - ageMs) / 1000;
    fs.utimesSync(file, sec, sec);
    return file;
  };

  // Seed 12 sessions for `repo` (6 Claude + 6 Codex) + 2 unrelated sessions
  const claudeCrossId = uuid(1);
  const claudeCrossFile = writeClaudeFile(
    repo,
    claudeCrossId,
    [
      { type: 'user', cwd: repo, gitBranch: 'feature/checkout-test', message: { role: 'user', content: 'Investigate checkout edge case' } },
      {
        type: 'assistant',
        cwd: repo,
        message: {
          id: 'msg_ext_1',
          model: 'claude-sonnet-4-6',
          role: 'assistant',
          content: [{ type: 'text', text: 'External Claude reply.' }],
          usage: { input_tokens: 400, output_tokens: 100 },
        },
      },
    ],
    1_000,
  );

  const codexCrossId = uuid(2);
  writeCodexFile(repo, codexCrossId, 'feature/checkout-test', 'Refactor codex parser', 2_000, [
    { type: 'event_msg', payload: { type: 'agent_message', message: 'External Codex reply.' } },
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 2000, output_tokens: 500, total_tokens: 2500 },
          model_context_window: 200000,
        },
      },
    },
  ]);

  const dismissId = uuid(3);
  const dismissFile = writeClaudeFile(
    repoSrc,
    dismissId,
    [{ type: 'user', cwd: repoSrc, gitBranch: 'master', message: { role: 'user', content: 'Dismissable subdir session' } }],
    3_000,
  );

  for (let i = 4; i <= 7; i++) {
    writeClaudeFile(
      repo,
      uuid(i),
      [{ type: 'user', cwd: repo, gitBranch: 'master', message: { role: 'user', content: `Claude session #${i}` } }],
      i * 1_000,
    );
  }
  for (let i = 8; i <= 12; i++) {
    writeCodexFile(repo, uuid(i), 'master', `Codex session #${i}`, i * 1_000);
  }

  // Unrelated repo sessions must not appear
  writeClaudeFile(
    otherRepo,
    uuid(90),
    [{ type: 'user', cwd: otherRepo, gitBranch: 'master', message: { role: 'user', content: 'Unrelated Claude' } }],
    500,
  );
  writeCodexFile(otherRepo, uuid(91), 'master', 'Unrelated Codex', 500);

  const project = await api.projects.addFolder(repo);
  assert.equal(project.branch, 'master');
  await api.agents.refreshDiscovered(api.projects.list());

  // 1. Default cap shows 10 discovered sessions as Closed + 2 hidden behind "Show older sessions..."
  let state = api.sidebar.buildState();
  let projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.equal(projView.agents.length, 10, 'Shows 10 discovered sessions initially');
  assert.equal(projView.hiddenSessionCount, 2, 'Reports 2 older sessions behind Show older sessions button');
  assert.ok(projView.agents.every((a) => !a.open && a.status === 'stopped' && a.statusLabel === 'Closed' && a.external));
  assert.ok(!projView.agents.some((a) => a.summary.includes('Unrelated')));

  const claudeCrossView = projView.agents.find((a) => a.id === externalAgentId('claude', claudeCrossId));
  const codexCrossView = projView.agents.find((a) => a.id === externalAgentId('codex', codexCrossId));
  const sameBranchView = projView.agents.find((a) => a.id === externalAgentId('claude', dismissId));
  assert.equal(claudeCrossView?.previousBranchNotice, 'Session was previously in branch feature/checkout-test');
  assert.equal(codexCrossView?.previousBranchNotice, 'Session was previously in branch feature/checkout-test');
  assert.equal(sameBranchView?.previousBranchNotice, undefined);

  // 2. Clicking "Show older sessions..." reveals the remaining 2 sessions
  api.sidebar.showOlderSessions(project.id);
  state = api.sidebar.buildState();
  projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.equal(projView.agents.length, 12);
  assert.equal(projView.hiddenSessionCount, 0);

  // 3. Copy Output and View Usage work directly on discovered sessions before resuming
  let copied = '';
  const out = await copyAgentOutputCommand(api.agents, claudeCrossView!.id, async (txt) => {
    copied = txt;
  });
  assert.equal(out, 'External Claude reply.');
  assert.equal(copied, 'External Claude reply.');

  const usage = await viewAgentUsageCommand(api.agents, () => {}, codexCrossView!.id);
  assert.equal(usage?.totalTokens, 2500);

  // 4. Dismissing ("Remove from List") hides the session without deleting its file on disk
  const dismissed = await removeAgentCommand(api.agents, sameBranchView!.id, async () => 'Remove');
  assert.equal(dismissed, true);
  assert.equal(fs.existsSync(dismissFile), true, 'Session file on disk must never be deleted');
  await api.agents.refreshDiscovered(api.projects.list());
  state = api.sidebar.buildState();
  projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.equal(projView.agents.length, 11);
  assert.ok(!projView.agents.some((a) => a.id === sameBranchView!.id));

  // 5. Resuming a discovered Codex session on a different branch opens in VS Code and notifies previous branch
  const notices: string[] = [];
  const resumedCodex = await resumeAgentCommand(api.agents, codexCrossView!.id, async (msg) => {
    notices.push(msg);
  });
  assert.equal(resumedCodex, true);
  assert.deepEqual(notices, ['Session was previously in branch feature/checkout-test']);

  const promotedCodex = api.agents.list().find((a) => a.harness === 'codex' && a.sessionId === codexCrossId);
  assert.ok(promotedCodex, 'Discovered Codex session promoted to a managed AgentRecord');
  assert.equal(api.agents.isOpen(promotedCodex.id), true);

  state = api.sidebar.buildState();
  projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.equal(projView.agents.length, 11, 'Promoted session replaces external entry without duplication');
  assert.equal(projView.agents[0].id, promotedCodex.id, 'Open resumed agent appears at the top');
  assert.equal(projView.agents[0].open, true);
  assert.equal(projView.agents[0].previousBranchNotice, undefined);

  // 6. Resuming Claude cross-branch, closing, and removing must NOT resurrect it as discovered
  notices.length = 0;
  await resumeAgentCommand(api.agents, claudeCrossView!.id, async (msg) => {
    notices.push(msg);
  });
  assert.deepEqual(notices, ['Session was previously in branch feature/checkout-test']);
  const promotedClaude = api.agents.list().find((a) => a.harness === 'claude' && a.sessionId === claudeCrossId)!;
  assert.ok(promotedClaude);

  await closeAgentCommand(api.agents, promotedClaude.id);
  await removeAgentCommand(api.agents, promotedClaude.id, async () => 'Remove');
  assert.equal(fs.existsSync(claudeCrossFile), true, 'Managed remove keeps session file on disk');
  await api.agents.refreshDiscovered(api.projects.list());
  state = api.sidebar.buildState();
  projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.ok(!projView.agents.some((a) => a.id === externalAgentId('claude', claudeCrossId) || a.id === promotedClaude.id));

  // Clean up
  await api.agents.remove(promotedCodex.id);
  await api.projects.remove(project.id);
});

test('discovers external Antigravity CLI sessions, reads output and usage, dismisses without deleting, and resumes in VS Code', async () => {
  const api = await getApi();
  const repo = process.env.AC_TEST_REPO!;
  const work = process.env.AC_TEST_WORK!;
  const agyHome = process.env.AC_TEST_ANTIGRAVITY_HOME!;
  const otherRepo = path.join(work, 'unrelated-agy-repo');
  const repoSrc = path.join(repo, 'src');

  const sqlite = loadNodeSqlite();
  assert.ok(sqlite, 'VS Code Extension Host exposes built-in node:sqlite');

  const uuid = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const jsonl = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const now = Date.now();
  const iso = (ageMs: number) => new Date(now - ageMs).toISOString().replace('T', ' ').replace('Z', '+00:00');
  const uri = (p: string) => pathToFileURL(p).href;

  const convDir = path.join(agyHome, 'conversations');
  const annDir = path.join(agyHome, 'annotations');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(annDir, { recursive: true });

  const agyMainId = uuid(1);
  const agyDismissId = uuid(2);
  const agySubId = uuid(3);
  const agyAppId = uuid(4);
  const agyOtherId = uuid(5);
  const agyRunningId = uuid(6);

  const agyMainFile = path.join(convDir, `${agyMainId}.db`);
  const agyDismissFile = path.join(convDir, `${agyDismissId}.db`);
  for (const id of [agyMainId, agyDismissId, agySubId, agyAppId, agyOtherId, agyRunningId]) {
    fs.writeFileSync(path.join(convDir, `${id}.db`), '');
  }

  // Seed transcript for agyMainId with real top-level token fields so Copy Output & View Usage work before resume
  const logsDir = path.join(agyHome, 'brain', agyMainId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    jsonl([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nAudit Antigravity session discovery\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 4000,
        cache_read_tokens: 20000,
        output_tokens: 250,
        content: 'External Antigravity reply.',
      },
    ]),
  );

  // Seed WAL-mode conversation_summaries.db matching Antigravity CLI schema
  const dbPath = path.join(agyHome, 'conversation_summaries.db');
  const db = new sqlite.DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      not_fully_idle NUMERIC NOT NULL DEFAULT false,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      app_data_dir TEXT NOT NULL DEFAULT ''
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, parent_conversation_id, nesting_depth, app_data_dir)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.all(agyMainId, 'Antigravity audit session', 'Audit Antigravity', 6, iso(100), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(agyDismissId, 'Antigravity subdir session', 'Subdir work', 4, iso(200), JSON.stringify([uri(repoSrc)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(agySubId, 'Antigravity subagent', 'Subagent work', 4, iso(50), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, agyMainId, 1, 'antigravity-cli');
  insert.all(agyAppId, 'Antigravity Desktop App', 'Desktop work', 4, iso(50), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity');
  insert.all(agyOtherId, 'Unrelated Antigravity', 'Other repo', 4, iso(50), JSON.stringify([uri(otherRepo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(agyRunningId, 'Active running session', 'Still running', 8, iso(20), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_RUNNING', 1, '', 0, 'antigravity-cli');
  db.close();

  const project = await api.projects.addFolder(repo);
  await api.agents.refreshDiscovered(api.projects.list());

  // 1. Both idle CLI Antigravity sessions appear as Closed; running, subagent, desktop-app, and unrelated sessions are excluded
  let state = api.sidebar.buildState();
  let projView = state.agentProjects.find((p) => p.id === project.id)!;
  const agyMainView = projView.agents.find((a) => a.id === externalAgentId('antigravity', agyMainId));
  const agyDismissView = projView.agents.find((a) => a.id === externalAgentId('antigravity', agyDismissId));
  assert.ok(agyMainView, 'Discovers external Antigravity CLI root session');
  assert.ok(agyDismissView, 'Discovers external Antigravity CLI subdir session');
  assert.equal(agyMainView.open, false);
  assert.equal(agyMainView.status, 'stopped');
  assert.equal(agyMainView.external, true);
  assert.equal(agyMainView.summary, 'Antigravity audit session');
  assert.ok(!projView.agents.some((a) => a.id === externalAgentId('antigravity', agySubId)));
  assert.ok(!projView.agents.some((a) => a.id === externalAgentId('antigravity', agyAppId)));
  assert.ok(!projView.agents.some((a) => a.id === externalAgentId('antigravity', agyOtherId)));
  assert.ok(!projView.agents.some((a) => a.id === externalAgentId('antigravity', agyRunningId)));

  // 2. Copy Output and View Usage work directly on discovered Antigravity session before resuming
  let copied = '';
  const output = await copyAgentOutputCommand(api.agents, agyMainView.id, async (txt) => {
    copied = txt;
  });
  assert.equal(output, 'External Antigravity reply.');
  assert.equal(copied, 'External Antigravity reply.');

  const usage = await viewAgentUsageCommand(api.agents, () => {}, agyMainView.id);
  assert.equal(usage?.model, 'gemini-4-neon-xhigh');
  assert.equal(usage?.inputTokens, 4000);
  assert.equal(usage?.cachedTokens, 20000);
  assert.equal(usage?.outputTokens, 250);
  assert.equal(usage?.totalTokens, 24250);
  assert.equal(usage?.contextUsedTokens, 24000);

  // 3. Dismissing hides the session without deleting files on disk
  const dismissed = await removeAgentCommand(api.agents, agyDismissView.id, async () => 'Remove');
  assert.equal(dismissed, true);
  assert.equal(fs.existsSync(agyDismissFile), true, 'Antigravity conversation file on disk must never be deleted');
  await api.agents.refreshDiscovered(api.projects.list());
  state = api.sidebar.buildState();
  projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.ok(!projView.agents.some((a) => a.id === agyDismissView.id));

  // 4. Resuming promotes the Antigravity session into a VS Code terminal without duplicating the row
  const resumed = await resumeAgentCommand(api.agents, agyMainView.id, async () => {});
  assert.equal(resumed, true);
  const promoted = api.agents.list().find((a) => a.harness === 'antigravity' && a.sessionId === agyMainId);
  assert.ok(promoted, 'Discovered Antigravity session promoted to managed AgentRecord');
  assert.equal(api.agents.isOpen(promoted.id), true);

  state = api.sidebar.buildState();
  projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.equal(
    projView.agents.filter((a) => a.id === promoted.id || a.id === agyMainView.id).length,
    1,
    'Promoted Antigravity session replaces external entry without duplication',
  );

  // 5. Closing and removing the promoted session keeps files on disk and prevents resurrection
  await closeAgentCommand(api.agents, promoted.id);
  await removeAgentCommand(api.agents, promoted.id, async () => 'Remove');
  assert.equal(fs.existsSync(agyMainFile), true, 'Managed remove keeps Antigravity conversation file on disk');
  await api.agents.refreshDiscovered(api.projects.list());
  state = api.sidebar.buildState();
  projView = state.agentProjects.find((p) => p.id === project.id)!;
  assert.ok(!projView.agents.some((a) => a.id === promoted.id || a.id === agyMainView.id));

  await api.projects.remove(project.id);
});

test('switches from Git Branch View to Git Tree commit graph, toggles scope, inspects diffs, copies hash/message, and creates branch from commit', async () => {
  const api = await getApi();
  const repo = process.env.AC_TEST_REPO!;
  const project = await api.projects.addFolder(repo);
  const createdBranch = 'feature/from-graph-test';

  try {
    await vscode.commands.executeCommand('agentComposer.showGitView', { mainRoot: repo });
    const initialState = api.sidebar.buildState();
    assert.equal(initialState.mode, 'git');
    assert.equal(initialState.gitProject?.subView, 'branches');
    assert.equal(initialState.gitProject?.commitGraph, undefined);

    // Switch to Git Tree commit graph (defaults to all branches)
    await api.sidebar.setGitSubView('tree');
    const allState = api.sidebar.buildState();
    assert.equal(api.sidebar.subView, 'tree');
    assert.equal(allState.gitProject?.subView, 'tree');
    assert.ok(allState.gitProject?.commitGraph);
    assert.equal(allState.gitProject.commitGraph.scope, 'all');
    const allRows = allState.gitProject.commitGraph.rows;
    assert.ok(allRows.length >= 3, 'All-branches graph includes master and feature branch commits');
    assert.ok(allState.gitProject.commitGraph.maxColumns >= 2, 'Graph lays out multiple lanes across branches');
    const headRow = allRows.find((r) => r.isHead);
    assert.ok(headRow, 'Marks HEAD commit');
    assert.ok(headRow.refs.some((r) => r.isHead && r.name === 'master'));
    assert.ok(
      allRows.some((r) => r.refs.some((ref) => ref.name === 'feature/checkout-test')),
      'Includes non-current branch commit in all-branches scope',
    );

    // Toggle scope to Current branch only
    await api.sidebar.setGitTreeScope('current');
    const currentState = api.sidebar.buildState();
    assert.ok(currentState.gitProject?.commitGraph);
    assert.equal(currentState.gitProject.commitGraph.scope, 'current');
    const currentRows = currentState.gitProject.commitGraph.rows;
    assert.ok(currentRows.length < allRows.length, 'Current-branch scope filters out unmerged branch commits');
    assert.ok(!currentRows.some((r) => r.refs.some((ref) => ref.name === 'feature/checkout-test')));

    // Switch back to All branches
    await api.sidebar.setGitTreeScope('all');
    const restoredGraph = api.sidebar.buildState().gitProject?.commitGraph;
    assert.ok(restoredGraph);
    const targetRow = restoredGraph.rows.find((r) => r.refs.some((ref) => ref.name === 'feature/checkout-test'))!;
    assert.ok(targetRow);

    // Copy commit hash and commit message
    let copiedHash = '';
    const returnedHash = await copyCommitHashCommand({ hash: targetRow.hash }, async (txt) => {
      copiedHash = txt;
    });
    assert.equal(returnedHash, targetRow.hash);
    assert.equal(copiedHash, targetRow.hash);

    let copiedMessage = '';
    const returnedMsg = await copyCommitMessageCommand({ mainRoot: repo, hash: targetRow.hash }, async (txt) => {
      copiedMessage = txt;
    });
    assert.equal(returnedMsg, targetRow.subject);
    assert.equal(copiedMessage, targetRow.subject);

    // Open single-file commit diff and multi-file commit changes viewer
    assert.equal(
      await openCommitFileDiffCommand({
        mainRoot: repo,
        hash: targetRow.hash,
        parentHash: targetRow.parents[0],
        status: 'M',
        path: 'src/feature.ts',
      }),
      true,
    );
    assert.equal(await openCommitChangesCommand({ mainRoot: repo, hash: targetRow.hash }), true);

    // Create a new branch from commit without switching HEAD
    const branch = await createBranchFromCommitCommand(
      {
        projects: api.projects,
        agents: api.agents,
        refreshCommitGraph: () => api.sidebar.refreshCommitGraph(),
        promptBranchName: async () => createdBranch,
        notifyCreated: async () => undefined,
      },
      { mainRoot: repo, hash: targetRow.hash, shortHash: targetRow.shortHash },
    );
    assert.equal(branch, createdBranch);
    assert.equal(await currentBranch(repo), 'master');

    const afterBranchState = api.sidebar.buildState();
    assert.ok(afterBranchState.gitProject?.commitGraph);
    const updatedRow = afterBranchState.gitProject.commitGraph.rows.find((r) => r.hash === targetRow.hash);
    assert.ok(
      updatedRow?.refs.some((ref) => ref.kind === 'local' && ref.name === createdBranch),
      'New branch ref immediately appears on the commit in Git Tree',
    );
    assert.ok(flattenBranchNames(afterBranchState.gitProject.localBranches).includes(createdBranch));

    // Switch back to Branches tab and then Agent View
    await api.sidebar.setGitSubView('branches');
    assert.equal(api.sidebar.buildState().gitProject?.subView, 'branches');
    await api.sidebar.showAgentView();
    assert.equal(api.sidebar.mode, 'agent');
  } finally {
    await api.sidebar.showAgentView();
    try {
      await runGit(repo, ['branch', '-D', createdBranch]);
    } catch {
      // Ignore if test failed before creating branch
    }
    await api.projects.refreshGit();
    if (api.projects.get(project.id)) await api.projects.remove(project.id);
  }
});

test('Git Tree Working Changes panel: dock/resize prefs, staging checkboxes, revert, stash/pop, commit, and push ahead count', async () => {
  const api = await getApi();
  const work = process.env.AC_TEST_WORK!;
  const sandbox = path.join(work, 'working-changes-panel-test');
  const bare = path.join(sandbox, 'origin.git');
  const repo = path.join(sandbox, 'repo');
  fs.mkdirSync(bare, { recursive: true });
  await runGit(bare, ['init', '--bare', '-b', 'master']);
  await runGit(sandbox, ['clone', bare, repo]);
  await runGit(repo, ['config', 'user.email', 'test@example.com']);
  await runGit(repo, ['config', 'user.name', 'Test']);
  await runGit(repo, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n');
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'Initial commit']);
  await runGit(repo, ['push', '-u', 'origin', 'master']);

  const project = await api.projects.addFolder(repo);
  const workingDeps = () => ({
    projects: api.projects,
    agents: api.agents,
    refreshTree: () => api.sidebar.refreshGitTree(),
    notify: async () => undefined,
  });

  try {
    await api.sidebar.showGitTree(repo, 'tree', repo);
    let tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.ok(tree?.workingTree);
    assert.equal(tree.workingTree.panel.position, 'bottom');
    assert.equal(tree.workingTree.panel.open, true);
    assert.equal(tree.workingTree.files.length, 0);
    assert.equal(tree.workingTree.pushStatus.aheadCount, 0);

    // 1. Panel docking position via context-menu commands, clamped size percentage, and hide/show toggle
    await vscode.commands.executeCommand('agentComposer.dockWorkingPanelRight');
    await api.sidebar.setWorkingPanelPrefs({ sizePct: 55 });
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.panel.position, 'right');
    assert.equal(tree?.workingTree?.panel.sizePct, 55);

    await vscode.commands.executeCommand('agentComposer.dockWorkingPanelLeft');
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.panel.position, 'left');

    await vscode.commands.executeCommand('agentComposer.dockWorkingPanelTop');
    await api.sidebar.setWorkingPanelPrefs({ sizePct: 99, open: false });
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.panel.position, 'top');
    assert.equal(tree?.workingTree?.panel.sizePct, 75, 'Clamps sizePct to max 75%');
    assert.equal(tree?.workingTree?.panel.open, false);

    await vscode.commands.executeCommand('agentComposer.dockWorkingPanelBottom');
    await api.sidebar.setWorkingPanelPrefs({ sizePct: 42, open: true });

    // 2. Working tree lists modified + untracked files; stage/unstage toggles update stagedCount
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(repo, 'temp.txt'), 'scratch file\n');
    await api.sidebar.refreshGitTree();

    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.files.length, 2);
    assert.equal(tree?.workingTree?.stagedCount, 0);

    await stageFilesCommand(workingDeps(), repo, ['app.ts']);
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.stagedCount, 1);
    const appFile = tree!.workingTree!.files.find((f) => f.path === 'app.ts')!;
    assert.equal(appFile.staged, true);
    assert.equal(appFile.unstaged, false);

    // Open single-file diff for a working-tree file
    assert.equal(await openWorkingFileDiffCommand({ checkoutRoot: repo, file: appFile }), true);

    // 3. Per-file discard removes untracked file after confirmation, keeping staged app.ts
    const discarded = await discardWorkingChangesCommand(
      { ...workingDeps(), ask: async (_m, _d, confirm) => confirm },
      repo,
      ['temp.txt'],
    );
    assert.equal(discarded, true);
    assert.equal(fs.existsSync(path.join(repo, 'temp.txt')), false);
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.files.length, 1);

    // 4. Unstage, stash with message, apply/drop, and pop stash
    await unstageFilesCommand(workingDeps(), repo, ['app.ts']);
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.stagedCount, 0);

    await stashChangesCommand({ ...workingDeps(), promptStashMessage: async () => 'WIP integration' }, repo);
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.files.length, 0);
    assert.equal(tree?.workingTree?.stashes.length, 1);
    assert.match(tree!.workingTree!.stashes[0].message, /WIP integration/);

    await applyStashCommand(workingDeps(), repo, 'stash@{0}');
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.files.length, 1);
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.stashes.length, 1);

    await dropStashCommand({ ...workingDeps(), ask: async (_m, _d, confirm) => confirm }, repo, 'stash@{0}');
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.stashes.length, 0);

    await stashChangesCommand({ ...workingDeps(), promptStashMessage: async () => '' }, repo);
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.stashes.length, 1);
    await popStashCommand(workingDeps(), repo, 'stash@{0}');
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.stashes.length, 0);
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.files.length, 1);

    // 5. Stage all, unstage all, re-stage, and commit -> commit appears in Git Tree & aheadCount increments to 1
    await stageAllCommand(workingDeps(), repo);
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.stagedCount, 1);
    await unstageAllCommand(workingDeps(), repo);
    assert.equal(api.sidebar.buildState().gitProject?.commitGraph?.workingTree?.stagedCount, 0);
    await stageAllCommand(workingDeps(), repo);

    let clearedRoot = '';
    const committed = await commitChangesCommand(
      {
        ...workingDeps(),
        onCommitSucceeded: (r) => {
          clearedRoot = r;
        },
      },
      repo,
      'Updates app version to 2\n\nVerified in integration test.',
    );
    assert.ok(committed?.hash);
    assert.equal(clearedRoot, repo);

    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.files.length, 0);
    assert.equal(tree?.rows[0]?.hash, committed.hash);
    assert.equal(tree?.rows[0]?.subject, 'Updates app version to 2');
    assert.equal(tree?.workingTree?.pushStatus.aheadCount, 1);
    assert.equal(tree?.workingTree?.pushStatus.canPush, true);

    // 6. Push commits -> aheadCount drops back to 0 and remote receives commit
    const pushed = await pushCurrentBranchCommand(workingDeps(), repo);
    assert.equal(pushed?.branch, 'master');
    assert.equal(pushed?.published, false);
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.pushStatus.aheadCount, 0);
    assert.equal((await runGit(bare, ['rev-parse', 'refs/heads/master'])).trim(), committed.hash);

    // 7. New branch without upstream tracks aheadCount and publishes on push
    await runGit(repo, ['switch', '-c', 'feature/publish_panel']);
    fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const feat = true;\n');
    await stageAllCommand(workingDeps(), repo);
    const featCommit = await commitChangesCommand(workingDeps(), repo, 'Adds publish panel feature');
    assert.ok(featCommit?.hash);
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.pushStatus.needsPublish, true);
    assert.equal(tree?.workingTree?.pushStatus.aheadCount, 1);

    const published = await pushCurrentBranchCommand(workingDeps(), repo);
    assert.equal(published?.published, true);
    tree = api.sidebar.buildState().gitProject?.commitGraph;
    assert.equal(tree?.workingTree?.pushStatus.needsPublish, false);
    assert.equal(tree?.workingTree?.pushStatus.aheadCount, 0);
    assert.equal((await runGit(bare, ['rev-parse', 'refs/heads/feature/publish_panel'])).trim(), featCommit.hash);
  } finally {
    await api.sidebar.setWorkingPanelPrefs({ position: 'bottom', sizePct: 42, open: true });
    await api.sidebar.showAgentView();
    if (api.projects.get(project.id)) await api.projects.remove(project.id);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    try {
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // runTest.js removes the parent temp directory after VS Code exits
    }
  }
});
