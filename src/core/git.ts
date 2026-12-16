import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type {
  CommitGraphScope,
  CommitRefKind,
  DiffStats,
  GitPushStatus,
  GitStashEntry,
  WorkingFileChange,
  WorkingFileStatus,
} from '../types';
export type { CommitGraphScope, CommitRefKind, GitPushStatus, GitStashEntry, WorkingFileChange, WorkingFileStatus };
import { samePath } from './paths';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;

function gitRaw(cwd: string, args: string[], timeout?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      { maxBuffer: 32 * 1024 * 1024, timeout, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(new Error((stderr || err.message).trim()), { code: err.code }));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

function gitWithInput(cwd: string, args: string[], input: string, timeout?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      ['-C', cwd, ...args],
      { maxBuffer: 32 * 1024 * 1024, timeout, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(new Error((stderr || err.message).trim()), { code: err.code }));
        } else {
          resolve(stdout);
        }
      },
    );
    child.stdin?.end(input, 'utf8');
  });
}

/** Runs git in `cwd` and resolves with stdout minus trailing whitespace. Rejects with git's stderr. */
export async function runGit(cwd: string, args: string[]): Promise<string> {
  return (await gitRaw(cwd, args)).trimEnd();
}

/** Current branch, including unborn branches. Only exit 1 means detached HEAD; other failures propagate. */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  try {
    const branch = (await gitRaw(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 5000)).trimEnd();
    if (!branch) throw new Error('Git returned an empty branch name.');
    return branch;
  } catch (err: any) {
    if (err.code === 1) return undefined;
    throw err;
  }
}

export interface RepoInfo {
  /** Root of this checkout (the worktree folder when `folder` is inside a worktree). */
  toplevel: string;
  /** Root of the main checkout, shared by all worktrees. */
  mainRoot: string;
  branch?: string;
}

export async function repoInfo(folder: string): Promise<RepoInfo | undefined> {
  let lines: string[];
  try {
    lines = (
      await runGit(folder, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])
    ).split(/\r?\n/);
  } catch {
    return undefined;
  }
  const toplevel = path.resolve(lines[0]);
  const commonDir = path.resolve(lines[1]);
  const mainRoot = path.basename(commonDir).toLowerCase() === '.git' ? path.dirname(commonDir) : commonDir;
  let branch: string | undefined;
  try {
    branch = (await runGit(folder, ['symbolic-ref', '--short', '-q', 'HEAD'])) || undefined;
  } catch {
    branch = undefined; // detached HEAD
  }
  return { toplevel, mainRoot, branch };
}

export async function refExists(repo: string, ref: string): Promise<boolean> {
  try {
    await runGit(repo, ['show-ref', '--verify', '--quiet', ref]);
    return true;
  } catch {
    return false;
  }
}

/** True when HEAD points to a valid commit (false on a freshly initialized repo with no commits). */
export async function hasHeadCommit(cwd: string): Promise<boolean> {
  try {
    await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export interface BranchInfo {
  /** Branch name without refs/heads/ or remote prefix (e.g. `feature/x`). */
  name: string;
  remote: boolean;
  /** For remote branches: the full remote ref, e.g. `origin/feature/x`. */
  remoteRef?: string;
  /** For remote branches: the remote name, e.g. `origin`. */
  remoteName?: string;
  /** Folder where this local branch is checked out (main checkout or a worktree). */
  checkedOutAt?: string;
  /** Number of commits on the matching remote branch that need to be pulled into the local branch (> 0 when behind). */
  behindCount?: number;
  /** For behind local branches: the matched remote ref to pull from (e.g. `origin/feature/x`). */
  behindRemoteRef?: string;
  /** For behind local branches: the matched remote name (e.g. `origin`). */
  behindRemoteName?: string;
}

const REV_LIST_CONCURRENCY = 8;

async function runWithConcurrency<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < tasks.length) {
      const idx = next++;
      results[idx] = await tasks[idx]();
    }
  }
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function revListCount(repo: string, fromSha: string, toSha: string): Promise<number> {
  if (!fromSha || !toSha || fromSha === toSha) return 0;
  try {
    const out = await runGit(repo, ['rev-list', '--count', `${fromSha}..${toSha}`]);
    const n = Number.parseInt(out.trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Lists ALL local branches (`refs/heads/*`) and ALL remote branches (`refs/remotes/*`, skipping `HEAD` aliases),
 * along with `behindCount` whenever a local branch is behind its matching remote branch.
 * Unlike `listBranches`, remote branches are NOT filtered out when a same-named local branch exists.
 */
export async function listAllBranches(repo: string): Promise<{ local: BranchInfo[]; remote: BranchInfo[] }> {
  const out = await runGit(repo, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(upstream)%00%(worktreepath)',
    'refs/heads',
    'refs/remotes',
  ]);

  interface LocalEntry {
    info: BranchInfo;
    sha: string;
    upstream?: string;
  }
  interface RemoteEntry {
    info: BranchInfo;
    fullRef: string;
    sha: string;
  }

  const localEntries: LocalEntry[] = [];
  const remoteEntries: RemoteEntry[] = [];
  const localByName = new Map<string, LocalEntry>();
  const remoteByFullRef = new Map<string, RemoteEntry>();
  const remotesByBranchName = new Map<string, RemoteEntry[]>();

  for (const line of out.split(/\r?\n/).filter(Boolean)) {
    const [ref, sha, upstream, worktreePath] = line.split('\0');
    if (ref.startsWith('refs/heads/')) {
      const name = ref.slice('refs/heads/'.length);
      const info: BranchInfo = {
        name,
        remote: false,
        checkedOutAt: worktreePath ? path.resolve(worktreePath) : undefined,
      };
      const entry: LocalEntry = { info, sha: sha ?? '', upstream: upstream || undefined };
      localEntries.push(entry);
      localByName.set(name, entry);
    } else if (ref.startsWith('refs/remotes/')) {
      const short = ref.slice('refs/remotes/'.length); // e.g. origin/feature/x
      const slash = short.indexOf('/');
      if (slash < 0) continue;
      const remoteName = short.slice(0, slash);
      const name = short.slice(slash + 1);
      if (!name || name === 'HEAD') continue;
      const info: BranchInfo = { name, remote: true, remoteRef: short, remoteName };
      const entry: RemoteEntry = { info, fullRef: ref, sha: sha ?? '' };
      remoteEntries.push(entry);
      remoteByFullRef.set(ref, entry);
      const list = remotesByBranchName.get(name);
      if (list) list.push(entry);
      else remotesByBranchName.set(name, [entry]);
    }
  }

  const pendingPairs: Array<{ key: string; fromSha: string; toSha: string; apply: (n: number) => void }> = [];

  for (const r of remoteEntries) {
    const matchingLocal = localByName.get(r.info.name);
    if (!matchingLocal || !matchingLocal.sha || !r.sha || matchingLocal.sha === r.sha) continue;
    pendingPairs.push({
      key: `${matchingLocal.sha}..${r.sha}`,
      fromSha: matchingLocal.sha,
      toSha: r.sha,
      apply: (n) => {
        if (n > 0) r.info.behindCount = n;
      },
    });
  }

  for (const l of localEntries) {
    if (!l.sha) continue;
    let matchedRemote: RemoteEntry | undefined;
    if (l.upstream) {
      matchedRemote = remoteByFullRef.get(l.upstream);
    }
    if (!matchedRemote) {
      const candidates = remotesByBranchName.get(l.info.name);
      if (candidates && candidates.length > 0) {
        matchedRemote =
          candidates.find((c) => c.info.remoteName === 'origin') ??
          [...candidates].sort((a, b) => (a.info.remoteName ?? '').localeCompare(b.info.remoteName ?? ''))[0];
      }
    }
    if (!matchedRemote || !matchedRemote.sha || l.sha === matchedRemote.sha) continue;
    const remoteRef = matchedRemote.info.remoteRef;
    const remoteName = matchedRemote.info.remoteName;
    pendingPairs.push({
      key: `${l.sha}..${matchedRemote.sha}`,
      fromSha: l.sha,
      toSha: matchedRemote.sha,
      apply: (n) => {
        if (n > 0) {
          l.info.behindCount = n;
          l.info.behindRemoteRef = remoteRef;
          l.info.behindRemoteName = remoteName;
        }
      },
    });
  }

  if (pendingPairs.length > 0) {
    const uniquePairs = new Map<string, { fromSha: string; toSha: string }>();
    for (const p of pendingPairs) {
      if (!uniquePairs.has(p.key)) uniquePairs.set(p.key, { fromSha: p.fromSha, toSha: p.toSha });
    }
    const counts = new Map<string, number>();
    await runWithConcurrency(
      [...uniquePairs.entries()].map(([key, { fromSha, toSha }]) => async () => {
        counts.set(key, await revListCount(repo, fromSha, toSha));
      }),
      REV_LIST_CONCURRENCY,
    );
    for (const p of pendingPairs) {
      p.apply(counts.get(p.key) ?? 0);
    }
  }

  return {
    local: localEntries.map((e) => e.info),
    remote: remoteEntries.map((e) => e.info),
  };
}

/** Local branches followed by remote-only branches (deduplicated by branch name), suitable for quick pickers. */
export async function listBranches(repo: string): Promise<BranchInfo[]> {
  const { local, remote } = await listAllBranches(repo);
  const localNames = new Set(local.map((b) => b.name));
  const seen = new Set<string>();
  const remoteOnly = remote.filter((b) => !localNames.has(b.name) && !seen.has(b.name) && seen.add(b.name));
  return [...local, ...remoteOnly];
}

export async function listWorktrees(repo: string): Promise<{ path: string; branch?: string }[]> {
  const out = await runGit(repo, ['worktree', 'list', '--porcelain']);
  const result: { path: string; branch?: string }[] = [];
  for (const block of out.split(/\r?\n\r?\n/)) {
    let wtPath: string | undefined;
    let branch: string | undefined;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) wtPath = path.resolve(line.slice('worktree '.length));
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length);
    }
    if (wtPath) result.push({ path: wtPath, branch });
  }
  return result;
}

