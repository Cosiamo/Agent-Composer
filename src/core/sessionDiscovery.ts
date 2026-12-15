import * as fs from 'fs';
import * as path from 'path';
import type { HarnessId } from '../types';
import {
  checkAntigravityPresence,
  parseAntigravityAnnotation,
  parseJetboxSummariesProto,
  readAntigravityConversationDbMeta,
  readAntigravitySummariesDb,
  workspaceUriToPath,
  type AntigravityAnnotation,
  type AntigravitySummaryEntry,
} from './antigravitySessions';
import { isInside, normPath } from './paths';
import {
  claudeProjectDir,
  codexNames,
  oneLine,
  readAntigravitySession,
  readClaudeSession,
  readCodexHead,
  readCodexSession,
  type SavedSession,
  type SessionHomes,
} from './sessions';

export const EXTERNAL_SESSION_PREFIX = 'external:';
export const DEFAULT_VISIBLE_EXTERNAL_SESSIONS = 10;

const CONCURRENCY = 16;
const UUID_JSONL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
const ANTIGRAVITY_CONV_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(db|pb)$/i;

export interface DiscoveryProject {
  id: string;
  root: string;
  isGitRepo?: boolean;
  branch?: string;
}

export interface DiscoveredSession extends SavedSession {
  /** Synthetic agent id (`external:<harness>:<sessionId>`) for sidebar actions before promotion. */
  agentId: string;
  /** Associated ProjectRecord id matching this session's `cwd`. */
  projectId: string;
}

/** Canonical deduplication and dismissal key for a CLI session. */
export function sessionKey(harness: HarnessId, sessionId: string): string {
  return `${harness}:${sessionId}`;
}

export function externalAgentId(harness: HarnessId, sessionId: string): string {
  return `${EXTERNAL_SESSION_PREFIX}${harness}:${sessionId}`;
}

export function isExternalAgentId(id: string): boolean {
  return id.startsWith(EXTERNAL_SESSION_PREFIX);
}

/**
 * Formats the cross-branch message when a closed or discovered session's last recorded branch
 * differs from the project's currently checked-out branch.
 */
export function previousBranchNotice(
  sessionBranch: string | undefined,
  project: Pick<DiscoveryProject, 'isGitRepo' | 'branch'> | undefined,
): string | undefined {
  if (!project?.isGitRepo || !sessionBranch) return undefined;
  if (sessionBranch === project.branch) return undefined;
  return `Session was previously in branch ${sessionBranch}`;
}

/**
 * Matches a session's `cwd` to the most specific associated project whose root contains `cwd`.
 * Longest matching root wins so linked worktrees nested inside a repo claim their own sessions.
 */
export function matchProjectForCwd<T extends Pick<DiscoveryProject, 'id' | 'root'>>(
  cwd: string,
  projects: readonly T[],
): T | undefined {
  let best: T | undefined;
  let bestLen = -1;
  for (const p of projects) {
    if (!isInside(cwd, p.root)) continue;
    const len = normPath(p.root).length;
    if (len > bestLen) {
      best = p;
      bestLen = len;
    }
  }
  return best;
}

/** Fast pre-filter for `~/.claude/projects/<dir>` names that could hold sessions inside `root`. */
export function claudeDirMatchesRoot(dirName: string, root: string): boolean {
  const encoded = claudeProjectDir(path.resolve(root)).toLowerCase();
  const candidate = dirName.toLowerCase();
  if (encoded.length >= 200) {
    return candidate.startsWith(encoded.slice(0, 200));
  }
  if (encoded.endsWith('-')) return candidate.startsWith(encoded);
  return candidate === encoded || candidate.startsWith(`${encoded}-`);
}

