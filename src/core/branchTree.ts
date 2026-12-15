import * as path from 'path';
import type { GitBranchFolderView, GitBranchLeafView, GitBranchTreeNode } from '../webview/protocol';
import type { BranchInfo } from './git';
import { samePath } from './paths';

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

export interface BranchLabelScope {
  branch?: string;
  detachedHead?: boolean;
  cwd: string;
}

export function branchLabel(scope: BranchLabelScope): string {
  return scope.branch || (scope.detachedHead ? `Detached HEAD · ${path.basename(scope.cwd)}` : path.basename(scope.cwd));
}

interface MutableFolder {
  id: string;
  label: string;
  prefix: string;
  folders: Map<string, MutableFolder>;
  leaves: GitBranchLeafView[];
}

function toView(folder: MutableFolder): GitBranchTreeNode[] {
  const folderNodes: GitBranchFolderView[] = [...folder.folders.values()]
    .sort((a, b) => byName(a.label, b.label))
    .map((f) => ({
      kind: 'folder',
      id: f.id,
      label: f.label,
      prefix: f.prefix,
      children: toView(f),
    }));
  const leafNodes = [...folder.leaves].sort((a, b) => byName(a.label, b.label));
  return [...folderNodes, ...leafNodes];
}

/**
 * Organizes local or remote branches into a nested folder tree split on `/`.
 * Remote branches use their full `remoteRef` (e.g. `origin/feature/auth` -> `origin` -> `feature` -> `auth`),
 * while local branches split on their branch name (e.g. `feature/auth` -> `feature` -> `auth`).
 */
export function buildBranchTree(
  branches: readonly BranchInfo[],
  mainRoot: string,
  currentMainBranch: string | undefined,
  scopeKey: string,
): GitBranchTreeNode[] {
  const root: MutableFolder = { id: scopeKey, label: '', prefix: '', folders: new Map(), leaves: [] };

  for (const b of branches) {
    const displayPath = b.remote ? (b.remoteRef ?? b.name) : b.name;
    const segments = displayPath.split('/').filter(Boolean);
    if (segments.length === 0) continue;

    let current = root;
    let prefix = '';
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let child = current.folders.get(seg);
      if (!child) {
        child = {
          id: `${scopeKey}:folder:${prefix}`,
          label: seg,
          prefix,
          folders: new Map(),
          leaves: [],
        };
        current.folders.set(seg, child);
      }
      current = child;
    }

    const leafLabel = segments[segments.length - 1];
    const isCurrent = !b.remote && currentMainBranch === b.name;
    const checkedOutInWorktree = !b.remote && !!b.checkedOutAt && !samePath(b.checkedOutAt, mainRoot);
    current.leaves.push({
      kind: 'branch',
      id: `${scopeKey}:branch:${displayPath}`,
      label: leafLabel,
      fullName: b.name,
      remote: b.remote,
      remoteRef: b.remoteRef,
      remoteName: b.remoteName,
      isCurrent,
      checkedOutInWorktree,
      checkedOutAt: b.checkedOutAt,
      ...(b.behindCount && b.behindCount > 0
        ? {
            behindCount: b.behindCount,
            ...(b.behindRemoteRef ? { behindRemoteRef: b.behindRemoteRef } : {}),
            ...(b.behindRemoteName ? { behindRemoteName: b.behindRemoteName } : {}),
          }
        : {}),
    });
  }

  return toView(root);
}