export interface SwitchBranchOptions {
  branch: string;
  newBranch?: boolean;
  base?: string;
  /** Remote ref to track when checking out a remote branch (e.g. `origin/feature/x`). */
  remoteRef?: string;
}

/**
 * Checks out `opts.branch` in `cwd` without using force, reset, or stash.
 * Rejects cleanly when the branch is already checked out in another worktree or when local changes conflict.
 */
export async function switchBranch(cwd: string, opts: SwitchBranchOptions): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);

  if (opts.newBranch) {
    if (await refExists(info.mainRoot, `refs/heads/${opts.branch}`)) {
      throw new Error(`Branch "${opts.branch}" already exists.`);
    }
    await runGit(cwd, ['switch', '-c', opts.branch, opts.base ?? 'HEAD']);
    return;
  }

  const existing = (await listWorktrees(info.mainRoot)).find((w) => w.branch === opts.branch);
  if (existing) {
    if (samePath(existing.path, info.toplevel)) return; // already on this branch here
    throw new Error(
      `Branch "${opts.branch}" is already checked out in ${existing.path}. Open an agent in that folder or detach the worktree first.`,
    );
  }

  if (await refExists(info.mainRoot, `refs/heads/${opts.branch}`)) {
    await runGit(cwd, ['switch', '--no-guess', '--', opts.branch]);
    return;
  }

  if (opts.remoteRef) {
    await runGit(cwd, ['switch', '--track', '-c', opts.branch, opts.remoteRef]);
    return;
  }

  throw new Error(`The branch "${opts.branch}" does not exist.`);
}

/** Opens an existing branch checkout in place, or switches the main checkout when the branch is free. */
export async function checkoutBranchFolder(mainRoot: string, branch: string, remoteRef?: string): Promise<string> {
  const existing = (await listWorktrees(mainRoot)).find((w) => w.branch === branch);
  if (existing) {
    if (!fs.existsSync(existing.path)) throw new Error(`The checkout for ${branch} is missing: ${existing.path}.`);
    return existing.path;
  }
  await switchBranch(mainRoot, { branch, remoteRef });
  return mainRoot;
}

export interface FetchRemotesResult {
  remotes: string[];
}

