import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { branchLabel, buildBranchTree } from '../../src/core/branchTree';
import type { BranchInfo } from '../../src/core/git';

test('buildBranchTree groups slash-separated local branches into folders and marks current and worktree branches', () => {
  const mainRoot = path.resolve('/repos/app');
  const wtPath = path.resolve('/repos/app.worktrees/feature-auth');
  const branches: BranchInfo[] = [
    { name: 'master', remote: false, checkedOutAt: mainRoot, behindCount: 2, behindRemoteRef: 'origin/master', behindRemoteName: 'origin' },
    { name: 'canary', remote: false },
    { name: 'feature/auth', remote: false, checkedOutAt: wtPath },
    { name: 'feature/ui/sidebar', remote: false },
  ];

  const tree = buildBranchTree(branches, mainRoot, 'master', 'local');
  assert.equal(tree.length, 3);
  assert.equal(tree[0].kind, 'folder');
  assert.equal(tree[0].label, 'feature');
  if (tree[0].kind === 'folder') {
    assert.equal(tree[0].children.length, 2);
    assert.equal(tree[0].children[0].kind, 'folder');
    assert.equal(tree[0].children[0].label, 'ui');
    const auth = tree[0].children[1];
    assert.equal(auth.kind, 'branch');
    if (auth.kind === 'branch') {
      assert.equal(auth.fullName, 'feature/auth');
      assert.equal(auth.checkedOutInWorktree, true);
      assert.equal(auth.isCurrent, false);
    }
  }
  const master = tree[2];
  assert.equal(master.kind, 'branch');
  if (master.kind === 'branch') {
    assert.equal(master.label, 'master');
    assert.equal(master.isCurrent, true);
    assert.equal(master.checkedOutInWorktree, false);
    assert.equal(master.behindCount, 2);
    assert.equal(master.behindRemoteRef, 'origin/master');
    assert.equal(master.behindRemoteName, 'origin');
  }
});

test('buildBranchTree groups remote branches under their remote prefix and preserves behindCount', () => {
  const mainRoot = path.resolve('/repos/app');
  const branches: BranchInfo[] = [
    { name: 'master', remote: true, remoteName: 'origin', remoteRef: 'origin/master', behindCount: 3 },
    { name: 'feature/diff', remote: true, remoteName: 'origin', remoteRef: 'origin/feature/diff', behindCount: 0 },
  ];
  const tree = buildBranchTree(branches, mainRoot, 'master', 'remote');
  assert.equal(tree.length, 1);
  assert.equal(tree[0].kind, 'folder');
  assert.equal(tree[0].label, 'origin');
  if (tree[0].kind === 'folder') {
    assert.equal(tree[0].children.length, 2);
    assert.equal(tree[0].children[0].kind, 'folder');
    if (tree[0].children[0].kind === 'folder') {
      const diffLeaf = tree[0].children[0].children[0];
      assert.equal(diffLeaf.kind, 'branch');
      if (diffLeaf.kind === 'branch') {
        assert.equal(diffLeaf.behindCount, undefined);
      }
    }
    assert.equal(tree[0].children[1].kind, 'branch');
    if (tree[0].children[1].kind === 'branch') {
      assert.equal(tree[0].children[1].remote, true);
      assert.equal(tree[0].children[1].remoteRef, 'origin/master');
      assert.equal(tree[0].children[1].isCurrent, false);
      assert.equal(tree[0].children[1].behindCount, 3);
    }
  }
});

test('branchLabel formats branch, detached HEAD, and plain folders', () => {
  assert.equal(branchLabel({ branch: 'canary', cwd: '/repos/app' }), 'canary');
  assert.equal(branchLabel({ detachedHead: true, cwd: '/repos/app-wt' }), 'Detached HEAD · app-wt');
  assert.equal(branchLabel({ cwd: '/repos/plain' }), 'plain');
});
