import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentInfo, LineRange } from '../../types';
import { formatPointer } from '../../core/reference';
import type { RegistryEntry } from '../../core/registry';
import { STATUS_LABELS } from '../../core/status';
import { branchLabel } from '../../core/branchTree';
import { peerPost } from '../../server/peerClient';
import type { AgentManager } from '../agents';
import type { ContextService } from '../contextService';
import { HARNESS_NAMES } from '../harnesses';
import { lineRangeOf, type WindowState } from '../windowState';

export interface SendTarget {
  agent: AgentInfo;
  local: boolean;
  entry?: RegistryEntry;
}

/** Types a pointer to `filePath` (and lines) into the target agent's prompt, in whichever window hosts it. */
export async function sendSelectionTo(
  target: SendTarget,
  filePath: string,
  range: LineRange | undefined,
  agents: AgentManager,
): Promise<void> {
  const text = formatPointer(target.agent.harness, filePath, target.agent.cwd, range);
  if (target.local) {
    const result = agents.insert(target.agent.id, text, true);
    if (result === 'busy') {
      throw new Error(`${target.agent.label} is waiting for you to answer a prompt in its tab. Answer it first, then send again.`);
    }
    if (result === 'invalid') throw new Error("That file's path can't be sent as a single line of text.");
    if (result !== 'ok') throw new Error(`${target.agent.label} isn't running. Resume it from Agent View first.`);
    return;
  }
  if (!target.entry) throw new Error(`Can't reach the window that hosts ${target.agent.label}.`);
  await peerPost(target.entry, `/agents/${encodeURIComponent(target.agent.id)}/insert`, { text });
}

interface TargetItem extends vscode.QuickPickItem {
  target?: SendTarget;
  open?: boolean;
}

export async function sendSelectionCommand(
  deps: { agents: AgentManager; context: ContextService; state: WindowState; windowId: string },
  uri?: vscode.Uri,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  let filePath: string | undefined;
  let range: LineRange | undefined;
  let unsaved = false;
  if (uri?.scheme === 'file' && editor?.document.uri.toString() !== uri.toString()) {
    filePath = uri.fsPath;
  } else if (editor?.document.uri.scheme === 'file') {
    filePath = editor.document.uri.fsPath;
    unsaved = editor.document.isDirty;
    if (!editor.selection.isEmpty) range = lineRangeOf(editor.selection);
  }
  if (!filePath) {
    void vscode.window.showWarningMessage('Open a saved file, or highlight lines in one, to send it to an agent tab.');
    return;
  }

  const local: SendTarget[] = deps.agents.infos(deps.windowId, deps.state.name()).map((agent) => ({ agent, local: true }));
  const remote: SendTarget[] = (await deps.context.peerAgents()).flatMap(({ entry, agents }) =>
    agents.map((agent) => ({ agent, local: false, entry })),
  );
  if (local.length + remote.length === 0) {
    const create = 'New Agent';
    if ((await vscode.window.showInformationMessage('There are no agents yet.', create)) === create) {
      await vscode.commands.executeCommand('agentComposer.newAgent');
    }
    return;
  }

  const items: TargetItem[] = [];
  const addGroup = (label: string, targets: SendTarget[]) => {
    if (!targets.length) return;
    items.push({ label, kind: vscode.QuickPickItemKind.Separator });
    for (const t of targets) {
      const open = t.local ? deps.agents.isOpen(t.agent.id) : t.agent.running && t.agent.status !== 'stopped';
      items.push({
        label: `$(hubot) ${branchLabel(t.agent)}`,
        description: `${HARNESS_NAMES[t.agent.harness]} · ${t.agent.projectName}`,
        detail: open ? STATUS_LABELS[t.agent.status] : 'Closed. Resume it from Agent View first.',
        target: t,
        open,
      });
    }
  };
  addGroup('This window', local);
  const byWindow = new Map<string, SendTarget[]>();
  for (const t of remote) byWindow.set(t.agent.windowName, [...(byWindow.get(t.agent.windowName) ?? []), t]);
  for (const [name, targets] of byWindow) addGroup(name, targets);

  const where = range
    ? `${path.basename(filePath)}, ${range.start === range.end ? `line ${range.start}` : `lines ${range.start}-${range.end}`}`
    : path.basename(filePath);
  const picked = await vscode.window.showQuickPick(items, { title: `Send ${where} to an agent tab`, matchOnDescription: true });
  if (!picked?.target) return;
  if (!picked.open) {
    void vscode.window.showWarningMessage(`${picked.target.agent.label} isn't running. Resume it from Agent View first.`);
    return;
  }
  try {
    await sendSelectionTo(picked.target, filePath, range, deps.agents);
  } catch (err) {
    void vscode.window.showErrorMessage(`Couldn't send to ${picked.target.agent.label}: ${(err as Error).message}`);
    return;
  }
  const savedNote = unsaved ? ' The file has unsaved changes; the agent reads the saved version.' : '';
  if (!picked.target.local) {
    void vscode.window.showInformationMessage(
      `Sent ${where} to ${picked.target.agent.label} in ${picked.target.agent.windowName}. Switch to that window to add your question.${savedNote}`,
    );
  } else if (savedNote) {
    void vscode.window.showInformationMessage(savedNote.trim());
  }
}