async function listDir(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function safeStat(file: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(file);
  } catch {
    return undefined;
  }
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

interface ClaudeCacheEntry {
  size: number;
  mtime: number;
  session?: SavedSession;
}

interface CodexCacheEntry {
  size: number;
  mtime: number;
  interactive: boolean;
  cwd?: string;
  namesVersion?: number;
  session?: SavedSession;
}

interface AntigravityConvCacheEntry {
  stamp: string;
  summary?: AntigravitySummaryEntry;
}

interface AntigravityAnnotationCacheEntry {
  size: number;
  mtime: number;
  annotation: AntigravityAnnotation;
}

interface AntigravityTranscriptCacheEntry {
  file: string;
  size: number;
  mtime: number;
  title?: string;
}

/**
 * Discovers resumable Claude Code, Codex, and Antigravity CLI sessions on disk for associated projects.
 * Caches per-file and index metadata keyed by `(size, mtimeMs)` (including SQLite WAL files) so repeated
 * refreshes avoid re-parsing unchanged logs and databases.
 */
export class SessionDiscovery {
  private readonly claudeCache = new Map<string, ClaudeCacheEntry>();
  private readonly codexCache = new Map<string, CodexCacheEntry>();
  private codexIndexStamp: string | undefined;
  private codexNamesVersion = 0;
  private cachedCodexNames = new Map<string, string>();
  private agyDbStamp: string | undefined;
  private agyDbOk = false;
  private agyDbSummaries = new Map<string, AntigravitySummaryEntry>();
  private agyProtoStamp: string | undefined;
  private agyProtoSummaries = new Map<string, AntigravitySummaryEntry>();
  private readonly agyConvCache = new Map<string, AntigravityConvCacheEntry>();
  private readonly agyAnnotationCache = new Map<string, AntigravityAnnotationCacheEntry>();
  private readonly agyTranscriptCache = new Map<string, AntigravityTranscriptCacheEntry>();

  constructor(private readonly homes: SessionHomes) {}

  async discover(projects: readonly DiscoveryProject[]): Promise<Map<string, DiscoveredSession[]>> {
    const byProject = new Map<string, DiscoveredSession[]>();
    for (const p of projects) byProject.set(p.id, []);
    if (projects.length === 0) return byProject;

    const [claudeSessions, codexSessions, antigravitySessions] = await Promise.all([
      this.scanClaude(projects),
      this.scanCodex(projects),
      this.scanAntigravity(projects),
    ]);

    // Deduplicate by (harness, sessionId), keeping the most recently modified transcript if duplicates exist.
    const deduped = new Map<string, DiscoveredSession>();
    for (const s of [...claudeSessions, ...codexSessions, ...antigravitySessions]) {
      const project = matchProjectForCwd(s.cwd, projects);
      if (!project) continue;
      const key = sessionKey(s.harness, s.id);
      const existing = deduped.get(key);
      if (existing && existing.modified >= s.modified) continue;
      deduped.set(key, {
        ...s,
        agentId: externalAgentId(s.harness, s.id),
        projectId: project.id,
      });
    }

    for (const session of deduped.values()) {
      byProject.get(session.projectId)?.push(session);
    }
    for (const list of byProject.values()) {
      list.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id));
    }
    return byProject;
  }

  private async scanClaude(projects: readonly DiscoveryProject[]): Promise<SavedSession[]> {
    const root = path.join(this.homes.claude, 'projects');
    const dirs = await listDir(root);
    const matchingDirs = dirs.filter(
      (d) => d.isDirectory() && projects.some((p) => claudeDirMatchesRoot(d.name, p.root)),
    );

    const files: string[] = [];
    for (const dir of matchingDirs) {
      const dirPath = path.join(root, dir.name);
      for (const entry of await listDir(dirPath)) {
        if (entry.isFile() && UUID_JSONL.test(entry.name)) {
          files.push(path.join(dirPath, entry.name));
        }
      }
    }

    const seen = new Set(files);
    for (const cached of [...this.claudeCache.keys()]) {
      if (!seen.has(cached)) this.claudeCache.delete(cached);
    }

    const sessions = await mapConcurrent(files, CONCURRENCY, async (file) => {
      const stat = await safeStat(file);
      if (!stat?.isFile()) {
        this.claudeCache.delete(file);
        return undefined;
      }
      const prev = this.claudeCache.get(file);
      if (prev && prev.size === stat.size && prev.mtime === stat.mtimeMs) {
        return prev.session;
      }
      const parsed = await readClaudeSession(file).catch(() => undefined);
      this.claudeCache.set(file, { size: stat.size, mtime: stat.mtimeMs, session: parsed });
      return parsed;
    });

    return sessions.filter((s): s is SavedSession => !!s);
  }

  private async refreshCodexNames(): Promise<Map<string, string>> {
    const indexPath = path.join(this.homes.codex, 'session_index.jsonl');
    const stat = await safeStat(indexPath);
    const stamp = stat?.isFile() ? `${stat.size}:${stat.mtimeMs}` : 'missing';
    if (stamp !== this.codexIndexStamp) {
      this.codexIndexStamp = stamp;
      this.codexNamesVersion++;
      this.cachedCodexNames = stat?.isFile() ? await codexNames(this.homes.codex) : new Map();
    }
    return this.cachedCodexNames;
  }

  private async scanCodex(projects: readonly DiscoveryProject[]): Promise<SavedSession[]> {
    const sessionsRoot = path.join(this.homes.codex, 'sessions');
    const files: string[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      const entries = await listDir(dir);
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 4) {
          await walk(full, depth + 1);
        } else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
          files.push(full);
        }
      }
    };
    await walk(sessionsRoot, 0);

    const seen = new Set(files);
    for (const cached of [...this.codexCache.keys()]) {
      if (!seen.has(cached)) this.codexCache.delete(cached);
    }
    if (files.length === 0) return [];

    const names = await this.refreshCodexNames();
    const namesVersion = this.codexNamesVersion;
    const wanted = (cwd: string) => matchProjectForCwd(cwd, projects) !== undefined;

    const sessions = await mapConcurrent(files, CONCURRENCY, async (file) => {
      const stat = await safeStat(file);
      if (!stat?.isFile()) {
        this.codexCache.delete(file);
        return undefined;
      }
      const prev = this.codexCache.get(file);
      if (prev && prev.size === stat.size && prev.mtime === stat.mtimeMs) {
        if (!prev.interactive || !prev.cwd || !wanted(prev.cwd)) return undefined;
        if (prev.namesVersion === namesVersion) return prev.session;
        // File itself is unchanged, but project list or session_index.jsonl changed: parse full session now.
        const parsed = await readCodexSession(file, names, wanted).catch(() => undefined);
        this.codexCache.set(file, {
          size: stat.size,
          mtime: stat.mtimeMs,
          interactive: true,
          cwd: prev.cwd,
          namesVersion,
          session: parsed,
        });
        return parsed;
      }

      const head = await readCodexHead(file).catch(() => ({ interactive: false as const }));
      if (!head.interactive || !head.cwd) {
        this.codexCache.set(file, { size: stat.size, mtime: stat.mtimeMs, interactive: false });
        return undefined;
      }
      if (!wanted(head.cwd)) {
        this.codexCache.set(file, { size: stat.size, mtime: stat.mtimeMs, interactive: true, cwd: head.cwd });
        return undefined;
      }
      const parsed = await readCodexSession(file, names, wanted).catch(() => undefined);
      this.codexCache.set(file, {
        size: stat.size,
        mtime: stat.mtimeMs,
        interactive: true,
        cwd: head.cwd,
        namesVersion,
        session: parsed,
      });
      return parsed;
    });

    return sessions.filter((s): s is SavedSession => !!s);
  }

  private async refreshAntigravityDbSummaries(): Promise<boolean> {
    const dbPath = path.join(this.homes.antigravity, 'conversation_summaries.db');
    const [dbStat, walStat] = await Promise.all([safeStat(dbPath), safeStat(`${dbPath}-wal`)]);
    if (!dbStat?.isFile()) {
      this.agyDbStamp = undefined;
      this.agyDbOk = false;
      this.agyDbSummaries = new Map();
      return false;
    }
    const stamp = `${dbStat.size}:${dbStat.mtimeMs}|${walStat?.isFile() ? `${walStat.size}:${walStat.mtimeMs}` : 'none'}`;
    if (stamp !== this.agyDbStamp) {
      this.agyDbStamp = stamp;
      const res = readAntigravitySummariesDb(dbPath);
      this.agyDbOk = res.ok;
      this.agyDbSummaries = res.summaries;
    }
    return this.agyDbOk;
  }

  private async refreshAntigravityProtoSummaries(): Promise<Map<string, AntigravitySummaryEntry>> {
    const protoPath = path.join(this.homes.antigravity, 'jetbox_summaries_proto.pb');
    const stat = await safeStat(protoPath);
    if (!stat?.isFile()) {
      this.agyProtoStamp = undefined;
      this.agyProtoSummaries = new Map();
      return this.agyProtoSummaries;
    }
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    if (stamp !== this.agyProtoStamp) {
      this.agyProtoStamp = stamp;
      try {
        const buf = await fs.promises.readFile(protoPath);
        this.agyProtoSummaries = parseJetboxSummariesProto(buf);
      } catch {
        this.agyProtoSummaries = new Map();
      }
    }
    return this.agyProtoSummaries;
  }

  private async readCachedAntigravityAnnotation(id: string): Promise<AntigravityAnnotation | undefined> {
    const file = path.join(this.homes.antigravity, 'annotations', `${id}.pbtxt`);
    const stat = await safeStat(file);
    if (!stat?.isFile()) {
      this.agyAnnotationCache.delete(id);
      return undefined;
    }
    const prev = this.agyAnnotationCache.get(id);
    if (prev && prev.size === stat.size && prev.mtime === stat.mtimeMs) return prev.annotation;
    try {
      const text = await fs.promises.readFile(file, 'utf8');
      const annotation = parseAntigravityAnnotation(text);
      this.agyAnnotationCache.set(id, { size: stat.size, mtime: stat.mtimeMs, annotation });
      return annotation;
    } catch {
      this.agyAnnotationCache.delete(id);
      return undefined;
    }
  }

  private async readCachedAntigravityTranscriptTitle(id: string, cwd: string): Promise<string | undefined> {
    const logsDir = path.join(this.homes.antigravity, 'brain', id, '.system_generated', 'logs');
    for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const file = path.join(logsDir, name);
      const stat = await safeStat(file);
      if (!stat?.isFile()) continue;
      const prev = this.agyTranscriptCache.get(id);
      if (prev && prev.file === file && prev.size === stat.size && prev.mtime === stat.mtimeMs) return prev.title;
      const parsed = await readAntigravitySession(file, { id, cwd }).catch(() => undefined);
      this.agyTranscriptCache.set(id, { file, size: stat.size, mtime: stat.mtimeMs, title: parsed?.title });
      return parsed?.title;
    }
    this.agyTranscriptCache.delete(id);
    return undefined;
  }

  private async scanAntigravity(projects: readonly DiscoveryProject[]): Promise<SavedSession[]> {
    const convDir = path.join(this.homes.antigravity, 'conversations');
    const entries = await listDir(convDir);
    const backingFiles = new Map<string, { file: string; kind: 'db' | 'pb' }>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = ANTIGRAVITY_CONV_FILE.exec(entry.name);
      if (!match) continue;
      const id = match[1].toLowerCase();
      const kind = match[2].toLowerCase() as 'db' | 'pb';
      const existing = backingFiles.get(id);
      if (!existing || (existing.kind === 'pb' && kind === 'db')) {
        backingFiles.set(id, { file: path.join(convDir, entry.name), kind });
      }
    }

    if (backingFiles.size === 0) {
      this.agyConvCache.clear();
      this.agyAnnotationCache.clear();
      this.agyTranscriptCache.clear();
      return [];
    }

    for (const id of [...this.agyConvCache.keys()]) {
      if (!backingFiles.has(id)) this.agyConvCache.delete(id);
    }
    for (const id of [...this.agyAnnotationCache.keys()]) {
      if (!backingFiles.has(id)) this.agyAnnotationCache.delete(id);
    }
    for (const id of [...this.agyTranscriptCache.keys()]) {
      if (!backingFiles.has(id)) this.agyTranscriptCache.delete(id);
    }

    const dbOk = await this.refreshAntigravityDbSummaries();
    const primarySummaries = dbOk ? this.agyDbSummaries : await this.refreshAntigravityProtoSummaries();
    let protoFallback: Map<string, AntigravitySummaryEntry> | undefined = dbOk ? undefined : primarySummaries;
    const loadProtoFallback = async () => {
      protoFallback ??= await this.refreshAntigravityProtoSummaries();
      return protoFallback;
    };

    const homeBase = path.basename(this.homes.antigravity).toLowerCase();

    const sessions = await mapConcurrent(
      [...backingFiles.entries()],
      CONCURRENCY,
      async ([id, backing]): Promise<SavedSession | undefined> => {
      let summary = primarySummaries.get(id);
      let backingMtime: number | undefined;

      if (!summary && dbOk) {
        summary = (await loadProtoFallback()).get(id);
      }

      if (!summary && backing.kind === 'db') {
        const [fileStat, walStat] = await Promise.all([safeStat(backing.file), safeStat(`${backing.file}-wal`)]);
        if (!fileStat?.isFile()) {
          this.agyConvCache.delete(id);
          return undefined;
        }
        backingMtime = Math.max(fileStat.mtimeMs, walStat?.isFile() ? walStat.mtimeMs : 0);
        const stamp = `${fileStat.size}:${fileStat.mtimeMs}|${walStat?.isFile() ? `${walStat.size}:${walStat.mtimeMs}` : 'none'}`;
        const prev = this.agyConvCache.get(id);
        if (prev && prev.stamp === stamp) {
          summary = prev.summary;
        } else {
          summary = readAntigravityConversationDbMeta(id, backing.file);
          this.agyConvCache.set(id, { stamp, summary });
        }
      }

      if (!summary || summary.isSubagent || summary.stepCount === 0) return undefined;
      if (summary.appDataDir && summary.appDataDir.toLowerCase() === 'antigravity' && homeBase !== 'antigravity') {
        return undefined;
      }

      let matchedCwd: string | undefined;
      let matchedRootLen = -1;
      for (const uri of summary.workspaceUris) {
        const cwd = workspaceUriToPath(uri);
        if (!cwd) continue;
        const project = matchProjectForCwd(cwd, projects);
        if (!project) continue;
        const rootLen = normPath(project.root).length;
        if (rootLen > matchedRootLen) {
          matchedCwd = cwd;
          matchedRootLen = rootLen;
        }
      }
      if (!matchedCwd) return undefined;

      const presence = await checkAntigravityPresence(this.homes.antigravity, id);
      if (presence === 'locked') return undefined;
      if (summary.isRunning && presence !== 'unlocked') return undefined;

      const annotation = await this.readCachedAntigravityAnnotation(id);
      if (annotation?.archived) return undefined;

      const title =
        annotation?.title ||
        summary.title ||
        summary.preview ||
        (await this.readCachedAntigravityTranscriptTitle(id, matchedCwd));
      if (!title) return undefined;

      let modified = summary.modified;
      if (modified === undefined) {
        if (backingMtime === undefined) {
          const [fileStat, walStat] = await Promise.all([safeStat(backing.file), safeStat(`${backing.file}-wal`)]);
          if (!fileStat?.isFile()) return undefined;
          backingMtime = Math.max(fileStat.mtimeMs, walStat?.isFile() ? walStat.mtimeMs : 0);
        }
        modified = backingMtime;
      }

      return {
        harness: 'antigravity' as const,
        id,
        cwd: matchedCwd,
        title: oneLine(title),
        ...(annotation?.title ? { name: oneLine(annotation.title) } : {}),
        modified,
      };
    });

    return sessions.filter((s): s is SavedSession => !!s);
  }
}
