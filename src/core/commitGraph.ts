import type { CommitLogEntry } from './git';

export const GRAPH_PALETTE_SIZE = 6;

export interface GraphEdge {
  fromCol: number;
  toCol: number;
  color: number;
}

export interface GraphLaneSlot {
  col: number;
  color: number;
}

export interface CommitGraphRow {
  commit: CommitLogEntry;
  /** Lane column index (0-based) for this commit's node. */
  col: number;
  /** Palette color index (0..GRAPH_PALETTE_SIZE-1) for this commit's node. */
  color: number;
  /** True when the commit has two or more parents. */
  isMerge: boolean;
  /** True when HEAD points directly to this commit. */
  isHead: boolean;
  /** True when an incoming line enters this commit from the top of the row on `col`. */
  hasIncomingLine: boolean;
  /** Active lanes passing straight through from top to bottom without touching this commit. */
  passThrough: GraphLaneSlot[];
  /** Additional incoming lanes converging into `(col, mid)` from `(fromCol, top)`. */
  topMerges: GraphEdge[];
  /** Outgoing edges leaving `(col, mid)` to `(toCol, bottom)`. */
  bottomEdges: GraphEdge[];
  /** Active lanes leaving the bottom of this row (used to continue rails past an expanded detail card). */
  outLanes: GraphLaneSlot[];
}

export interface CommitGraphLayout {
  rows: CommitGraphRow[];
  /** Maximum number of columns occupied across all rows (at least 1 when non-empty). */
  maxColumns: number;
}

interface ActiveLane {
  hash: string;
  color: number;
}

function allocateSlot(lanes: Array<ActiveLane | null>): number {
  const empty = lanes.indexOf(null);
  if (empty >= 0) return empty;
  lanes.push(null);
  return lanes.length - 1;
}

function trimTrailingNulls(lanes: Array<ActiveLane | null>): void {
  while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
    lanes.pop();
  }
}

/**
 * Computes a deterministic multi-lane commit graph layout for a topologically ordered commit list
 * (newest first). Keeps first-parent mainline lineages in the leftmost column whenever branches merge.
 */
export function layoutCommitGraph(commits: readonly CommitLogEntry[]): CommitGraphLayout {
  const lanes: Array<ActiveLane | null> = [];
  const rows: CommitGraphRow[] = [];
  let nextColor = 0;
  let maxColumns = 0;

  const pickColor = (avoid?: number): number => {
    let color = nextColor++ % GRAPH_PALETTE_SIZE;
    if (avoid !== undefined && color === avoid && GRAPH_PALETTE_SIZE > 1) {
      color = nextColor++ % GRAPH_PALETTE_SIZE;
    }
    return color;
  };

  for (const commit of commits) {
    // 1. Find commit column or allocate a new lane for a branch tip.
    let col = lanes.findIndex((l) => l?.hash === commit.hash);
    let color: number;
    let hasIncomingLine: boolean;

    if (col >= 0) {
      color = lanes[col]!.color;
      hasIncomingLine = true;
    } else {
      col = allocateSlot(lanes);
      color = pickColor();
      lanes[col] = { hash: commit.hash, color };
      hasIncomingLine = false;
    }

    // 2. Collapse any duplicate lanes waiting for this same commit into `(col, mid)`.
    const topMerges: GraphEdge[] = [];
    const passThrough: GraphLaneSlot[] = [];

    for (let k = 0; k < lanes.length; k++) {
      if (k === col) continue;
      const lane = lanes[k];
      if (!lane) continue;
      if (lane.hash === commit.hash) {
        topMerges.push({ fromCol: k, toCol: col, color: lane.color });
        lanes[k] = null;
      } else {
        passThrough.push({ col: k, color: lane.color });
      }
    }

    const rowColsBeforeOut = Math.max(col + 1, lanes.length);

    // 3. Connect this commit to its parents.
    const bottomEdges: GraphEdge[] = [];
    const parents = commit.parents;

    if (parents.length === 0) {
      // Root commit ends its lane cleanly at the node.
      lanes[col] = null;
    } else {
      const firstParent = parents[0];
      const existingFirst = lanes.findIndex((l, idx) => idx !== col && l?.hash === firstParent);
      if (existingFirst >= 0 && existingFirst < col) {
        // Curve left back into an existing mainline column on the left.
        bottomEdges.push({ fromCol: col, toCol: existingFirst, color });
        lanes[col] = null;
      } else {
        // Stay straight on `col` (if `existingFirst > col`, that right lane will curve into `col` at the parent row).
        lanes[col] = { hash: firstParent, color };
        bottomEdges.push({ fromCol: col, toCol: col, color });
      }

      // Connect additional merge parents (deduplicated in case of octopus/redundant parent lists).
      const seenParents = new Set<string>([firstParent]);
      for (let p = 1; p < parents.length; p++) {
        const parentHash = parents[p];
        if (!parentHash || seenParents.has(parentHash)) continue;
        seenParents.add(parentHash);

        const existingIdx = lanes.findIndex((l) => l?.hash === parentHash);
        if (existingIdx >= 0) {
          bottomEdges.push({ fromCol: col, toCol: existingIdx, color: lanes[existingIdx]!.color });
        } else {
          const targetCol = allocateSlot(lanes);
          const mergeColor = pickColor(color);
          lanes[targetCol] = { hash: parentHash, color: mergeColor };
          bottomEdges.push({ fromCol: col, toCol: targetCol, color: mergeColor });
        }
      }
    }

    const rowColsAfterOut = lanes.length;
    maxColumns = Math.max(maxColumns, rowColsBeforeOut, rowColsAfterOut);

    trimTrailingNulls(lanes);

    const outLanes: GraphLaneSlot[] = [];
    for (let k = 0; k < lanes.length; k++) {
      if (lanes[k]) outLanes.push({ col: k, color: lanes[k]!.color });
    }

    rows.push({
      commit,
      col,
      color,
      isMerge: parents.length >= 2,
      isHead: commit.refs.some((r) => r.isHead),
      hasIncomingLine,
      passThrough,
      topMerges,
      bottomEdges,
      outLanes,
    });
  }

  return { rows, maxColumns };
}
