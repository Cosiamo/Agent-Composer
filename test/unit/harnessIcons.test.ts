import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { HARNESS_ICON_DIR, harnessIconFile } from '../../src/core/harnessIcons';
import type { AgentStatus, HarnessId } from '../../src/types';

test('every harness status icon exists for light and dark themes', () => {
  const root = path.resolve(__dirname, '..', '..', '..');
  const harnesses: HarnessId[] = ['claude', 'codex', 'antigravity'];
  const statuses: AgentStatus[] = ['starting', 'idle', 'working', 'needs-you', 'done', 'running', 'stopped'];
  for (const h of harnesses) {
    for (const s of statuses) {
      for (const t of ['light', 'dark'] as const) {
        const file = path.join(root, HARNESS_ICON_DIR, harnessIconFile(h, s, t));
        assert.ok(fs.existsSync(file), `missing icon ${file}`);
      }
    }
  }
});