export async function listRemotes(repo: string): Promise<string[]> {
  const out = await runGit(repo, ['remote']);
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Fetches updates from a single remote (when `remoteName` is provided) or all configured remotes.
 * Returns the list of remotes that were fetched (empty when the repository has no remotes).
 */
export async function fetchRemotes(mainRoot: string, remoteName?: string): Promise<FetchRemotesResult> {
  const info = await repoInfo(mainRoot);
  if (!info) throw new Error(`${mainRoot} is not a Git repository.`);

  if (remoteName !== undefined) {
    if (!remoteName || remoteName.startsWith('-')) {
      throw new Error(`Invalid remote name "${remoteName}".`);
    }
    const configured = await listRemotes(info.mainRoot);
    if (!configured.includes(remoteName)) {
      throw new Error(`Remote "${remoteName}" is not configured for this repository.`);
    }
    await runGit(info.mainRoot, ['fetch', remoteName]);
    return { remotes: [remoteName] };
  }

  const configured = await listRemotes(info.mainRoot);
  if (configured.length === 0) {
    return { remotes: [] };
  }
  await runGit(info.mainRoot, ['fetch', '--all']);
  return { remotes: configured };
}

export interface PullRemoteBranchOptions {
  /** Local branch name without the remote prefix (e.g. `feature/x`). */
  branch: string;
  /** Full remote-tracking ref (e.g. `origin/feature/x`). */
  remoteRef: string;
  /** Remote name (e.g. `origin`). Derived from `remoteRef` when omitted. */
  remoteName?: string;
}

export interface PullRemoteBranchResult {
  branch: string;
  remoteRef: string;
  status: 'created' | 'pulled' | 'up-to-date' | 'ahead';
}

function resolveRemoteName(remoteRef: string, branch: string, remoteName?: string): string {
  const candidate =
    remoteName ||
    (remoteRef.endsWith(`/${branch}`) && remoteRef.length > branch.length + 1
      ? remoteRef.slice(0, remoteRef.length - branch.length - 1)
      : remoteRef.indexOf('/') > 0
        ? remoteRef.slice(0, remoteRef.indexOf('/'))
        : '');
  if (!candidate || candidate.startsWith('-')) {
    throw new Error(`Invalid remote branch reference "${remoteRef}".`);
  }
  return candidate;
}

async function isAncestor(repo: string, ancestorRef: string, descendantRef: string): Promise<boolean> {
  try {
    await gitRaw(repo, ['merge-base', '--is-ancestor', ancestorRef, descendantRef]);
    return true;
  } catch (err: any) {
    if (err.code === 1) return false;
    throw err;
  }
}

/**
 * Fetches from the remote, then pulls `opts.remoteRef` into local `opts.branch`:
 * - If `opts.branch` does not exist locally yet, creates a local tracking branch at the fetched remote tip.
 * - If `opts.branch` is checked out (main repo or a linked worktree), runs `git pull` in that checkout.
 * - If `opts.branch` exists locally and is not checked out, fast-forwards it without changing HEAD.
 */
export async function pullRemoteBranch(
  mainRoot: string,
  opts: PullRemoteBranchOptions,
): Promise<PullRemoteBranchResult> {
  const info = await repoInfo(mainRoot);
  if (!info) throw new Error(`${mainRoot} is not a Git repository.`);
  if (!opts.branch || opts.branch.startsWith('-')) {
    throw new Error(`Invalid branch name "${opts.branch}".`);
  }

  const remoteName = resolveRemoteName(opts.remoteRef, opts.branch, opts.remoteName);
  const remoteBranch = opts.remoteRef.startsWith(`${remoteName}/`)
    ? opts.remoteRef.slice(remoteName.length + 1)
    : opts.branch;
  if (!remoteBranch || remoteBranch.startsWith('-')) {
    throw new Error(`Invalid remote branch reference "${opts.remoteRef}".`);
  }
  const fullRemoteRef = `refs/remotes/${remoteName}/${remoteBranch}`;
  const fullLocalRef = `refs/heads/${opts.branch}`;

  // 1. Fetch from the remote first so remote-tracking refs are up to date.
  await runGit(info.mainRoot, ['fetch', remoteName]);

  if (!(await refExists(info.mainRoot, fullRemoteRef))) {
    throw new Error(`Remote branch "${opts.remoteRef}" was not found after fetching from "${remoteName}".`);
  }

  // 2. If no local branch exists yet, create a local tracking branch without switching HEAD.
  if (!(await refExists(info.mainRoot, fullLocalRef))) {
    await runGit(info.mainRoot, ['branch', '--track', '--', opts.branch, fullRemoteRef]);
    return { branch: opts.branch, remoteRef: opts.remoteRef, status: 'created' };
  }

  // 3. If the branch is checked out in the main checkout or a linked worktree, pull directly there.
  const checkedOut = (await listWorktrees(info.mainRoot)).find((w) => w.branch === opts.branch);
  if (checkedOut) {
    if (!fs.existsSync(checkedOut.path)) {
      throw new Error(`The checkout for "${opts.branch}" is missing: ${checkedOut.path}.`);
    }
    const beforeSha = await runGit(checkedOut.path, ['rev-parse', 'HEAD']);
    await runGit(checkedOut.path, ['pull', remoteName, `refs/heads/${remoteBranch}`]);
    const [afterSha, remoteSha] = await Promise.all([
      runGit(checkedOut.path, ['rev-parse', 'HEAD']),
      runGit(info.mainRoot, ['rev-parse', fullRemoteRef]),
    ]);
    if (beforeSha !== afterSha) {
      return { branch: opts.branch, remoteRef: opts.remoteRef, status: 'pulled' };
    }
    if (afterSha !== remoteSha && (await isAncestor(info.mainRoot, remoteSha, afterSha))) {
      return { branch: opts.branch, remoteRef: opts.remoteRef, status: 'ahead' };
    }
    return { branch: opts.branch, remoteRef: opts.remoteRef, status: 'up-to-date' };
  }

  // 4. Local branch exists but isn't checked out: fast-forward it safely without modifying HEAD.
  const [localSha, remoteSha] = await Promise.all([
    runGit(info.mainRoot, ['rev-parse', fullLocalRef]),
    runGit(info.mainRoot, ['rev-parse', fullRemoteRef]),
  ]);
  if (localSha === remoteSha) {
    return { branch: opts.branch, remoteRef: opts.remoteRef, status: 'up-to-date' };
  }
  if (await isAncestor(info.mainRoot, localSha, remoteSha)) {
    await runGit(info.mainRoot, [
      'update-ref',
      '-m',
      `pull ${opts.remoteRef}: fast-forward`,
      fullLocalRef,
      remoteSha,
      localSha,
    ]);
    return { branch: opts.branch, remoteRef: opts.remoteRef, status: 'pulled' };
  }
  if (await isAncestor(info.mainRoot, remoteSha, localSha)) {
    return { branch: opts.branch, remoteRef: opts.remoteRef, status: 'ahead' };
  }
  throw new Error(
    `Local branch "${opts.branch}" has diverged from ${opts.remoteRef}. Check out "${opts.branch}" first to merge or rebase it.`,
  );
}

/** Default branch: origin/HEAD, then master, then main, then the current branch. */
export async function defaultBranch(repo: string): Promise<string> {
  try {
    const head = await runGit(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (head) return head.replace(/^origin\//, '');
  } catch {
    // no origin/HEAD
  }
  for (const candidate of ['master', 'main']) {
    if (await refExists(repo, `refs/heads/${candidate}`)) return candidate;
  }
  return (await repoInfo(repo))?.branch ?? 'master';
}

export function branchSlug(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'branch';
}

/** `<parent>/<repo>.worktrees/<slug>`, or `<override>/<repo>/<slug>` when a worktrees folder is configured. */
export function defaultWorktreePath(mainRoot: string, branch: string, override?: string): string {
  const name = path.basename(mainRoot);
  const slug = branchSlug(branch);
  return override ? path.join(override, name, slug) : path.join(path.dirname(mainRoot), `${name}.worktrees`, slug);
}

export interface AddWorktreeOptions {
  branch: string;
  path: string;
  newBranch?: boolean;
  base?: string;
  /** Remote branch ref to track under a new local branch named `branch` (when local doesn't exist yet). */
  remoteRef?: string;
}

/**
 * Creates a worktree for `branch` and returns its folder, with `created: true`. If the branch is already
 * checked out somewhere (the main checkout or another worktree), returns that folder with `created: false`.
 * A worktree whose folder was deleted by hand is pruned and created again.
 */
export async function addWorktree(repo: string, opts: AddWorktreeOptions): Promise<{ path: string; created: boolean }> {
  if (!opts.newBranch) {
    const existing = (await listAllBranches(repo)).local.find((b) => b.name === opts.branch);
    if (existing?.checkedOutAt) {
      if (fs.existsSync(existing.checkedOutAt)) return { path: existing.checkedOutAt, created: false };
      await runGit(repo, ['worktree', 'prune']);
    }
  }
  const target = path.resolve(opts.path);
  const localExists = await refExists(repo, `refs/heads/${opts.branch}`);
  if (opts.newBranch) {
    await runGit(repo, ['worktree', 'add', '-b', opts.branch, target, opts.base ?? 'HEAD']);
  } else if (opts.remoteRef && !localExists) {
    await runGit(repo, ['worktree', 'add', '--track', '-b', opts.branch, target, opts.remoteRef]);
  } else {
    await runGit(repo, ['worktree', 'add', target, opts.branch]);
  }
  return { path: target, created: true };
}

/** True when the checkout has staged, unstaged or untracked changes. */
export async function isDirty(cwd: string): Promise<boolean> {
  return (await runGit(cwd, ['status', '--porcelain', '--untracked-files=all'])).length > 0;
}

/** Releases a linked worktree's branch without moving HEAD or discarding any local changes. */
export async function detachWorktree(mainRoot: string, folder: string, expectedBranch: string): Promise<void> {
  const info = await repoInfo(folder);
  if (!info || !samePath(info.mainRoot, mainRoot) || !samePath(info.toplevel, folder) || samePath(folder, mainRoot)) {
    throw new Error('Only a linked worktree of this project can be detached. The main checkout is kept unchanged.');
  }
  const registered = (await listWorktrees(mainRoot)).find((w) => samePath(w.path, folder));
  if (registered?.branch !== expectedBranch || (await currentBranch(folder)) !== expectedBranch) {
    throw new Error('The worktree branch changed. Refresh the panel and try again.');
  }
  await runGit(folder, ['switch', '--detach']);
}

/** Removes a worktree folder. The branch itself is never deleted. */
export async function removeWorktree(repo: string, worktreePath: string, force: boolean): Promise<void> {
  await runGit(repo, ['worktree', 'remove', ...(force ? ['--force'] : []), path.resolve(worktreePath)]);
}

/**
 * Removes a worktree folder the user agreed to remove. Retries while a just-closed process still holds the
 * folder (Windows), and finishes the job when git already unlinked the worktree but couldn't delete the folder.
 * Refuses the main checkout and any folder that is its own repository. The branch is always kept.
 */
export async function removeWorktreeRobust(
  repo: string,
  folder: string,
  force: boolean,
  attempts = 12,
  delayMs = 500,
): Promise<void> {
  const mainRoot = (await repoInfo(repo))?.mainRoot ?? path.resolve(repo);
  const fatal = (message: string) => Object.assign(new Error(message), { fatal: true });
  if (samePath(folder, mainRoot)) throw fatal('Refusing to remove the main checkout.');
  if (!(await listWorktrees(mainRoot)).some((w) => samePath(w.path, folder))) {
    throw fatal(`${folder} isn't a worktree of ${mainRoot}, so it wasn't removed.`);
  }
  let gitStartedRemoval = false;
  for (let i = 1; ; i++) {
    try {
      const gitEntry = path.join(folder, '.git');
      if (fs.existsSync(gitEntry)) {
        if (fs.statSync(gitEntry).isDirectory()) throw fatal(`${folder} is a separate repository, not a worktree.`);
        gitStartedRemoval = true;
        await removeWorktree(mainRoot, folder, force);
      } else if (fs.existsSync(folder)) {
        if (!gitStartedRemoval) {
          throw fatal(
            `${folder} is missing its .git link, so it wasn't removed. Delete it yourself if you no longer need it.`,
          );
        }
        fs.rmSync(folder, { recursive: true, force: true });
      }
      await runGit(mainRoot, ['worktree', 'prune']);
      if (!fs.existsSync(folder)) return;
      throw new Error(`${folder} still exists`);
    } catch (err: any) {
      if (err?.fatal || /modified or untracked files/i.test(String(err?.message)) || i >= attempts) throw err;
      await sleep(delayMs);
    }
  }
}

export interface ChangedFile {
  status: 'A' | 'M' | 'D' | 'R';
  /** Path relative to the checkout root, forward slashes. */
  path: string;
  oldPath?: string;
}

function parseNumstatZ(raw: string): { added: number; removed: number; files: Set<string> } {
  let added = 0;
  let removed = 0;
  const files = new Set<string>();
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; ) {
    const entry = parts[i++];
    if (!entry) continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(entry);
    if (!match) continue;
    const [, a, r, p] = match;
    if (a !== '-') added += Number(a);
    if (r !== '-') removed += Number(r);
    if (p) {
      files.add(p);
    } else {
      // Rename entry with -z: empty path field followed by oldPath\0newPath\0
      const oldPath = parts[i++];
      const newPath = parts[i++];
      files.add(newPath || oldPath || '');
    }
  }
  return { added, removed, files };
}

function countUntrackedLines(filePath: string): number {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return 0;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_UNTRACKED_BYTES) return 0;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return 0;
  }
  // Treat files containing a NUL byte in the first 8KB as binary.
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return 0;
  }
  let lines = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) lines++;
  }
  if (buf[buf.length - 1] !== 0x0a) lines++;
  return lines;
}

