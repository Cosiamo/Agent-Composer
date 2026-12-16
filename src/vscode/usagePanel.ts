import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import type { AgentRecord, AgentUsage } from '../types';
import { STATUS_LABELS } from '../core/status';
import { formatNumber, formatPercent, formatUsageRows } from '../core/usageFormat';
import type { AgentManager } from './agents';
import { HARNESS_NAMES } from './harnesses';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Reusable WebviewPanel displaying token and context-window usage for an agent instance. */
export class UsagePanelManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private currentAgentId: string | undefined;

  constructor(private readonly agents: AgentManager) {}

  show(agent: AgentRecord, usage: AgentUsage | undefined, summary: string | undefined): void {
    this.currentAgentId = agent.id;
    const title = `Usage: ${summary ?? HARNESS_NAMES[agent.harness]}`;
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('agentComposer.usage', title, vscode.ViewColumn.Beside, {
        enableScripts: true,
        retainContextWhenHidden: false,
      });
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        this.currentAgentId = undefined;
      });
      this.panel.webview.onDidReceiveMessage((msg) => {
        if (msg?.type === 'refresh' && this.currentAgentId) {
          void this.refreshCurrent();
        }
      });
    } else {
      this.panel.title = title;
      this.panel.reveal(vscode.ViewColumn.Beside, false);
    }
    this.panel.webview.html = this.renderHtml(agent, usage, summary);
  }

  private async refreshCurrent(): Promise<void> {
    if (!this.panel || !this.currentAgentId) return;
    const agent = this.agents.getInspectable(this.currentAgentId);
    if (!agent) return;
    this.currentAgentId = agent.id;
    const usage = await this.agents.getUsage(agent.id);
    this.panel.webview.html = this.renderHtml(agent, usage, this.agents.summaryFor(agent));
  }

  private renderHtml(agent: AgentRecord, usage: AgentUsage | undefined, summary: string | undefined): string {
    const nonce = randomBytes(16).toString('base64');
    const csp = [
      "default-src 'none'",
      `style-src 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`,
      "object-src 'none'",
      "base-uri 'none'",
    ].join('; ');

    const heading = summary ?? HARNESS_NAMES[agent.harness];
    const open = this.agents.isOpen(agent.id);
    const statusLabel = STATUS_LABELS[open ? agent.status : 'stopped'];

    const meterHtml =
      usage?.contextUsedPercent !== undefined
        ? `<section class="meter-section" aria-labelledby="ctx-heading">
             <div class="meter-header">
               <h2 id="ctx-heading">Context Window</h2>
               <span>${escapeHtml(formatPercent(usage.contextUsedPercent))}${
                 usage.contextUsedTokens !== undefined && usage.contextWindowSize
                   ? ` (${escapeHtml(formatNumber(usage.contextUsedTokens))} / ${escapeHtml(formatNumber(usage.contextWindowSize))})`
                   : ''
               }</span>
             </div>
             <progress value="${Math.min(100, Math.max(0, usage.contextUsedPercent))}" max="100"></progress>
           </section>`
        : '';

    const bodyHtml = usage
      ? `${meterHtml}
         <table>
           <caption>Token and session usage for ${escapeHtml(heading)}</caption>
           <tbody>
             ${formatUsageRows(usage)
               .map(
                 (r) =>
                   `<tr><th scope="row">${escapeHtml(r.label)}</th><td>${escapeHtml(r.value)}</td></tr>`,
               )
               .join('')}
             ${
               agent.sessionId
                 ? `<tr><th scope="row">Session ID</th><td><code>${escapeHtml(agent.sessionId)}</code></td></tr>`
                 : ''
             }
           </tbody>
         </table>`
      : `<p class="empty">No usage data has been recorded for this agent yet. Usage appears after the agent completes a turn or reports live telemetry.</p>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <title>Usage — ${escapeHtml(heading)}</title>
  <style nonce="${nonce}">
    body {
      margin: 0;
      padding: 18px 20px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      line-height: 1.5;
    }
    header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 16px;
      border-bottom: 1px solid var(--vscode-panel-border);
      padding-bottom: 12px;
    }
    h1 {
      margin: 0 0 4px;
      font-size: 1.25em;
    }
    h2 {
      margin: 0;
      font-size: 1em;
    }
    .subtitle {
      margin: 0;
      color: var(--vscode-descriptionForeground);
    }
    button {
      font: inherit;
      padding: 5px 12px;
      min-block-size: 28px;
      border: 0;
      border-radius: 2px;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      cursor: pointer;
    }
    button:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button:focus-visible {
      outline: 2px solid var(--vscode-focusBorder);
      outline-offset: 2px;
    }
    .meter-section {
      margin-bottom: 18px;
    }
    .meter-header {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      margin-bottom: 6px;
    }
    progress {
      width: 100%;
      height: 10px;
      accent-color: var(--vscode-progressBar-background);
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    caption {
      text-align: left;
      font-weight: 600;
      margin-bottom: 8px;
      color: var(--vscode-descriptionForeground);
    }
    th, td {
      padding: 7px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
      text-align: left;
    }
    th {
      color: var(--vscode-descriptionForeground);
      font-weight: 500;
      width: 42%;
    }
    td {
      font-variant-numeric: tabular-nums;
    }
    code {
      font-family: var(--vscode-editor-font-family);
      font-size: 0.92em;
    }
    .empty {
      color: var(--vscode-descriptionForeground);
    }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(heading)}</h1>
      <p class="subtitle">${escapeHtml(HARNESS_NAMES[agent.harness])} · ${escapeHtml(agent.projectName)}${agent.branch ? ` · ${escapeHtml(agent.branch)}` : ''} · ${escapeHtml(statusLabel)}</p>
    </div>
    <button type="button" id="refresh-btn">Refresh</button>
  </header>
  <main>
    ${bodyHtml}
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('refresh-btn')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'refresh' });
    });
  </script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
