import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { DiffStats, ProjectRecord } from '../types';
import {
  currentBranch,
  listAllBranches,
  repoInfo,
  uncommittedDiffStats,
  type BranchInfo,
} from '../core/git';
import { normPath, samePath } from '../core/paths';

const PROJECTS_KEY = 'agentComposer.projects';
const REFRESH_MS = 4000;

export interface GitRepoSummary {
  id: string;
  mainRoot: string;
  name: string;
  isGitRepo: boolean;
  currentBranch?: string;
  detachedHead?: boolean;
  diff?: DiffStats;
  local: BranchInfo[];
  remote: BranchInfo[];
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/**
 * Manages the user's associated projects (both main checkouts and linked worktrees).
 * - Agent View displays every ProjectRecord (so each worktree appears as its own separate project).
 * - Git View deduplicates by `mainRoot` via `listGitRepos()` (so a repo and its worktrees share one branch list).
 */
export class ProjectManager implements vscode.Disposable {
  private projects: ProjectRecord[];
  private readonly diffs = new Map<string, DiffStats>();
  private readonly repoBranches = new Map<string, { local: BranchInfo[]; remote: BranchInfo[] }>();
  private readonly mainBranches = new Map<string, { branch?: string; detachedHead: boolean }>();
  private readonly emitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];
  private refreshing: Promise<void> | undefined;
  private refreshAgain = false;
  private saveDebounce: NodeJS.Timeout | undefined;
  private disposed = false;

  readonly onDidChange = this.emitter.event;

