import * as vscode from 'vscode';
import type { AgentRecord, AgentUsage } from '../../types';
import type { AgentManager } from '../agents';
import { HARNESS_NAMES } from '../harnesses';
import { modalAsk, resolveAgentId, type Ask } from './context';

/** Gracefully exits (`/exit`) an open agent, keeping it grayed out in Agent View so it can be resumed. */
export async function closeAgentCommand(agents: AgentManager, arg?: unknown): Promise<boolean> {
  const id = await resolveAgentId(agents, arg, 'Agent to close (/exit)', (open) => open);
  if (!id) return false;
  await agents.closeGracefully(id);
  return true;
}

/** Resumes a closed or discovered agent inside VS Code, or focuses it if its terminal tab is already open. */
export async function resumeAgentCommand(
  agents: AgentManager,
  arg?: unknown,
  notify: (message: string) => Thenable<unknown> = (message) => vscode.window.showInformationMessage(message),
): Promise<boolean> {
  const id = await resolveAgentId(agents, arg, 'Agent to resume');
  if (!id) return false;
  const result = await agents.resume(id);
  if (!result) return false;
  if (result.previousBranchNotice) {
    void notify(result.previousBranchNotice);
  }
  return true;
}

/** Permanently hides a closed or discovered agent from the Agent View list (session files on disk are kept). */
export async function removeAgentCommand(agents: AgentManager, arg?: unknown, ask: Ask = modalAsk): Promise<boolean> {
  const id = await resolveAgentId(agents, arg, 'Closed agent to remove from list', (open) => !open);
  if (!id) return false;
  const record = agents.getInspectable(id);
  if (!record) return false;
  const title = agents.summaryFor(record) ?? HARNESS_NAMES[record.harness];
  const answer = await ask(
    `Remove "${title}" from the list?`,
    'This removes the entry from Agent View. Its underlying CLI session history on disk is not deleted.',
    'Remove',
  );
  if (answer !== 'Remove') return false;
  await agents.remove(id);
  return true;
}

/** Copies the latest assistant output from an agent instance to the clipboard. */
export async function copyAgentOutputCommand(
  agents: AgentManager,
  arg?: unknown,
  writeClipboard: (text: string) => Thenable<void> = (text) => vscode.env.clipboard.writeText(text),
): Promise<string | undefined> {
  const id = await resolveAgentId(agents, arg, 'Agent whose output to copy');
  if (!id) return undefined;
  const record = agents.getInspectable(id);
  if (!record) return undefined;
  const output = await agents.getOutput(id);
  if (!output) {
    void vscode.window.showInformationMessage(`No assistant output is available for ${record.label} yet.`);
    return undefined;
  }
  await writeClipboard(output);
  void vscode.window.showInformationMessage(`Copied latest output from ${agents.summaryFor(record) ?? record.label}.`);
  return output;
}

export type ShowUsageFn = (agent: AgentRecord, usage: AgentUsage | undefined, summary: string | undefined) => void;

/** Displays token and context window usage for an agent instance. */
export async function viewAgentUsageCommand(
  agents: AgentManager,
  showUsage: ShowUsageFn,
  arg?: unknown,
): Promise<AgentUsage | undefined> {
  const id = await resolveAgentId(agents, arg, 'Agent whose usage to view');
  if (!id) return undefined;
  const record = agents.getInspectable(id);
  if (!record) return undefined;
  const usage = await agents.getUsage(id);
  showUsage(record, usage, agents.summaryFor(record));
  return usage;
}