/**
 * Uncommitted working-tree line changes (staged + unstaged + untracked files) relative to HEAD.
 * Handles repositories with no commits yet (unborn HEAD) gracefully.
 */
export async function uncommittedDiffStats(cwd: string): Promise<DiffStats> {
  let added = 0;
  let removed = 0;
  const files = new Set<string>();

  if (await hasHeadCommit(cwd)) {
    const tracked = parseNumstatZ(await gitRaw(cwd, ['diff', 'HEAD', '--numstat', '-M', '-z']));
    added += tracked.added;
    removed += tracked.removed;
    for (const f of tracked.files) files.add(f);
  } else {
    const cached = parseNumstatZ(await gitRaw(cwd, ['diff', '--cached', '--numstat', '-M', '-z']));
    const unstaged = parseNumstatZ(await gitRaw(cwd, ['diff', '--numstat', '-M', '-z']));
    added += cached.added + unstaged.added;
    removed += cached.removed + unstaged.removed;
    for (const f of cached.files) files.add(f);
    for (const f of unstaged.files) files.add(f);
  }

  const untracked = (await gitRaw(cwd, ['ls-files', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean);
  for (const rel of untracked) {
    files.add(rel);
    added += countUntrackedLines(path.join(cwd, rel));
  }

  return { added, removed, files: files.size, dirty: files.size > 0 };
}

function parseNameStatusZ(raw: string): ChangedFile[] {
  const parts = raw.split('\0').filter((p) => p !== '');
  const files: ChangedFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    const kind = code[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = parts[i++];
      const newPath = parts[i++];
      files.push(kind === 'R' ? { status: 'R', path: newPath, oldPath } : { status: 'A', path: newPath });
    } else {
      const p = parts[i++];
      files.push({ status: kind === 'A' ? 'A' : kind === 'D' ? 'D' : 'M', path: p });
    }
  }
  return files;
}

/** Working-tree changes (staged, unstaged, and untracked files) against HEAD (or empty tree when HEAD is unborn). */
export async function uncommittedChangedFiles(cwd: string): Promise<ChangedFile[]> {
  const hasHead = await hasHeadCommit(cwd);
  const byPath = new Map<string, ChangedFile>();
  if (hasHead) {
    for (const f of parseNameStatusZ(await gitRaw(cwd, ['diff', '--name-status', '-M', '-z', 'HEAD']))) {
      byPath.set(f.path, f);
    }
  } else {
    for (const f of parseNameStatusZ(await gitRaw(cwd, ['diff', '--cached', '--name-status', '-M', '-z']))) {
      byPath.set(f.path, f);
    }
    for (const f of parseNameStatusZ(await gitRaw(cwd, ['diff', '--name-status', '-M', '-z']))) {
      if (!byPath.has(f.path)) byPath.set(f.path, f);
    }
  }
  const untracked = (await gitRaw(cwd, ['ls-files', '--others', '--exclude-standard', '-z']))
    .split('\0')
    .filter(Boolean);
  for (const p of untracked) {
    if (!byPath.has(p)) byPath.set(p, { status: 'A', path: p });
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Contents of `relPath` at `ref`, exactly as committed. */
export async function showFile(cwd: string, ref: string, relPath: string): Promise<string> {
  return gitRaw(cwd, ['show', `${ref}:${relPath.replace(/\\/g, '/')}`]);
}

export interface CommitRef {
  kind: CommitRefKind;
  /** Display name (e.g. `master`, `origin/master`, `v0.1.0`, or `HEAD` when detached). */
  name: string;
  /** True when HEAD points to this ref (e.g. `HEAD -> master` or detached `HEAD`). */
  isHead: boolean;
  /** True when this local branch is checked out in a linked worktree. */
  isWorktree?: boolean;
}

export interface CommitLogEntry {
  hash: string;
  shortHash: string;
  parents: string[];
  subject: string;
  author: string;
  /** Author Unix timestamp in seconds. */
  authorTimestamp: number;
  refs: CommitRef[];
}

export interface CommitLogPage {
  commits: CommitLogEntry[];
  hasMore: boolean;
}

export interface CommitFileChange extends ChangedFile {
  added?: number;
  removed?: number;
}

export interface CommitDetails {
  hash: string;
  shortHash: string;
  parents: string[];
  subject: string;
  body: string;
  author: string;
  authorEmail: string;
  authorTimestamp: number;
  files: CommitFileChange[];
}

const HASH_RE = /^[0-9a-fA-F]{4,64}$/;

function assertCommitHash(hash: string): string {
  const trimmed = hash.trim();
  if (!HASH_RE.test(trimmed)) {
    throw new Error(`Invalid commit hash "${hash}".`);
  }
  return trimmed;
}

function parseDecorations(raw: string, worktreeBranches: ReadonlySet<string>): CommitRef[] {
  if (!raw.trim()) return [];
  const refs: CommitRef[] = [];
  for (const part of raw.split(', ')) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith('HEAD -> refs/heads/')) {
      const name = token.slice('HEAD -> refs/heads/'.length);
      if (name) refs.push({ kind: 'local', name, isHead: true });
    } else if (token === 'HEAD') {
      refs.push({ kind: 'head', name: 'HEAD', isHead: true });
    } else if (token.startsWith('refs/heads/')) {
      const name = token.slice('refs/heads/'.length);
      if (name) {
        refs.push({
          kind: 'local',
          name,
          isHead: false,
          ...(worktreeBranches.has(name) ? { isWorktree: true } : {}),
        });
      }
    } else if (token.startsWith('refs/remotes/')) {
      const short = token.slice('refs/remotes/'.length);
      const slash = short.indexOf('/');
      if (slash > 0 && short.slice(slash + 1) !== 'HEAD') {
        refs.push({ kind: 'remote', name: short, isHead: false });
      }
    } else if (token.startsWith('tag: refs/tags/')) {
      const name = token.slice('tag: refs/tags/'.length);
      if (name) refs.push({ kind: 'tag', name, isHead: false });
    }
  }

  const order = (r: CommitRef): number => {
    if (r.isHead) return 0;
    if (r.kind === 'local' && r.isWorktree) return 1;
    if (r.kind === 'local') return 2;
    if (r.kind === 'tag') return 3;
    return 4;
  };
  refs.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
  return refs;
}

/**
 * Lists topologically ordered commits for the Git Tree graph (`all` branches/remotes/tags or `current` HEAD),
 * returning up to `limit` commits and `hasMore` when additional history exists.
 */
export async function listCommitLog(
  cwd: string,
  opts: { scope?: CommitGraphScope; limit?: number } = {},
): Promise<CommitLogPage> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const targetRoot = info.toplevel;
  if (!(await hasHeadCommit(targetRoot))) {
    return { commits: [], hasMore: false };
  }

  const scope = opts.scope ?? 'all';
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 2000));
  const worktrees = await listWorktrees(info.mainRoot);
  const worktreeBranches = new Set<string>();
  for (const wt of worktrees) {
    if (wt.branch && !samePath(wt.path, targetRoot)) {
      worktreeBranches.add(wt.branch);
    }
  }

  const scopeArgs = scope === 'current' ? ['HEAD'] : ['--branches', '--remotes', '--tags', 'HEAD'];
  const raw = await gitRaw(targetRoot, [
    'log',
    '--topo-order',
    '--decorate=full',
    `--max-count=${limit + 1}`,
    '--format=%x1e%H%x00%h%x00%P%x00%an%x00%at%x00%D%x00%s',
    ...scopeArgs,
  ]);

  const commits: CommitLogEntry[] = [];
  for (const record of raw.split('\x1e')) {
    const trimmed = record.replace(/^\r?\n+|\r?\n+$/g, '');
    if (!trimmed) continue;
    const [hash, shortHash, parentsRaw, author, tsRaw, decoRaw, ...subjectParts] = trimmed.split('\0');
    if (!hash) continue;
    const subject = subjectParts.join('\0').trimEnd();
    commits.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      parents: parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [],
      subject,
      author: author ?? '',
      authorTimestamp: Number.parseInt(tsRaw ?? '0', 10) || 0,
      refs: parseDecorations(decoRaw ?? '', worktreeBranches),
    });
  }

  const hasMore = commits.length > limit;
  return {
    commits: hasMore ? commits.slice(0, limit) : commits,
    hasMore,
  };
}

