import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

type GitPolicyModule = {
  classifyBranch(branch: string): { valid: boolean; kind: string; type?: string; line?: string; error?: string };
  validatePromotionFlow(baseRef: string, headRef: string): { errors: string[]; notices: string[] };
  validateCommitMessage(commit: { sha: string; parents: string[]; subject: string; body: string }): string[];
  validateChangedFiles(files: string[]): string[];
  validateReleaseVersion(input: {
    baseRef: string;
    headRef: string;
    headPackageJson?: { version?: string } | null;
    headLockJson?: { version?: string; packages?: Record<string, { version?: string }> } | null;
    basePackageJson?: { version?: string } | null;
  }): string[];
  needsCodeVerification(files: string[]): boolean;
};

const dynamicImport = new Function('u', 'return import(u)') as (url: string) => Promise<GitPolicyModule>;

async function loadPolicy(): Promise<GitPolicyModule> {
  const scriptPath = path.resolve(__dirname, '..', '..', '..', 'scripts', 'check-git-policy.mjs');
  return dynamicImport(pathToFileURL(scriptPath).href);
}

test('classifyBranch validates master, canary, MAJOR.MINOR release lines, and snake_case topic branches', async () => {
  const policy = await loadPolicy();

  assert.deepEqual(policy.classifyBranch('master'), { valid: true, kind: 'master' });
  assert.deepEqual(policy.classifyBranch('canary'), { valid: true, kind: 'canary' });
  assert.deepEqual(policy.classifyBranch('release/0.2'), { valid: true, kind: 'release', line: '0.2' });
  assert.deepEqual(policy.classifyBranch('release/1.10'), { valid: true, kind: 'release', line: '1.10' });
  assert.deepEqual(policy.classifyBranch('feature/agent_view_2'), { valid: true, kind: 'topic', type: 'feature' });
  assert.deepEqual(policy.classifyBranch('tooling/github_ci_and_policy'), {
    valid: true,
    kind: 'topic',
    type: 'tooling',
  });
  assert.deepEqual(policy.classifyBranch('hotfix/startup_crash'), { valid: true, kind: 'topic', type: 'hotfix' });

  for (const bad of [
    'main',
    'feature/BadCase',
    'feature/kebab-case',
    'release/v0.2',
    'release/0.2.0',
    'release/v0.2.0',
    'release/0',
    'misc/foo',
  ]) {
    assert.equal(policy.classifyBranch(bad).valid, false, `Expected '${bad}' to be rejected`);
  }
});

test('validatePromotionFlow enforces topic -> canary -> release/* -> master and back-merges', async () => {
  const policy = await loadPolicy();

  // Allowed flows
  assert.deepEqual(policy.validatePromotionFlow('canary', 'feature/new_panel').errors, []);
  assert.deepEqual(policy.validatePromotionFlow('canary', 'tooling/github_ci').errors, []);
  assert.deepEqual(policy.validatePromotionFlow('canary', 'master').errors, []);
  assert.equal(policy.validatePromotionFlow('canary', 'master').notices.length, 1);
  assert.deepEqual(policy.validatePromotionFlow('canary', 'release/0.2').errors, []);

  assert.deepEqual(policy.validatePromotionFlow('release/0.2', 'canary').errors, []);
  assert.deepEqual(policy.validatePromotionFlow('release/0.2', 'chore/bump_version_0_2_0').errors, []);
  assert.deepEqual(policy.validatePromotionFlow('release/0.2', 'fix/flaky_test').errors, []);
  assert.deepEqual(policy.validatePromotionFlow('release/0.2', 'master').errors, []);

  assert.deepEqual(policy.validatePromotionFlow('master', 'release/0.2').errors, []);
  assert.equal(policy.validatePromotionFlow('master', 'release/0.2').notices.length, 1);
  assert.deepEqual(policy.validatePromotionFlow('master', 'hotfix/crash_fix').errors, []);

  // Disallowed flows
  assert.ok(policy.validatePromotionFlow('master', 'canary').errors.length > 0);
  assert.ok(policy.validatePromotionFlow('master', 'feature/direct_skip').errors.length > 0);
  assert.ok(policy.validatePromotionFlow('master', 'fix/not_a_hotfix').errors.length > 0);
  assert.ok(policy.validatePromotionFlow('master', 'release/0.2.0').errors.length > 0);
  assert.ok(policy.validatePromotionFlow('release/0.2', 'feature/late_scope').errors.length > 0);
  assert.ok(policy.validatePromotionFlow('canary', 'hotfix/urgent_fix').errors.length > 0);
});

