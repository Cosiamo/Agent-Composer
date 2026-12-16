import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  addWorktree,
  applyStash,
  branchSlug,
  checkoutBranchFolder,
  commitChanges,
  createBranchAtCommit,
  currentBranch,
  defaultBranch,
  defaultWorktreePath,
  detachWorktree,
  discardWorkingChanges,
  dropStash,
  fetchRemotes,
  getCommitDetails,
  getPushStatus,
  isDirty,
  listAllBranches,
  listBranches,
  listCommitLog,
  listStashes,
  listWorkingChanges,
  listWorktrees,
  parsePorcelainStatusZ,
  popStash,
  pullRemoteBranch,
  pushCurrentBranch,
  removeWorktreeRobust,
  repoInfo,
  showFile,
  stageAll,
  stageFiles,
  stashChanges,
  switchBranch,
  uncommittedChangedFiles,
  uncommittedDiffStats,
  unstageAll,
  unstageFiles,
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

test('pullRemoteBranch fetches then pulls across new tracking, checked-out, worktree, non-checked-out, ahead, and diverged branches', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pull-')));
  const bare = path.join(dir, 'origin.git');
  const pusher = path.join(dir, 'pusher');
  const local = path.join(dir, 'local');

  try {
    fs.mkdirSync(bare, { recursive: true });
    git(bare, 'init', '--bare', '-b', 'master');

    // Seed initial commit on bare origin via pusher
    fs.mkdirSync(pusher, { recursive: true });
    git(pusher, 'init', '-b', 'master');
    git(pusher, 'config', 'user.email', 'test@example.com');
    git(pusher, 'config', 'user.name', 'Test');
    git(pusher, 'config', 'commit.gpgsign', 'false');
    git(pusher, 'remote', 'add', 'origin', bare);
    fs.writeFileSync(path.join(pusher, 'app.txt'), 'v1\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'init');
    git(pusher, 'push', '-u', 'origin', 'master');

    // Clone into local
    execFileSync('git', ['clone', bare, local], { encoding: 'utf8' });
    git(local, 'config', 'user.email', 'test@example.com');
    git(local, 'config', 'user.name', 'Test');
    git(local, 'config', 'commit.gpgsign', 'false');

    // Pusher creates feature/remote-sync and pushes v1, local fetches so it sees the remote branch
    git(pusher, 'checkout', '-b', 'feature/remote-sync');
    fs.writeFileSync(path.join(pusher, 'sync.txt'), 'sync-1\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'sync 1');
    git(pusher, 'push', '-u', 'origin', 'feature/remote-sync');
    git(local, 'fetch', 'origin');

    // Pusher pushes sync-2 before local pulls — pullRemoteBranch must fetch FIRST!
    fs.writeFileSync(path.join(pusher, 'sync.txt'), 'sync-2\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'sync 2');
    git(pusher, 'push', 'origin', 'feature/remote-sync');
    const sync2Sha = git(pusher, 'rev-parse', 'HEAD');

    // 1. Remote-only branch: fetches sync-2 and creates local tracking branch without switching HEAD
    const created = await pullRemoteBranch(local, {
      branch: 'feature/remote-sync',
      remoteRef: 'origin/feature/remote-sync',
      remoteName: 'origin',
    });
    assert.equal(created.status, 'created');
    assert.equal(await currentBranch(local), 'master');
    assert.equal(git(local, 'rev-parse', 'refs/heads/feature/remote-sync'), sync2Sha);

    // 2. Checked-out main branch: fetches and pulls new commit into working tree
    git(pusher, 'checkout', 'master');
    fs.writeFileSync(path.join(pusher, 'app.txt'), 'v2\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'master v2');
    git(pusher, 'push', 'origin', 'master');
    const masterV2Sha = git(pusher, 'rev-parse', 'HEAD');

    const pulledMain = await pullRemoteBranch(local, {
      branch: 'master',
      remoteRef: 'origin/master',
    });
    assert.equal(pulledMain.status, 'pulled');
    assert.equal(git(local, 'rev-parse', 'HEAD'), masterV2Sha);
    assert.equal(fs.readFileSync(path.join(local, 'app.txt'), 'utf8').trim(), 'v2');

    const upToDate = await pullRemoteBranch(local, {
      branch: 'master',
      remoteRef: 'origin/master',
    });
    assert.equal(upToDate.status, 'up-to-date');

    // 3. Existing non-checked-out local branch: fetches and fast-forwards without switching HEAD
    git(pusher, 'checkout', 'feature/remote-sync');
    fs.writeFileSync(path.join(pusher, 'sync.txt'), 'sync-3\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'sync 3');
    git(pusher, 'push', 'origin', 'feature/remote-sync');
    const sync3Sha = git(pusher, 'rev-parse', 'HEAD');

    const ffUnchecked = await pullRemoteBranch(local, {
      branch: 'feature/remote-sync',
      remoteRef: 'origin/feature/remote-sync',
    });
    assert.equal(ffUnchecked.status, 'pulled');
    assert.equal(await currentBranch(local), 'master');
    assert.equal(git(local, 'rev-parse', 'refs/heads/feature/remote-sync'), sync3Sha);

    // 4. Branch checked out in a linked worktree: pulls into that worktree folder
    const wtPath = defaultWorktreePath(local, 'feature/remote-sync');
    await addWorktree(local, { branch: 'feature/remote-sync', path: wtPath });
    fs.writeFileSync(path.join(pusher, 'sync.txt'), 'sync-4\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'sync 4');
    git(pusher, 'push', 'origin', 'feature/remote-sync');
    const sync4Sha = git(pusher, 'rev-parse', 'HEAD');

    const pulledWt = await pullRemoteBranch(local, {
      branch: 'feature/remote-sync',
      remoteRef: 'origin/feature/remote-sync',
    });
    assert.equal(pulledWt.status, 'pulled');
    assert.equal(git(wtPath, 'rev-parse', 'HEAD'), sync4Sha);
    assert.equal(fs.readFileSync(path.join(wtPath, 'sync.txt'), 'utf8').trim(), 'sync-4');

    // 5. Ahead and diverged non-checked-out branch are handled safely
    await removeWorktreeRobust(local, wtPath, false);
    git(local, 'checkout', 'feature/remote-sync');
    fs.writeFileSync(path.join(local, 'local-only.txt'), 'mine\n');
    git(local, 'add', '.');
    git(local, 'commit', '-m', 'local ahead');
    git(local, 'checkout', 'master');

    const ahead = await pullRemoteBranch(local, {
      branch: 'feature/remote-sync',
      remoteRef: 'origin/feature/remote-sync',
    });
    assert.equal(ahead.status, 'ahead');

    fs.writeFileSync(path.join(pusher, 'sync.txt'), 'sync-5\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'sync 5 diverged');
    git(pusher, 'push', 'origin', 'feature/remote-sync');

    await assert.rejects(
      () =>
        pullRemoteBranch(local, {
          branch: 'feature/remote-sync',
          remoteRef: 'origin/feature/remote-sync',
        }),
      /diverged/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('fetchRemotes updates remote refs and listAllBranches computes behindCount for out-of-sync matching branches', async () => {
  const { dir: soloDir, repo: soloRepo } = makeRepo();
  try {
    // Repo with no configured remotes returns empty list without failing
    assert.deepEqual(await fetchRemotes(soloRepo), { remotes: [] });
  } finally {
    fs.rmSync(soloDir, { recursive: true, force: true });
  }

  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-fetch-')));
  const bare = path.join(dir, 'origin.git');
  const pusher = path.join(dir, 'pusher');
  const local = path.join(dir, 'local');

  try {
    fs.mkdirSync(bare, { recursive: true });
    git(bare, 'init', '--bare', '-b', 'master');

    fs.mkdirSync(pusher, { recursive: true });
    git(pusher, 'init', '-b', 'master');
    git(pusher, 'config', 'user.email', 'test@example.com');
    git(pusher, 'config', 'user.name', 'Test');
    git(pusher, 'config', 'commit.gpgsign', 'false');
    git(pusher, 'remote', 'add', 'origin', bare);
    fs.writeFileSync(path.join(pusher, 'a.txt'), 'v1\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'init');
    git(pusher, 'push', '-u', 'origin', 'master');

    execFileSync('git', ['clone', bare, local], { encoding: 'utf8' });
    git(local, 'config', 'user.email', 'test@example.com');
    git(local, 'config', 'user.name', 'Test');
    git(local, 'config', 'commit.gpgsign', 'false');

    // Initially in sync: behindCount is omitted
    let branches = await listAllBranches(local);
    assert.equal(branches.local.find((b) => b.name === 'master')?.behindCount, undefined);
    assert.equal(branches.remote.find((b) => b.remoteRef === 'origin/master')?.behindCount, undefined);

    // Pusher pushes 2 commits on master and creates a remote-only branch
    fs.writeFileSync(path.join(pusher, 'a.txt'), 'v2\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'master 2');
    fs.writeFileSync(path.join(pusher, 'a.txt'), 'v3\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'master 3');
    git(pusher, 'push', 'origin', 'master');

    git(pusher, 'checkout', '-b', 'feature/remote-only');
    fs.writeFileSync(path.join(pusher, 'r.txt'), 'only remote\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-m', 'remote only');
    git(pusher, 'push', 'origin', 'feature/remote-only');

    // Before fetch, local still reports in sync
    branches = await listAllBranches(local);
    assert.equal(branches.remote.find((b) => b.remoteRef === 'origin/master')?.behindCount, undefined);

    // fetchRemotes fetches all remotes and exposes behindCount = 2 on matching local & remote branches
    const fetchedAll = await fetchRemotes(local);
    assert.deepEqual(fetchedAll, { remotes: ['origin'] });

    branches = await listAllBranches(local);
    const localMaster = branches.local.find((b) => b.name === 'master');
    assert.equal(localMaster?.behindCount, 2);
    assert.equal(localMaster?.behindRemoteRef, 'origin/master');
    assert.equal(localMaster?.behindRemoteName, 'origin');
    assert.equal(branches.remote.find((b) => b.remoteRef === 'origin/master')?.behindCount, 2);
    assert.equal(
      branches.remote.find((b) => b.remoteRef === 'origin/feature/remote-only')?.behindCount,
      undefined,
      'Remote-only branch without a matching local branch has no behindCount',
    );

    // Local branch tracking a differently-named remote upstream reports its upstream ref and pulls cleanly
    git(local, 'branch', '--track', 'local-alias', 'origin/master');
    git(local, 'update-ref', 'refs/heads/local-alias', git(local, 'rev-parse', 'refs/heads/master'));
    branches = await listAllBranches(local);
    const alias = branches.local.find((b) => b.name === 'local-alias');
    assert.equal(alias?.behindCount, 2);
    assert.equal(alias?.behindRemoteRef, 'origin/master');
    assert.equal(alias?.behindRemoteName, 'origin');
    const pulledAlias = await pullRemoteBranch(local, {
      branch: 'local-alias',
      remoteRef: alias!.behindRemoteRef!,
      remoteName: alias!.behindRemoteName,
    });
    assert.equal(pulledAlias.status, 'pulled');
    branches = await listAllBranches(local);
    assert.equal(branches.local.find((b) => b.name === 'local-alias')?.behindCount, undefined);
    git(local, 'branch', '-D', 'local-alias');

    // Single-remote fetch succeeds and unknown remote rejects cleanly
    assert.deepEqual(await fetchRemotes(local, 'origin'), { remotes: ['origin'] });
    await assert.rejects(() => fetchRemotes(local, 'missing-remote'), /not configured/i);

    // Pull clears behindCount back to undefined
    await pullRemoteBranch(local, { branch: 'master', remoteRef: 'origin/master' });
    branches = await listAllBranches(local);
    assert.equal(branches.local.find((b) => b.name === 'master')?.behindCount, undefined);
    assert.equal(branches.remote.find((b) => b.remoteRef === 'origin/master')?.behindCount, undefined);

    // Local strictly ahead of remote has behindCount = undefined
    fs.writeFileSync(path.join(local, 'local-only.txt'), 'ahead\n');
    git(local, 'add', '.');
    git(local, 'commit', '-m', 'local ahead');
    branches = await listAllBranches(local);
    assert.equal(branches.local.find((b) => b.name === 'master')?.behindCount, undefined);
    assert.equal(branches.remote.find((b) => b.remoteRef === 'origin/master')?.behindCount, undefined);

    // Diverged branch (1 ahead locally, 3 behind remote) reports behindCount = 3
    git(pusher, 'checkout', 'master');
    for (let i = 4; i <= 6; i++) {
      fs.writeFileSync(path.join(pusher, 'a.txt'), `v${i}\n`);
      git(pusher, 'add', '.');
      git(pusher, 'commit', '-m', `master ${i}`);
    }
    git(pusher, 'push', 'origin', 'master');
    await fetchRemotes(local, 'origin');

    branches = await listAllBranches(local);
    assert.equal(branches.local.find((b) => b.name === 'master')?.behindCount, 3);
    assert.equal(branches.remote.find((b) => b.remoteRef === 'origin/master')?.behindCount, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('listCommitLog, getCommitDetails, and createBranchAtCommit inspect commits, merges, refs, and worktrees', async () => {
  // Unborn HEAD repository returns empty commit log cleanly
  const unbornDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-log-unborn-')));
  try {
    git(unbornDir, 'init', '-b', 'master');
    assert.deepEqual(await listCommitLog(unbornDir), { commits: [], hasMore: false });
  } finally {
    fs.rmSync(unbornDir, { recursive: true, force: true });
  }

  const { dir, repo } = makeRepo();
  try {
    const rootSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', 'v0.1.0');

    // Create feature branch with a multi-line message + new file + rename, then merge into master
    git(repo, 'checkout', '-b', 'feature/graph');
    fs.writeFileSync(path.join(repo, 'feat.txt'), 'f1\nf2\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'Add graph feature', '-m', 'Detailed body line 1\nDetailed body line 2');
    const featSha = git(repo, 'rev-parse', 'HEAD');

    git(repo, 'checkout', 'master');
    fs.writeFileSync(path.join(repo, 'main.txt'), 'm1\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'Mainline commit');
    git(repo, 'merge', '--no-ff', 'feature/graph', '-m', 'Merge feature/graph into master');
    const mergeSha = git(repo, 'rev-parse', 'HEAD');

    // Also add an unmerged side branch checked out in a linked worktree + a remote ref
    git(repo, 'branch', 'feature/wt-branch', rootSha);
    const wtPath = defaultWorktreePath(repo, 'feature/wt-branch');
    await addWorktree(repo, { branch: 'feature/wt-branch', path: wtPath });
    fs.writeFileSync(path.join(wtPath, 'wt.txt'), 'worktree\n');
    git(wtPath, 'add', '.');
    git(wtPath, 'commit', '-m', 'Worktree side commit');
    const wtSha = git(wtPath, 'rev-parse', 'HEAD');

    git(repo, 'update-ref', 'refs/remotes/origin/master', mergeSha);
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master');

    // All branches scope includes merge, feature, mainline, worktree branch, and root
    const allPage = await listCommitLog(repo, { scope: 'all', limit: 20 });
    assert.equal(allPage.hasMore, false);
    assert.equal(allPage.commits.length, 5);
    const mergeEntry = allPage.commits.find((c) => c.hash === mergeSha)!;
    assert.equal(mergeEntry.parents.length, 2);
    assert.ok(mergeEntry.refs.some((r) => r.kind === 'local' && r.name === 'master' && r.isHead));
    assert.ok(mergeEntry.refs.some((r) => r.kind === 'remote' && r.name === 'origin/master'));
    assert.ok(!mergeEntry.refs.some((r) => r.name.endsWith('/HEAD')), 'Skips origin/HEAD alias');

    const wtEntry = allPage.commits.find((c) => c.hash === wtSha)!;
    assert.ok(wtEntry.refs.some((r) => r.kind === 'local' && r.name === 'feature/wt-branch' && r.isWorktree));

    const rootEntry = allPage.commits.find((c) => c.hash === rootSha)!;
    assert.ok(rootEntry.refs.some((r) => r.kind === 'tag' && r.name === 'v0.1.0'));

    // Current scope excludes the unmerged worktree branch commit
    const currentPage = await listCommitLog(repo, { scope: 'current', limit: 20 });
    assert.equal(currentPage.commits.length, 4);
    assert.ok(!currentPage.commits.some((c) => c.hash === wtSha));

    // Pagination sets hasMore when more commits exist
    const paged = await listCommitLog(repo, { scope: 'all', limit: 2 });
    assert.equal(paged.commits.length, 2);
    assert.equal(paged.hasMore, true);

    // getCommitDetails returns full body + file stats for normal, merge (first-parent), and root commits
    const featDetails = await getCommitDetails(repo, featSha);
    assert.equal(featDetails.subject, 'Add graph feature');
    assert.equal(featDetails.body, 'Detailed body line 1\nDetailed body line 2');
    assert.deepEqual(featDetails.files, [{ status: 'A', path: 'feat.txt', added: 2, removed: 0 }]);

    const mergeDetails = await getCommitDetails(repo, mergeSha);
    assert.equal(mergeDetails.parents.length, 2);
    assert.deepEqual(mergeDetails.files, [{ status: 'A', path: 'feat.txt', added: 2, removed: 0 }]);

    const rootDetails = await getCommitDetails(repo, rootSha);
    assert.deepEqual(rootDetails.parents, []);
    assert.deepEqual(rootDetails.files, [{ status: 'A', path: 'a.txt', added: 3, removed: 0 }]);

    // createBranchAtCommit creates a branch at any historical commit without changing HEAD
    await createBranchAtCommit(repo, 'feature/from-root', rootSha);
    assert.equal(await currentBranch(repo), 'master');
    assert.equal(git(repo, 'rev-parse', 'refs/heads/feature/from-root'), rootSha);
    await assert.rejects(() => createBranchAtCommit(repo, 'feature/from-root', rootSha), /already exists/i);
    await assert.rejects(() => createBranchAtCommit(repo, '-bad', rootSha), /invalid branch/i);

    await removeWorktreeRobust(repo, wtPath, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('parsePorcelainStatusZ parses staged, unstaged, partially staged, renamed, untracked, and conflicted files', () => {
  const raw = [
    'M  staged.ts',
    ' M unstaged.ts',
    'MM partial.ts',
    'A  added.ts',
    'D  deleted.ts',
    'R  new-name.ts\0old-name.ts',
    '?? untracked.ts',
    'UU conflict.ts',
    '!! ignored.log',
  ].join('\0');

  const parsed = parsePorcelainStatusZ(raw);
  assert.equal(parsed.length, 8);

  const byPath = new Map(parsed.map((f) => [f.path, f]));
  assert.deepEqual(byPath.get('staged.ts'), {
    path: 'staged.ts',
    status: 'M',
    indexStatus: 'M',
    worktreeStatus: ' ',
    staged: true,
    unstaged: false,
    untracked: false,
    conflicted: false,
  });
  assert.equal(byPath.get('unstaged.ts')?.staged, false);
  assert.equal(byPath.get('unstaged.ts')?.unstaged, true);
  assert.equal(byPath.get('partial.ts')?.staged, true);
  assert.equal(byPath.get('partial.ts')?.unstaged, true);
  assert.equal(byPath.get('new-name.ts')?.status, 'R');
  assert.equal(byPath.get('new-name.ts')?.oldPath, 'old-name.ts');
  assert.equal(byPath.get('untracked.ts')?.status, 'U');
  assert.equal(byPath.get('untracked.ts')?.untracked, true);
  assert.equal(byPath.get('conflict.ts')?.status, 'C');
  assert.equal(byPath.get('conflict.ts')?.conflicted, true);
  assert.equal(byPath.has('ignored.log'), false);
});

test('working changes: stage/unstage files and all, partial staging, and selective or full discard', async () => {
  const { dir, repo } = makeRepo();
  try {
    // Modify tracked file, add untracked file, add and stage a new file
    fs.writeFileSync(path.join(repo, 'a.txt'), 'line 1\nline 2 changed\nline 3\nline 4\n');
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'hello\nworld\n');
    fs.writeFileSync(path.join(repo, 'staged-new.txt'), 'brand new\n');
    await stageFiles(repo, ['staged-new.txt']);

    let changes = await listWorkingChanges(repo);
    assert.equal(changes.length, 3);
    const aEntry = changes.find((f) => f.path === 'a.txt')!;
    assert.equal(aEntry.staged, false);
    assert.equal(aEntry.unstaged, true);
    assert.equal(aEntry.added, 2);
    assert.equal(aEntry.removed, 1);

    const untrackedEntry = changes.find((f) => f.path === 'untracked.txt')!;
    assert.equal(untrackedEntry.untracked, true);
    assert.equal(untrackedEntry.staged, false);
    assert.equal(untrackedEntry.added, 2);

    const newEntry = changes.find((f) => f.path === 'staged-new.txt')!;
    assert.equal(newEntry.staged, true);
    assert.equal(newEntry.unstaged, false);
    assert.equal(newEntry.status, 'A');

    // Stage a.txt, then edit again to verify partial staging
    await stageFiles(repo, ['a.txt']);
    fs.appendFileSync(path.join(repo, 'a.txt'), 'extra unstaged line\n');
    changes = await listWorkingChanges(repo);
    const partial = changes.find((f) => f.path === 'a.txt')!;
    assert.equal(partial.staged, true);
    assert.equal(partial.unstaged, true);

    // Stage all, then unstage single file, then unstage all
    await stageAll(repo);
    changes = await listWorkingChanges(repo);
    assert.ok(changes.every((f) => f.staged && !f.unstaged));

    await unstageFiles(repo, ['a.txt']);
    changes = await listWorkingChanges(repo);
    assert.equal(changes.find((f) => f.path === 'a.txt')?.staged, false);
    assert.equal(changes.find((f) => f.path === 'untracked.txt')?.staged, true);

    await unstageAll(repo);
    changes = await listWorkingChanges(repo);
    assert.ok(changes.every((f) => !f.staged));

    // Re-stage staged-new.txt and discard just that file (removes from index and disk)
    await stageFiles(repo, ['staged-new.txt']);
    await discardWorkingChanges(repo, ['staged-new.txt']);
    assert.equal(fs.existsSync(path.join(repo, 'staged-new.txt')), false);

    // Discard single tracked file a.txt
    await discardWorkingChanges(repo, ['a.txt']);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line 1\nline 2\nline 3\n');

    // Remaining untracked file removed by full discard
    assert.equal((await listWorkingChanges(repo)).length, 1);
    await discardWorkingChanges(repo);
    assert.equal((await listWorkingChanges(repo)).length, 0);
    assert.equal(fs.existsSync(path.join(repo, 'untracked.txt')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('working changes on an unborn repo (no commits yet) support staging, unstaging, and discarding', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-unborn-wt-')));
  try {
    git(dir, 'init', '-b', 'master');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');

    fs.writeFileSync(path.join(dir, 'first.txt'), 'hello\n');
    await stageFiles(dir, ['first.txt']);
    let changes = await listWorkingChanges(dir);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].staged, true);
    assert.equal(changes[0].status, 'A');

    await unstageFiles(dir, ['first.txt']);
    changes = await listWorkingChanges(dir);
    assert.equal(changes[0].staged, false);
    assert.equal(changes[0].untracked, true);

    await stageAll(dir);
    await unstageAll(dir);
    assert.equal((await listWorkingChanges(dir))[0].staged, false);

    await assert.rejects(() => stashChanges(dir), /before the first commit/i);
    await discardWorkingChanges(dir);
    assert.equal((await listWorkingChanges(dir)).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('stashChanges, listStashes, applyStash, popStash, and dropStash manage stashes including untracked files', async () => {
  const { dir, repo } = makeRepo();
  try {
    assert.deepEqual(await listStashes(repo), []);
    assert.equal(await stashChanges(repo, 'nothing here'), false);

    fs.writeFileSync(path.join(repo, 'a.txt'), 'stashed change\n');
    fs.writeFileSync(path.join(repo, 'wip.txt'), 'untracked wip\n');
    assert.equal(await stashChanges(repo, 'WIP feature work'), true);
    assert.equal(await isDirty(repo), false);
    assert.equal(fs.existsSync(path.join(repo, 'wip.txt')), false);

    let stashes = await listStashes(repo);
    assert.equal(stashes.length, 1);
    assert.equal(stashes[0].ref, 'stash@{0}');
    assert.match(stashes[0].message, /WIP feature work/);

    // Apply keeps the stash entry while restoring changes
    await applyStash(repo, 'stash@{0}');
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'stashed change\n');
    assert.equal(fs.readFileSync(path.join(repo, 'wip.txt'), 'utf8').replace(/\r\n/g, '\n'), 'untracked wip\n');
    assert.equal((await listStashes(repo)).length, 1);

    // Discard working changes, then pop removes the stash entry
    await discardWorkingChanges(repo);
    await popStash(repo, 'stash@{0}');
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'stashed change\n');
    assert.equal((await listStashes(repo)).length, 0);

    // Stash again and drop it
    await stashChanges(repo, 'Disposable stash');
    stashes = await listStashes(repo);
    assert.equal(stashes.length, 1);
    await dropStash(repo, 'stash@{0}');
    assert.equal((await listStashes(repo)).length, 0);

    await assert.rejects(() => dropStash(repo, 'badref'), /invalid stash reference/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('commitChanges, getPushStatus, and pushCurrentBranch track ahead counts and push/publish branches', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-push-')));
  try {
    const bare = path.join(dir, 'origin.git');
    const repo = path.join(dir, 'local');
    fs.mkdirSync(bare, { recursive: true });
    git(bare, 'init', '--bare', '-b', 'master');

    git(dir, 'clone', bare, repo);
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'commit.gpgsign', 'false');

    // Initial unborn state cannot push
    let status = await getPushStatus(repo);
    assert.equal(status.hasHeadCommit, false);
    assert.equal(status.canPush, false);
    assert.equal(status.aheadCount, 0);

    // Make initial commit and publish master
    fs.writeFileSync(path.join(repo, 'init.txt'), 'v1\n');
    await stageAll(repo);
    await assert.rejects(() => commitChanges(repo, '   '), /enter a commit message/i);
    const first = await commitChanges(repo, 'Initial commit\n\nSetup repo.');
    assert.ok(first.hash.length >= 40);

    status = await getPushStatus(repo);
    assert.equal(status.branch, 'master');
    assert.equal(status.needsPublish, true);
    assert.equal(status.canPush, true);
    assert.equal(status.aheadCount, 1);

    const publishedMaster = await pushCurrentBranch(repo);
    assert.equal(publishedMaster.published, true);
    assert.equal(publishedMaster.branch, 'master');
    assert.equal(publishedMaster.remoteName, 'origin');

    status = await getPushStatus(repo);
    assert.equal(status.needsPublish, false);
    assert.equal(status.upstreamRef, 'origin/master');
    assert.equal(status.aheadCount, 0);
    assert.equal(status.behindCount, 0);

    // Two new commits on tracked master -> aheadCount === 2
    fs.writeFileSync(path.join(repo, 'init.txt'), 'v2\n');
    await stageAll(repo);
    await commitChanges(repo, 'Second commit');
    fs.writeFileSync(path.join(repo, 'init.txt'), 'v3\n');
    await stageAll(repo);
    await commitChanges(repo, 'Third commit');

    status = await getPushStatus(repo);
    assert.equal(status.aheadCount, 2);
    assert.equal(status.needsPublish, false);

    const pushed = await pushCurrentBranch(repo);
    assert.equal(pushed.published, false);
    assert.equal((await getPushStatus(repo)).aheadCount, 0);
    assert.equal(git(bare, 'rev-parse', 'refs/heads/master'), git(repo, 'rev-parse', 'HEAD'));

    // New feature branch without upstream tracks commits not yet on any remote
    git(repo, 'switch', '-c', 'feature/ahead_test');
    status = await getPushStatus(repo);
    assert.equal(status.needsPublish, true);
    assert.equal(status.aheadCount, 0);

    fs.writeFileSync(path.join(repo, 'feat.txt'), 'feature work\n');
    await stageAll(repo);
    await commitChanges(repo, 'Add feature commit');

    status = await getPushStatus(repo);
    assert.equal(status.needsPublish, true);
    assert.equal(status.aheadCount, 1);

    const pubFeat = await pushCurrentBranch(repo);
    assert.equal(pubFeat.published, true);
    assert.equal(pubFeat.branch, 'feature/ahead_test');
    status = await getPushStatus(repo);
    assert.equal(status.needsPublish, false);
    assert.equal(status.upstreamRef, 'origin/feature/ahead_test');
    assert.equal(status.aheadCount, 0);

    // Detached HEAD cannot push
    git(repo, 'switch', '--detach', 'HEAD');
    status = await getPushStatus(repo);
    assert.equal(status.detachedHead, true);
    assert.equal(status.canPush, false);
    await assert.rejects(() => pushCurrentBranch(repo), /detached HEAD/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
