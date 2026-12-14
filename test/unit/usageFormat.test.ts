import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCost, formatNumber, formatPercent, formatUsageRows } from '../../src/core/usageFormat';

test('usage formatting produces clean numbers, percentages, costs, and ordered rows', () => {
  assert.equal(formatNumber(12345), '12,345');
  assert.equal(formatPercent(4.25), '4.25%');
  assert.equal(formatPercent(24.56), '24.6%');
  assert.equal(formatCost(0.0042), '$0.0042');
  assert.equal(formatCost(1.234), '$1.23');

  const rows = formatUsageRows({
    model: 'claude-sonnet-4-6',
    inputTokens: 1500,
    outputTokens: 500,
    cachedTokens: 8000,
    cacheWriteTokens: 200,
    totalTokens: 10200,
    contextWindowSize: 200000,
    contextUsedTokens: 9700,
    contextUsedPercent: 4.85,
    turns: 3,
    costUsd: 0.032,
    source: 'session',
    updatedAt: 1000,
  });

  assert.deepEqual(
    rows.map((r) => [r.label, r.value]),
    [
      ['Model', 'claude-sonnet-4-6'],
      ['Total tokens', '10,200'],
      ['Input tokens', '1,500'],
      ['Output tokens', '500'],
      ['Cached input tokens', '8,000'],
      ['Cache write tokens', '200'],
      ['Context window usage', '9,700 / 200,000'],
      ['Context used', '4.85%'],
      ['Assistant turns', '3'],
      ['Estimated cost', '$0.03'],
      ['Data source', 'Saved session transcript'],
    ],
  );
});