test('validateCommitMessage checks subject length, trailing period, body, and exempts merges', async () => {
  const policy = await loadPolicy();

  assert.deepEqual(
    policy.validateCommitMessage({
      sha: '1234567890',
      parents: ['aaaaaaa'],
      subject: 'Adds GitHub Actions workflows for CI and Git policy',
      body: 'Automates branch flow checks and test verification on pull requests.',
    }),
    [],
  );

  // Merge commit exempt
  assert.deepEqual(
    policy.validateCommitMessage({
      sha: '1234567890',
      parents: ['aaaaaaa', 'bbbbbbb'],
      subject: "Merge branch 'release/0.1' into master",
      body: '',
    }),
    [],
  );

  // Trailing period rejected
  assert.ok(
    policy.validateCommitMessage({
      sha: '1234567890',
      parents: ['aaaaaaa'],
      subject: 'Adds workflow.',
      body: 'Details here.',
    }).length > 0,
  );

  // Missing body rejected
  assert.ok(
    policy.validateCommitMessage({
      sha: '1234567890',
      parents: ['aaaaaaa'],
      subject: 'Adds workflow',
      body: '   ',
    }).length > 0,
  );

  // Too-long subject rejected
  assert.ok(
    policy.validateCommitMessage({
      sha: '1234567890',
      parents: ['aaaaaaa'],
      subject: 'A'.repeat(73),
      body: 'Details here.',
    }).length > 0,
  );
});

test('validateChangedFiles rejects generated artifacts and needsCodeVerification skips docs-only PRs', async () => {
  const policy = await loadPolicy();

  assert.deepEqual(policy.validateChangedFiles(['src/extension.ts', '.github/workflows/ci.yml']), []);
  assert.ok(policy.validateChangedFiles(['dist/extension.js']).length > 0);
  assert.ok(policy.validateChangedFiles(['out/test/unit/git.test.js']).length > 0);
  assert.ok(policy.validateChangedFiles(['agent-composer-0.1.0.vsix']).length > 0);
  assert.ok(policy.validateChangedFiles(['.vscode-test/cache.bin']).length > 0);

  assert.equal(policy.needsCodeVerification([]), false);
  assert.equal(policy.needsCodeVerification(['README.md', '.agents/rules/git.md', 'docs/design.md']), false);
  assert.equal(policy.needsCodeVerification(['README.md', 'src/types.ts']), true);
  assert.equal(policy.needsCodeVerification(['.github/workflows/ci.yml']), true);
});

test('validateReleaseVersion ensures release/* and hotfix/* versions match rules', async () => {
  const policy = await loadPolicy();

  // Initial minor release on release/0.2 -> master (0.1.1 -> 0.2.0)
  assert.deepEqual(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.2',
      basePackageJson: { version: '0.1.1' },
      headPackageJson: { version: '0.2.0' },
      headLockJson: { version: '0.2.0', packages: { '': { version: '0.2.0' } } },
    }),
    [],
  );

  // Active-line patch release on release/0.2 -> master (0.2.0 -> 0.2.1)
  assert.deepEqual(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.2',
      basePackageJson: { version: '0.2.0' },
      headPackageJson: { version: '0.2.1' },
      headLockJson: { version: '0.2.1', packages: { '': { version: '0.2.1' } } },
    }),
    [],
  );

  // Rejects version outside the release/<MAJOR>.<MINOR>.* line
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.2',
      basePackageJson: { version: '0.1.1' },
      headPackageJson: { version: '0.3.0' },
      headLockJson: { version: '0.3.0', packages: { '': { version: '0.3.0' } } },
    }).length > 0,
  );

  // Rejects equal version (must strictly bump above master)
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.2',
      basePackageJson: { version: '0.2.0' },
      headPackageJson: { version: '0.2.0' },
      headLockJson: { version: '0.2.0', packages: { '': { version: '0.2.0' } } },
    }).length > 0,
  );

  // Rejects older maintenance line targeting a newer master
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.1',
      basePackageJson: { version: '0.2.0' },
      headPackageJson: { version: '0.1.2' },
      headLockJson: { version: '0.1.2', packages: { '': { version: '0.1.2' } } },
    }).length > 0,
  );

  // Rejects mismatched package-lock.json top-level version
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.2',
      basePackageJson: { version: '0.1.1' },
      headPackageJson: { version: '0.2.0' },
      headLockJson: { version: '0.1.1', packages: { '': { version: '0.2.0' } } },
    }).length > 0,
  );

  // Rejects mismatched package-lock.json packages[""].version
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.2',
      basePackageJson: { version: '0.1.1' },
      headPackageJson: { version: '0.2.0' },
      headLockJson: { version: '0.2.0', packages: { '': { version: '0.1.1' } } },
    }).length > 0,
  );

  // Rejects missing or non-SemVer package.json version
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'release/0.2',
      basePackageJson: { version: '0.1.1' },
      headPackageJson: { version: '0.2' },
    }).length > 0,
  );

  // Hotfix valid bump
  assert.deepEqual(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'hotfix/patch_bug',
      basePackageJson: { version: '0.1.0' },
      headPackageJson: { version: '0.1.1' },
      headLockJson: { version: '0.1.1' },
    }),
    [],
  );

  // Hotfix unbumped version rejected
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'hotfix/patch_bug',
      basePackageJson: { version: '0.1.0' },
      headPackageJson: { version: '0.1.0' },
    }).length > 0,
  );

  // Hotfix mismatched packages[""].version rejected
  assert.ok(
    policy.validateReleaseVersion({
      baseRef: 'master',
      headRef: 'hotfix/patch_bug',
      basePackageJson: { version: '0.1.0' },
      headPackageJson: { version: '0.1.1' },
      headLockJson: { version: '0.1.1', packages: { '': { version: '0.1.0' } } },
    }).length > 0,
  );
});