function parsePerFileNumstatZ(raw: string): Map<string, { added?: number; removed?: number }> {
  const map = new Map<string, { added?: number; removed?: number }>();
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; ) {
    const entry = parts[i++];
    if (!entry) continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(entry);
    if (!match) continue;
    const [, a, r, p] = match;
    const added = a === '-' ? undefined : Number(a);
    const removed = r === '-' ? undefined : Number(r);
    if (p) {
      map.set(p, { added, removed });
    } else {
      const oldPath = parts[i++];
      const newPath = parts[i++];
      const key = newPath || oldPath;
      if (key) map.set(key, { added, removed });
    }
  }
  return map;
}

/** Returns full commit metadata and first-parent changed files (with line counts) for `hash`. */
export async function getCommitDetails(mainRoot: string, hash: string): Promise<CommitDetails> {
  const info = await repoInfo(mainRoot);
  if (!info) throw new Error(`${mainRoot} is not a Git repository.`);
  const cleanHash = assertCommitHash(hash);

  const metaRaw = await gitRaw(info.mainRoot, [
    'show',
    '-s',
    '--format=%H%x00%h%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%b',
    cleanHash,
  ]);
  const [fullHash, shortHash, parentsRaw, author, authorEmail, tsRaw, subject, ...bodyParts] = metaRaw.split('\0');
  const resolvedHash = fullHash || cleanHash;
  const parents = parentsRaw ? parentsRaw.split(' ').filter(Boolean) : [];
  const firstParent = parents[0];

  const [nameStatusRaw, numstatRaw] = firstParent
    ? await Promise.all([
        gitRaw(info.mainRoot, ['diff', '-M', '-z', '--name-status', firstParent, resolvedHash]),
        gitRaw(info.mainRoot, ['diff', '-M', '-z', '--numstat', firstParent, resolvedHash]),
      ])
    : await Promise.all([
        gitRaw(info.mainRoot, ['diff-tree', '--no-commit-id', '-r', '-M', '-z', '--root', '--name-status', resolvedHash]),
        gitRaw(info.mainRoot, ['diff-tree', '--no-commit-id', '-r', '-M', '-z', '--root', '--numstat', resolvedHash]),
      ]);

  const body = bodyParts.join('\0').trim();
  const stats = parsePerFileNumstatZ(numstatRaw);
  const files: CommitFileChange[] = parseNameStatusZ(nameStatusRaw)
    .map((f) => {
      const s = stats.get(f.path);
      return {
        ...f,
        ...(s?.added !== undefined ? { added: s.added } : {}),
        ...(s?.removed !== undefined ? { removed: s.removed } : {}),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    hash: resolvedHash,
    shortHash: shortHash || cleanHash.slice(0, 7),
    parents,
    subject: (subject ?? '').trimEnd(),
    body,
    author: author ?? '',
    authorEmail: authorEmail ?? '',
    authorTimestamp: Number.parseInt(tsRaw ?? '0', 10) || 0,
    files,
  };
}

/** Creates a new local branch pointing to `commitHash` without switching HEAD or modifying working trees. */
export async function createBranchAtCommit(mainRoot: string, branchName: string, commitHash: string): Promise<void> {
  const info = await repoInfo(mainRoot);
  if (!info) throw new Error(`${mainRoot} is not a Git repository.`);
  const trimmed = branchName.trim();
  if (!trimmed || trimmed.startsWith('-')) {
    throw new Error(`Invalid branch name "${branchName}".`);
  }
  const cleanHash = assertCommitHash(commitHash);
  await runGit(info.mainRoot, ['check-ref-format', '--branch', trimmed]);
  if (await refExists(info.mainRoot, `refs/heads/${trimmed}`)) {
    throw new Error(`Branch "${trimmed}" already exists.`);
  }
  await runGit(info.mainRoot, ['branch', '--', trimmed, cleanHash]);
}

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const STASH_REF_RE = /^stash@\{\d+\}$/;

function assertStashRef(ref: string): string {
  const trimmed = ref.trim();
  if (!STASH_REF_RE.test(trimmed)) {
    throw new Error(`Invalid stash reference "${ref}".`);
  }
  return trimmed;
}

function isPathInsideRoot(root: string, relPath: string): string | undefined {
  if (!relPath) return undefined;
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const firstSegment = rel.split(path.sep)[0];
  if (firstSegment.toLowerCase() === '.git') return undefined;
  return resolvedTarget;
}

/** Parses `git status --porcelain=v1 -z -uall` into structured working-tree file entries. */
export function parsePorcelainStatusZ(raw: string): WorkingFileChange[] {
  const entries = raw.split('\0');
  const files: WorkingFileChange[] = [];
  for (let i = 0; i < entries.length; ) {
    const entry = entries[i++];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (!filePath) continue;
    let oldPath: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      oldPath = entries[i++] || undefined;
    }
    if (x === '!' && y === '!') continue;

    const xy = `${x}${y}`;
    const conflicted = UNMERGED_CODES.has(xy);
    const untracked = x === '?' && y === '?';
    const staged = !untracked && !conflicted && x !== ' ' && x !== '?';
    const unstaged = untracked || conflicted || (y !== ' ' && y !== '?');

    let status: WorkingFileStatus;
    if (conflicted) status = 'C';
    else if (untracked) status = 'U';
    else if (x === 'R' || y === 'R') status = 'R';
    else if (x === 'D' || y === 'D') status = 'D';
    else if (x === 'A' || y === 'A') status = 'A';
    else status = 'M';

    files.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      status,
      indexStatus: x,
      worktreeStatus: y,
      staged,
      unstaged,
      untracked,
      conflicted,
    });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function mergePerFileStats(
  a: Map<string, { added?: number; removed?: number }>,
  b: Map<string, { added?: number; removed?: number }>,
): Map<string, { added?: number; removed?: number }> {
  const merged = new Map(a);
  for (const [k, v] of b) {
    const prev = merged.get(k);
    if (!prev) {
      merged.set(k, v);
    } else {
      merged.set(k, {
        added: prev.added !== undefined || v.added !== undefined ? (prev.added ?? 0) + (v.added ?? 0) : undefined,
        removed:
          prev.removed !== undefined || v.removed !== undefined ? (prev.removed ?? 0) + (v.removed ?? 0) : undefined,
      });
    }
  }
  return merged;
}

/**
 * Lists all working-tree changes (staged, unstaged, partially staged, untracked, conflicted)
 * along with per-file `+added/-removed` line counts.
 */
export async function listWorkingChanges(cwd: string): Promise<WorkingFileChange[]> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const root = info.toplevel;

  const [statusRaw, hasHead] = await Promise.all([
    gitRaw(root, ['status', '--porcelain=v1', '-z', '-uall']),
    hasHeadCommit(root),
  ]);
  const files = parsePorcelainStatusZ(statusRaw);
  if (files.length === 0) return [];

  let stats: Map<string, { added?: number; removed?: number }>;
  if (hasHead) {
    stats = parsePerFileNumstatZ(await gitRaw(root, ['diff', 'HEAD', '--numstat', '-M', '-z']));
  } else {
    const [cachedRaw, unstagedRaw] = await Promise.all([
      gitRaw(root, ['diff', '--cached', '--numstat', '-M', '-z']),
      gitRaw(root, ['diff', '--numstat', '-M', '-z']),
    ]);
    stats = mergePerFileStats(parsePerFileNumstatZ(cachedRaw), parsePerFileNumstatZ(unstagedRaw));
  }

  return files.map((f) => {
    if (f.untracked) {
      const added = countUntrackedLines(path.join(root, f.path));
      return added > 0 ? { ...f, added, removed: 0 } : f;
    }
    const s = stats.get(f.path);
    return {
      ...f,
      ...(s?.added !== undefined ? { added: s.added } : {}),
      ...(s?.removed !== undefined ? { removed: s.removed } : {}),
    };
  });
}

function normalizeGitPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const p = raw.replace(/\\/g, '/').trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** Stages the specified paths (modifications, additions, deletions, and untracked files). */
export async function stageFiles(cwd: string, paths: string[]): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const clean = normalizeGitPaths(paths);
  if (clean.length === 0) return;
  await runGit(info.toplevel, ['add', '-A', '--', ...clean]);
}

/** Unstages the specified paths without modifying the working tree. */
export async function unstageFiles(cwd: string, paths: string[]): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const clean = normalizeGitPaths(paths);
  if (clean.length === 0) return;
  if (await hasHeadCommit(info.toplevel)) {
    await runGit(info.toplevel, ['reset', '-q', 'HEAD', '--', ...clean]);
  } else {
    await runGit(info.toplevel, ['rm', '--cached', '--ignore-unmatch', '-r', '--', ...clean]);
  }
}

/** Stages all modified, deleted, and untracked files in the checkout. */
export async function stageAll(cwd: string): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  await runGit(info.toplevel, ['add', '-A']);
}

/** Unstages all currently staged files without modifying the working tree. */
export async function unstageAll(cwd: string): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  if (await hasHeadCommit(info.toplevel)) {
    await runGit(info.toplevel, ['reset', '-q', 'HEAD']);
  } else {
    await runGit(info.toplevel, ['read-tree', '--empty']);
  }
}

