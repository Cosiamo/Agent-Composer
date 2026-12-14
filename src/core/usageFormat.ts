import type { AgentUsage } from '../types';

export interface UsageRow {
  label: string;
  value: string;
}

export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatPercent(pct: number): string {
  return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`;
}

export function formatCost(usd: number): string {
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** Formats an AgentUsage object into ordered label/value rows for the Usage panel table. */
export function formatUsageRows(usage: AgentUsage): UsageRow[] {
  const rows: UsageRow[] = [];
  if (usage.model) rows.push({ label: 'Model', value: usage.model });
  if (usage.totalTokens !== undefined) rows.push({ label: 'Total tokens', value: formatNumber(usage.totalTokens) });
  if (usage.inputTokens !== undefined) rows.push({ label: 'Input tokens', value: formatNumber(usage.inputTokens) });
  if (usage.outputTokens !== undefined) rows.push({ label: 'Output tokens', value: formatNumber(usage.outputTokens) });
  if (usage.cachedTokens !== undefined) rows.push({ label: 'Cached input tokens', value: formatNumber(usage.cachedTokens) });
  if (usage.cacheWriteTokens !== undefined) rows.push({ label: 'Cache write tokens', value: formatNumber(usage.cacheWriteTokens) });
  if (usage.reasoningTokens !== undefined) rows.push({ label: 'Reasoning tokens', value: formatNumber(usage.reasoningTokens) });
  if (usage.contextUsedTokens !== undefined) {
    const val = usage.contextWindowSize
      ? `${formatNumber(usage.contextUsedTokens)} / ${formatNumber(usage.contextWindowSize)}`
      : formatNumber(usage.contextUsedTokens);
    rows.push({ label: 'Context window usage', value: val });
  } else if (usage.contextWindowSize !== undefined) {
    rows.push({ label: 'Context window size', value: formatNumber(usage.contextWindowSize) });
  }
  if (usage.contextUsedPercent !== undefined) {
    rows.push({ label: 'Context used', value: formatPercent(usage.contextUsedPercent) });
  }
  if (usage.turns !== undefined) rows.push({ label: 'Assistant turns', value: formatNumber(usage.turns) });
  if (usage.costUsd !== undefined) rows.push({ label: 'Estimated cost', value: formatCost(usage.costUsd) });
  rows.push({ label: 'Data source', value: usage.source === 'live' ? 'Live harness telemetry' : 'Saved session transcript' });
  return rows;
}
