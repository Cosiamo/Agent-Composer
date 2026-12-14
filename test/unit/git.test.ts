import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  addWorktree,
  branchSlug,
  checkoutBranchFolder,
  currentBranch,
  defaultBranch,
  defaultWorktreePath,
  detachWorktree,
  isDirty,
  listAllBranches,
  listBranches,
  listWorktrees,
  removeWorktreeRobust,
  repoInfo,
  showFile,
  switchBranch,
  uncommittedChangedFiles,
  uncommittedDiffStats,
} from '../../src/core/git';
import { samePath } from '../../src/core/paths';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function makeRepo(): { dir: string; repo: string } {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-git-')));
  const repo = path.join(dir, 'sample');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'master');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'line 1\nline 2\nline 3\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  return { dir, repo };
}

test('listAllBranches returns all local and all remote branches, including overlapping names', async () => {
  const { dir, repo } = makeRepo();
  const masterSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/master', masterSha);
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master');

  git(repo, 'checkout', '-b', 'feature/remote-only');
  fs.writeFileSync(path.join(repo, 'r.txt'), 'remote\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'remote only');
  const remoteSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/feature/remote-only', remoteSha);
  git(repo, 'checkout', 'master');
  git(repo, 'branch', '-D', 'feature/remote-only');
  git(repo, 'branch', 'feature/local-only');

  const all = await listAllBranches(repo);
  assert.deepEqual(all.local.map((b) => b.name).sort(), ['feature/local-only', 'master']);
  assert.deepEqual(all.remote.map((b) => b.remoteRef).sort(), ['origin/feature/remote-only', 'origin/master']);

  const deduped = await listBranches(repo);
  assert.deepEqual(deduped.map((b) => b.name).sort(), ['feature/local-only', 'feature/remote-only', 'master']);

  assert.equal(await defaultBranch(repo), 'master');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('switchBranch checks out local, remote-tracking, and new branches safely', async () => {
  const { dir, repo } = makeRepo();
  git(repo, 'remote', 'add', 'origin', 'https://example.invalid/sample.git');
  const masterSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/master', masterSha);

  git(repo, 'checkout', '-b', 'feature/api');
  fs.writeFileSync(path.join(repo, 'api.txt'), 'v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'api');
  const apiSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/feature/api', apiSha);
  git(repo, 'checkout', 'master');
  git(repo, 'branch', '-D', 'feature/api');

  // Checkout remote branch creates local tracking branch
  await switchBranch(repo, { branch: 'feature/api', remoteRef: 'origin/feature/api' });
  assert.equal(await currentBranch(repo), 'feature/api');

  // Create and switch to new branch
  await switchBranch(repo, { branch: 'feature/next', newBranch: true, base: 'master' });
  assert.equal(await currentBranch(repo), 'feature/next');

  // Switch back to local master
  await switchBranch(repo, { branch: 'master' });
  assert.equal(await currentBranch(repo), 'master');

  // Rejects switching to a branch checked out in a worktree
  const wtPath = defaultWorktreePath(repo, 'feature/api');
  const wt = await addWorktree(repo, { branch: 'feature/api', path: wtPath });
  assert.equal(wt.created, true);
  await assert.rejects(() => switchBranch(repo, { branch: 'feature/api' }), /already checked out/i);

  // checkoutBranchFolder returns the worktree path directly
  const folder = await checkoutBranchFolder(repo, 'feature/api');
  assert.ok(samePath(folder, wtPath));

  // Detach and remove worktree
  await detachWorktree(repo, wtPath, 'feature/api');
  assert.equal(await currentBranch(wtPath), undefined);
  await removeWorktreeRobust(repo, wtPath, false);
  assert.equal(fs.existsSync(wtPath), false);
  assert.equal((await listWorktrees(repo)).length, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('uncommittedDiffStats and uncommittedChangedFiles count staged, unstaged, deleted, and untracked changes', async () => {
  const { dir, repo } = makeRepo();

  // Clean repo
  assert.deepEqual(await uncommittedDiffStats(repo), { added: 0, removed: 0, files: 0, dirty: false });
  assert.deepEqual(await uncommittedChangedFiles(repo), []);
  assert.equal(await isDirty(repo), false);

  // Modify tracked file: remove 1 line, add 2 lines
  fs.writeFileSync(path.join(repo, 'a.txt'), 'line 1\nline 2 edited\nline 3\nline 4\n');
  // Add untracked text file with 3 lines
  fs.writeFileSync(path.join(repo, 'new.txt'), 'u1\nu2\nu3\n');
  // Add untracked binary file (should count as file, 0 text lines)
  fs.writeFileSync(path.join(repo, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  const stats = await uncommittedDiffStats(repo);
  assert.equal(stats.dirty, true);
  assert.equal(stats.files, 3);
  assert.equal(stats.added, 5); // 2 in a.txt + 3 in new.txt
  assert.equal(stats.removed, 1); // 1 in a.txt
  assert.equal(await isDirty(repo), true);

  const files = await uncommittedChangedFiles(repo);
  assert.deepEqual(
    files.map((f) => [f.status, f.path]),
    [
      ['M', 'a.txt'],
      ['A', 'img.bin'],
      ['A', 'new.txt'],
    ],
  );
  assert.equal(await showFile(repo, 'HEAD', 'a.txt'), 'line 1\nline 2\nline 3\n');

  // Stage a.txt and verify diff vs HEAD stays consistent (no double counting)
  git(repo, 'add', 'a.txt');
  const afterStage = await uncommittedDiffStats(repo);
  assert.equal(afterStage.added, 5);
  assert.equal(afterStage.removed, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('uncommittedDiffStats handles unborn HEAD repositories cleanly', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-unborn-')));
  git(dir, 'init', '-b', 'master');
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'a\nb\n');
  const stats = await uncommittedDiffStats(dir);
  assert.deepEqual(stats, { added: 2, removed: 0, files: 1, dirty: true });
  const files = await uncommittedChangedFiles(dir);
  assert.deepEqual(files, [{ status: 'A', path: 'hello.txt' }]);
  const info = await repoInfo(dir);
  assert.equal(info?.branch, 'master');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('branchSlug and defaultWorktreePath sanitize slashes and support override folder', () => {
  assert.equal(branchSlug('feature/my change'), 'feature-my-change');
  assert.equal(defaultWorktreePath('/work/app', 'feature/x'), path.join('/work', 'app.worktrees', 'feature-x'));
  assert.equal(defaultWorktreePath('/work/app', 'feature/x', '/wt'), path.join('/wt', 'app', 'feature-x'));
});