  constructor(private readonly storage: vscode.Memento) {
    this.projects = storage.get<ProjectRecord[]>(PROJECTS_KEY, []);
    const timer = setInterval(() => void this.refreshGit(), REFRESH_MS);
    const schedule = () => {
      clearTimeout(this.saveDebounce);
      this.saveDebounce = setTimeout(() => void this.refreshGit(), 300);
    };
    this.disposables.push(
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused) void this.refreshGit();
      }),
      vscode.workspace.onDidSaveTextDocument(schedule),
      vscode.workspace.onDidCreateFiles(schedule),
      vscode.workspace.onDidDeleteFiles(schedule),
      new vscode.Disposable(() => {
        clearInterval(timer);
        clearTimeout(this.saveDebounce);
      }),
      this.emitter,
    );
  }

  /** All associated projects (regular projects and worktrees), ordered with main repos ahead of their worktrees. */
  list(): ProjectRecord[] {
    return [...this.projects].sort((a, b) => {
      const nameCmp = byName(a.name, b.name);
      if (nameCmp !== 0) return nameCmp;
      if (a.isWorktree !== b.isWorktree) return a.isWorktree ? 1 : -1;
      return byName(a.branch ?? path.basename(a.root), b.branch ?? path.basename(b.root));
    });
  }

  get(id: string): ProjectRecord | undefined {
    return this.projects.find((p) => p.id === id);
  }

  findByRoot(root: string): ProjectRecord | undefined {
    return this.projects.find((p) => samePath(p.root, root));
  }

  findMainByMainRoot(mainRoot: string): ProjectRecord | undefined {
    return this.projects.find((p) => !p.isWorktree && samePath(p.mainRoot, mainRoot));
  }

  diffFor(projectId: string): DiffStats | undefined {
    return this.diffs.get(projectId);
  }

  branchesFor(mainRoot: string): { local: BranchInfo[]; remote: BranchInfo[] } {
    return this.repoBranches.get(normPath(mainRoot)) ?? { local: [], remote: [] };
  }

  /**
   * Deduplicated project list for Git Branch View lookups: worktrees share branches with their main repository,
   * so each unique `mainRoot` maps to one repository summary with all of its local and remote branches.
   */
  listGitRepos(): GitRepoSummary[] {
    const byMain = new Map<string, ProjectRecord>();
    for (const p of this.list()) {
      const key = normPath(p.mainRoot);
      const existing = byMain.get(key);
      if (!existing || (existing.isWorktree && !p.isWorktree)) {
        byMain.set(key, p);
      }
    }
    return [...byMain.values()]
      .sort((a, b) => byName(a.name, b.name))
      .map((p) => {
        const key = normPath(p.mainRoot);
        const mainState = this.mainBranches.get(key);
        const br = this.repoBranches.get(key) ?? { local: [], remote: [] };
        const mainProject = this.findMainByMainRoot(p.mainRoot);
        return {
          id: mainProject?.id ?? p.id,
          mainRoot: p.mainRoot,
          name: p.name,
          isGitRepo: p.isGitRepo,
          currentBranch: mainState ? mainState.branch : p.isWorktree ? undefined : p.branch,
          detachedHead: mainState ? mainState.detachedHead : p.isWorktree ? false : p.detachedHead,
          diff: mainProject ? this.diffs.get(mainProject.id) : undefined,
          local: br.local,
          remote: br.remote,
        };
      });
  }

  /** Returns the deduplicated Git repository summary for a single `mainRoot`, if associated. */
  getGitRepo(mainRoot: string): GitRepoSummary | undefined {
    return this.listGitRepos().find((repo) => samePath(repo.mainRoot, mainRoot));
  }

  /** Associates a folder (main checkout, non-git folder, or linked worktree) with Agent Composer. */
  async addFolder(folder: string, opts: { createdWorktree?: boolean } = {}): Promise<ProjectRecord> {
    const resolved = path.resolve(folder);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Folder does not exist: ${resolved}`);
    }
    const info = await repoInfo(resolved);
    const root = info ? info.toplevel : resolved;
    const mainRoot = info ? info.mainRoot : resolved;
    const isWorktree = !!info && !samePath(root, mainRoot);
    const existing = this.findByRoot(root);
    if (existing) {
      if (opts.createdWorktree && !existing.createdWorktree) {
        existing.createdWorktree = true;
        await this.save();
      }
      await this.refreshGit();
      return existing;
    }

    const record: ProjectRecord = {
      id: randomUUID(),
      root,
      mainRoot,
      name: path.basename(mainRoot),
      isWorktree,
      ...(opts.createdWorktree ? { createdWorktree: true } : {}),
      branch: info?.branch,
      detachedHead: info ? !info.branch : false,
      isGitRepo: !!info,
      createdAt: Date.now(),
    };
    this.projects.push(record);
    await this.save();
    await this.refreshGit();
    return record;
  }

  /** Removes a project entry (main project or worktree entry) from Agent Composer. */
  async remove(id: string): Promise<void> {
    const existing = this.get(id);
    if (!existing) return;
    this.projects = this.projects.filter((p) => p.id !== id);
    this.diffs.delete(id);
    const mainKey = normPath(existing.mainRoot);
    if (!this.projects.some((p) => normPath(p.mainRoot) === mainKey)) {
      this.repoBranches.delete(mainKey);
      this.mainBranches.delete(mainKey);
    }
    await this.save();
  }

  /** Removes a project and (when removing a main project) optionally all worktree entries belonging to it. */
  async removeByMainRoot(mainRoot: string): Promise<string[]> {
    const key = normPath(mainRoot);
    const removedIds = this.projects.filter((p) => normPath(p.mainRoot) === key).map((p) => p.id);
    if (removedIds.length === 0) return [];
    const set = new Set(removedIds);
    this.projects = this.projects.filter((p) => !set.has(p.id));
    for (const id of removedIds) this.diffs.delete(id);
    this.repoBranches.delete(key);
    this.mainBranches.delete(key);
    await this.save();
    return removedIds;
  }

  /** Coalesced refresh of every project's current branch, uncommitted diff stats, and repo local/remote branches. */
  refreshGit(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.refreshAgain = true;
    if (!this.refreshing) {
      this.refreshing = (async () => {
        do {
          this.refreshAgain = false;
          await this.runGitRefresh();
        } while (this.refreshAgain && !this.disposed);
      })().finally(() => {
        this.refreshing = undefined;
      });
    }
    return this.refreshing;
  }

  private async runGitRefresh(): Promise<void> {
    const snapshot = [...this.projects];
    let recordsChanged = false;
    let cacheChanged = false;

    // 1. Per-project (main checkout OR worktree) branch + uncommitted diff stats
    await Promise.all(
      snapshot.map(async (p) => {
        if (!p.isGitRepo || !fs.existsSync(p.root)) {
          if (this.diffs.delete(p.id)) cacheChanged = true;
          return;
        }
        try {
          const [branch, diff] = await Promise.all([currentBranch(p.root), uncommittedDiffStats(p.root)]);
          if (this.disposed) return;
          const idx = this.projects.findIndex((x) => x.id === p.id);
          if (idx >= 0) {
            const cur = this.projects[idx];
            const detachedHead = branch === undefined;
            if (cur.branch !== branch || !!cur.detachedHead !== detachedHead) {
              this.projects[idx] = { ...cur, branch, detachedHead };
              recordsChanged = true;
            }
          }
          const prevDiff = this.diffs.get(p.id);
          if (
            !prevDiff ||
            prevDiff.added !== diff.added ||
            prevDiff.removed !== diff.removed ||
            prevDiff.files !== diff.files ||
            prevDiff.dirty !== diff.dirty
          ) {
            this.diffs.set(p.id, diff);
            cacheChanged = true;
          }
        } catch {
          // Keep last known state on transient git failures
        }
      }),
    );

    // 2. Per unique Git repository: ALL local and remote branches + main checkout branch
    const uniqueRepos = new Map<string, string>();
    for (const p of snapshot) {
      if (p.isGitRepo) uniqueRepos.set(normPath(p.mainRoot), p.mainRoot);
    }
    await Promise.all(
      [...uniqueRepos].map(async ([key, mainRoot]) => {
        if (!fs.existsSync(mainRoot)) return;
        try {
          const [branches, mainBranch] = await Promise.all([listAllBranches(mainRoot), currentBranch(mainRoot)]);
          if (this.disposed) return;
          const prevBr = this.repoBranches.get(key);
          if (!prevBr || JSON.stringify(prevBr) !== JSON.stringify(branches)) {
            this.repoBranches.set(key, branches);
            cacheChanged = true;
          }
          const nextMain = { branch: mainBranch, detachedHead: mainBranch === undefined };
          const prevMain = this.mainBranches.get(key);
          if (!prevMain || prevMain.branch !== nextMain.branch || prevMain.detachedHead !== nextMain.detachedHead) {
            this.mainBranches.set(key, nextMain);
            cacheChanged = true;
          }
        } catch {
          // Keep last known state on transient git failures
        }
      }),
    );

    if (this.disposed) return;
    if (recordsChanged) {
      await this.save();
    } else if (cacheChanged) {
      this.emitter.fire();
    }
  }

  private async save(): Promise<void> {
    await this.storage.update(PROJECTS_KEY, this.projects);
    this.emitter.fire();
  }

  dispose(): void {
    this.disposed = true;
    this.disposables.forEach((d) => d.dispose());
  }
}