async function fileExistsInHead(root: string, relPath: string): Promise<boolean> {
  try {
    await gitRaw(root, ['cat-file', '-e', `HEAD:${relPath.replace(/\\/g, '/')}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Discards uncommitted working-tree and index changes (either for `targetPaths` or for the entire checkout
 * when `targetPaths` is omitted). Permanently removes untracked/newly-added files included in the selection.
 */
export async function discardWorkingChanges(cwd: string, targetPaths?: string[]): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const root = info.toplevel;
  const hasHead = await hasHeadCommit(root);
  const changes = await listWorkingChanges(root);
  if (changes.length === 0) return;

  if (!targetPaths) {
    if (hasHead) {
      await runGit(root, ['reset', '--hard', 'HEAD']);
      await runGit(root, ['clean', '-fd']);
    } else {
      await runGit(root, ['read-tree', '--empty']);
      for (const f of changes) {
        const abs = isPathInsideRoot(root, f.path);
        if (abs && fs.existsSync(abs)) {
          fs.rmSync(abs, { recursive: true, force: true });
        }
      }
    }
    return;
  }

  const wanted = new Set(normalizeGitPaths(targetPaths));
  const selected = changes.filter((f) => wanted.has(f.path));
  if (selected.length === 0) return;

  const toDeleteDisk: string[] = [];
  const toRemoveIndex: string[] = [];
  const toRestoreFromHead: string[] = [];
  const toUnstageBeforeRestore: string[] = [];

  for (const f of selected) {
    if (f.untracked) {
      toDeleteDisk.push(f.path);
      continue;
    }
    if (!hasHead) {
      toRemoveIndex.push(f.path);
      toDeleteDisk.push(f.path);
      continue;
    }
    if (f.indexStatus === 'R' && f.oldPath) {
      toUnstageBeforeRestore.push(f.oldPath, f.path);
      toRestoreFromHead.push(f.oldPath);
      if (await fileExistsInHead(root, f.path)) {
        toRestoreFromHead.push(f.path);
      } else {
        toDeleteDisk.push(f.path);
      }
      continue;
    }
    if (f.indexStatus === 'A' || !(await fileExistsInHead(root, f.path))) {
      toRemoveIndex.push(f.path);
      toDeleteDisk.push(f.path);
      continue;
    }
    toRestoreFromHead.push(f.path);
  }

  const uniqueUnstage = normalizeGitPaths(toUnstageBeforeRestore);
  if (uniqueUnstage.length > 0) {
    await runGit(root, ['reset', '-q', 'HEAD', '--', ...uniqueUnstage]);
  }
  const uniqueRemoveIndex = normalizeGitPaths(toRemoveIndex);
  if (uniqueRemoveIndex.length > 0) {
    await runGit(root, ['rm', '--cached', '--force', '--ignore-unmatch', '-r', '--', ...uniqueRemoveIndex]);
  }
  const uniqueRestore = normalizeGitPaths(toRestoreFromHead);
  if (uniqueRestore.length > 0) {
    await runGit(root, ['checkout', 'HEAD', '--', ...uniqueRestore]);
  }
  for (const rel of normalizeGitPaths(toDeleteDisk)) {
    const abs = isPathInsideRoot(root, rel);
    if (abs && fs.existsSync(abs)) {
      fs.rmSync(abs, { recursive: true, force: true });
    }
  }
}

/** Lists all saved git stashes in newest-first order. */
export async function listStashes(cwd: string): Promise<GitStashEntry[]> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  let raw: string;
  try {
    raw = await gitRaw(info.toplevel, ['stash', 'list', '--format=%gd%x00%gs%x00%ct']);
  } catch {
    return [];
  }
  const entries: GitStashEntry[] = [];
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const [ref, message, tsRaw] = line.split('\0');
    if (!ref || !STASH_REF_RE.test(ref)) continue;
    const idxMatch = /\{(\d+)\}/.exec(ref);
    entries.push({
      ref,
      index: idxMatch ? Number.parseInt(idxMatch[1], 10) : entries.length,
      message: message ?? ref,
      timestamp: Number.parseInt(tsRaw ?? '0', 10) || 0,
    });
  }
  return entries;
}

/** Stashes all uncommitted working changes (including untracked files) with an optional message. */
export async function stashChanges(cwd: string, message?: string): Promise<boolean> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const root = info.toplevel;
  if (!(await hasHeadCommit(root))) {
    throw new Error('Cannot stash changes before the first commit.');
  }
  if (!(await isDirty(root))) return false;
  const trimmed = message?.trim();
  const args = ['stash', 'push', '--include-untracked', ...(trimmed ? ['-m', trimmed] : [])];
  await runGit(root, args);
  return true;
}

/** Applies a saved stash without removing it from the stash list. */
export async function applyStash(cwd: string, ref: string): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  await runGit(info.toplevel, ['stash', 'apply', assertStashRef(ref)]);
}

/** Applies a saved stash and removes it from the stash list when it applies cleanly. */
export async function popStash(cwd: string, ref: string): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  await runGit(info.toplevel, ['stash', 'pop', assertStashRef(ref)]);
}

/** Deletes a saved stash entry from the stash list. */
export async function dropStash(cwd: string, ref: string): Promise<void> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  await runGit(info.toplevel, ['stash', 'drop', assertStashRef(ref)]);
}

/** Creates a commit with currently staged changes and the provided commit message. */
export async function commitChanges(cwd: string, message: string): Promise<{ hash: string; shortHash: string }> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('Enter a commit message.');
  }
  const root = info.toplevel;
  await gitWithInput(root, ['commit', '-F', '-'], `${trimmed}\n`);
  const [hash, shortHash] = await Promise.all([
    runGit(root, ['rev-parse', 'HEAD']),
    runGit(root, ['rev-parse', '--short', 'HEAD']),
  ]);
  return { hash, shortHash };
}

function matchRemoteFromUpstream(upstreamRef: string, remotes: string[]): string | undefined {
  const sorted = [...remotes].sort((a, b) => b.length - a.length);
  for (const r of sorted) {
    if (upstreamRef.startsWith(`${r}/`)) return r;
  }
  const slash = upstreamRef.indexOf('/');
  return slash > 0 ? upstreamRef.slice(0, slash) : undefined;
}

async function leftRightCount(cwd: string, leftRef: string, rightRef: string): Promise<{ left: number; right: number }> {
  try {
    const out = (await runGit(cwd, ['rev-list', '--left-right', '--count', `${leftRef}...${rightRef}`])).trim();
    const [l, r] = out.split(/\s+/);
    const left = Number.parseInt(l ?? '0', 10);
    const right = Number.parseInt(r ?? '0', 10);
    return {
      left: Number.isFinite(left) && left > 0 ? left : 0,
      right: Number.isFinite(right) && right > 0 ? right : 0,
    };
  } catch {
    return { left: 0, right: 0 };
  }
}

/**
 * Computes ahead/behind commit counts and push/publish readiness for the checkout's current branch.
 * - When an upstream is configured, `aheadCount` counts commits in `@{upstream}..HEAD`.
 * - When no upstream is configured yet (new branch), counts commits ahead of matching remote branch
 *   or commits on `HEAD` not yet present on any remote (`HEAD --not --remotes`).
 */
export async function getPushStatus(cwd: string): Promise<GitPushStatus> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const root = info.toplevel;
  const [hasHead, remotes] = await Promise.all([hasHeadCommit(root), listRemotes(root)]);
  const branch = info.branch;
  const detachedHead = !branch;

  if (detachedHead || !hasHead) {
    return {
      branch,
      detachedHead,
      hasHeadCommit: hasHead,
      aheadCount: 0,
      behindCount: 0,
      canPush: false,
      needsPublish: false,
      remotes,
    };
  }

  let upstreamRef: string | undefined;
  try {
    upstreamRef = (await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])) || undefined;
  } catch {
    upstreamRef = undefined;
  }

  if (upstreamRef) {
    const { left: behindCount, right: aheadCount } = await leftRightCount(root, '@{upstream}', 'HEAD');
    const remoteName = matchRemoteFromUpstream(upstreamRef, remotes);
    return {
      branch,
      detachedHead: false,
      hasHeadCommit: true,
      upstreamRef,
      remoteName,
      aheadCount,
      behindCount,
      canPush: true,
      needsPublish: false,
      remotes,
    };
  }

  if (remotes.length === 0) {
    return {
      branch,
      detachedHead: false,
      hasHeadCommit: true,
      aheadCount: 0,
      behindCount: 0,
      canPush: false,
      needsPublish: false,
      remotes,
    };
  }

  const remoteName = remotes.includes('origin') ? 'origin' : [...remotes].sort()[0];
  const candidateRemoteRef = `refs/remotes/${remoteName}/${branch}`;
  let aheadCount = 0;
  let behindCount = 0;
  if (await refExists(root, candidateRemoteRef)) {
    const counts = await leftRightCount(root, candidateRemoteRef, 'HEAD');
    behindCount = counts.left;
    aheadCount = counts.right;
  } else {
    try {
      const out = await runGit(root, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
      const n = Number.parseInt(out.trim(), 10);
      aheadCount = Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      aheadCount = 0;
    }
  }

  return {
    branch,
    detachedHead: false,
    hasHeadCommit: true,
    remoteName,
    aheadCount,
    behindCount,
    canPush: true,
    needsPublish: true,
    remotes,
  };
}

export interface PushBranchResult {
  branch: string;
  remoteName: string;
  published: boolean;
}

/** Pushes the current branch to its upstream (or publishes it with `-u` when no upstream is set yet). */
export async function pushCurrentBranch(cwd: string, opts?: { remoteName?: string }): Promise<PushBranchResult> {
  const info = await repoInfo(cwd);
  if (!info) throw new Error(`${cwd} is not a Git repository.`);
  const root = info.toplevel;
  const status = await getPushStatus(root);
  if (status.detachedHead || !status.branch) {
    throw new Error('Cannot push from a detached HEAD. Check out a branch first.');
  }
  if (!status.hasHeadCommit) {
    throw new Error('Cannot push before making at least one commit.');
  }
  if (status.remotes.length === 0) {
    throw new Error('No remote repository is configured.');
  }

  if (!status.needsPublish && status.upstreamRef) {
    await runGit(root, ['push']);
    return { branch: status.branch, remoteName: status.remoteName ?? status.remotes[0], published: false };
  }

  const targetRemote = opts?.remoteName ?? status.remoteName ?? status.remotes[0];
  if (!targetRemote || targetRemote.startsWith('-') || !status.remotes.includes(targetRemote)) {
    throw new Error(`Remote "${targetRemote}" is not configured for this repository.`);
  }
  await runGit(root, ['push', '-u', targetRemote, 'HEAD']);
  return { branch: status.branch, remoteName: targetRemote, published: true };
}
