import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutCommitGraph } from '../../src/core/commitGraph';
import type { CommitLogEntry, CommitRef } from '../../src/core/git';

function commit(hash: string, parents: string[], refs: CommitRef[] = []): CommitLogEntry {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    subject: `Commit ${hash}`,
    author: 'Tester',
    authorTimestamp: 1700000000,
    refs,
  };
}

test('layoutCommitGraph handles empty commit lists cleanly', () => {
  assert.deepEqual(layoutCommitGraph([]), { rows: [], maxColumns: 0 });
});

test('layoutCommitGraph renders linear history in a single column', () => {
  const layout = layoutCommitGraph([
    commit('c3', ['c2'], [{ kind: 'local', name: 'master', isHead: true }]),
    commit('c2', ['c1']),
    commit('c1', []),
  ]);

  assert.equal(layout.maxColumns, 1);
  assert.equal(layout.rows.length, 3);
  assert.equal(layout.rows[0].col, 0);
  assert.equal(layout.rows[0].isHead, true);
  assert.equal(layout.rows[0].hasIncomingLine, false);
  assert.deepEqual(layout.rows[0].bottomEdges, [{ fromCol: 0, toCol: 0, color: layout.rows[0].color }]);

  assert.equal(layout.rows[1].col, 0);
  assert.equal(layout.rows[1].hasIncomingLine, true);
  assert.equal(layout.rows[1].color, layout.rows[0].color);

  assert.equal(layout.rows[2].col, 0);
  assert.equal(layout.rows[2].hasIncomingLine, true);
  assert.deepEqual(layout.rows[2].bottomEdges, []);
  assert.deepEqual(layout.rows[2].outLanes, []);
});

test('layoutCommitGraph preserves mainline column 0 across a diamond merge', () => {
  // M merges feature commit B into mainline commit A; both descend from Base
  const layout = layoutCommitGraph([
    commit('merge', ['a', 'b'], [{ kind: 'local', name: 'master', isHead: true }]),
    commit('b', ['base']),
    commit('a', ['base']),
    commit('base', []),
  ]);

  assert.equal(layout.maxColumns, 2);
  const [mergeRow, bRow, aRow, baseRow] = layout.rows;

  assert.equal(mergeRow.col, 0);
  assert.equal(mergeRow.isMerge, true);
  assert.equal(mergeRow.bottomEdges.length, 2);
  assert.deepEqual(mergeRow.bottomEdges[0], { fromCol: 0, toCol: 0, color: mergeRow.color });
  assert.equal(mergeRow.bottomEdges[1].fromCol, 0);
  assert.equal(mergeRow.bottomEdges[1].toCol, 1);
  assert.notEqual(mergeRow.bottomEdges[1].color, mergeRow.color);

  // B sits on lane 1 while lane 0 passes straight through
  assert.equal(bRow.col, 1);
  assert.equal(bRow.hasIncomingLine, true);
  assert.deepEqual(bRow.passThrough, [{ col: 0, color: mergeRow.color }]);

  // A stays in mainline lane 0 while lane 1 passes through toward Base
  assert.equal(aRow.col, 0);
  assert.equal(aRow.color, mergeRow.color);
  assert.deepEqual(aRow.passThrough, [{ col: 1, color: bRow.color }]);

  // Base remains in lane 0 and receives lane 1 via topMerges
  assert.equal(baseRow.col, 0);
  assert.equal(baseRow.color, mergeRow.color);
  assert.deepEqual(baseRow.topMerges, [{ fromCol: 1, toCol: 0, color: bRow.color }]);
  assert.deepEqual(baseRow.outLanes, []);
});

test('layoutCommitGraph curves unmerged sibling branch heads back into shared ancestor', () => {
  const layout = layoutCommitGraph([
    commit('h1', ['base'], [{ kind: 'local', name: 'master', isHead: true }]),
    commit('h2', ['base'], [{ kind: 'local', name: 'feature/x', isHead: false }]),
    commit('base', []),
  ]);

  assert.equal(layout.maxColumns, 2);
  const [h1Row, h2Row, baseRow] = layout.rows;

  assert.equal(h1Row.col, 0);
  assert.equal(h2Row.col, 1);
  assert.equal(h2Row.hasIncomingLine, false);
  assert.deepEqual(h2Row.passThrough, [{ col: 0, color: h1Row.color }]);
  assert.deepEqual(h2Row.bottomEdges, [{ fromCol: 1, toCol: 0, color: h2Row.color }]);
  assert.equal(baseRow.col, 0);
  assert.deepEqual(baseRow.topMerges, []);
});

test('layoutCommitGraph supports octopus merges with three parents', () => {
  const layout = layoutCommitGraph([
    commit('octo', ['p1', 'p2', 'p3']),
    commit('p3', ['root']),
    commit('p2', ['root']),
    commit('p1', ['root']),
    commit('root', []),
  ]);

  assert.equal(layout.maxColumns, 3);
  assert.equal(layout.rows[0].isMerge, true);
  assert.equal(layout.rows[0].bottomEdges.length, 3);
  assert.equal(layout.rows[4].col, 0);
  assert.deepEqual(layout.rows[4].outLanes, []);
});
