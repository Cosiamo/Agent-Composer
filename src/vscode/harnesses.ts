import * as fs from 'fs';
import * as vscode from 'vscode';
import type { HarnessId } from '../types';
import { antigravityExecutable, claudeExecutable, codexExecutable } from '../core/harnessPaths';

export const HARNESS_NAMES: Record<HarnessId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export const HARNESS_SHORT: Record<HarnessId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export const HARNESS_EXTENSIONS: Record<HarnessId, string> = {
  claude: 'anthropic.claude-code',
  codex: 'openai.chatgpt',
  antigravity: 'google.google-antigravity',
};

export const HARNESS_DESCRIPTIONS: Record<HarnessId, string> = {
  claude: `from the ${HARNESS_EXTENSIONS.claude} extension`,
  codex: `from the ${HARNESS_EXTENSIONS.codex} extension`,
  antigravity: 'from the Antigravity CLI (agy)',
};

const PATH_SETTINGS: Record<HarnessId, string> = {
  claude: 'claudePath',
  codex: 'codexPath',
  antigravity: 'antigravityPath',
};

export function missingHarnessMessage(id: HarnessId): string {
  if (id === 'antigravity') {
    return (
      `Antigravity isn't available. Install the Antigravity CLI (agy) or the "${HARNESS_EXTENSIONS.antigravity}" ` +
      `extension, or set agentComposer.${PATH_SETTINGS.antigravity}.`
    );
  }
  return (
    `${HARNESS_NAMES[id]} isn't available. Install the "${HARNESS_EXTENSIONS[id]}" extension, ` +
    `or set agentComposer.${PATH_SETTINGS[id]}.`
  );
}

/** Resolves the CLI executable for a harness fresh each time so updates are picked up. */
export function resolveHarness(id: HarnessId): string | undefined {
  const override = vscode.workspace.getConfiguration('agentComposer').get<string>(PATH_SETTINGS[id])?.trim();
  if (override) return fs.existsSync(override) ? override : undefined;
  if (id === 'antigravity') return antigravityExecutable(process.platform, process.env);
  const ext = vscode.extensions.getExtension(HARNESS_EXTENSIONS[id]);
  if (!ext) return undefined;
  return id === 'claude'
    ? claudeExecutable(ext.extensionPath, process.platform)
    : codexExecutable(ext.extensionPath, process.platform, process.arch);
}

export function installedHarnesses(): HarnessId[] {
  return (['claude', 'codex', 'antigravity'] as HarnessId[]).filter((id) => resolveHarness(id) !== undefined);
}
