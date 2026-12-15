import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AntigravitySummaryEntry {
  id: string;
  workspaceUris: string[];
  title?: string;
  preview?: string;
  stepCount?: number;
  modified?: number;
  isSubagent?: boolean;
  isRunning?: boolean;
  appDataDir?: string;
}

export type AntigravityPresenceState = 'locked' | 'unlocked' | 'missing';

/**
 * Checks whether an Antigravity CLI conversation's presence lockfile (`presence/<id>.lock`) is
 * currently held by an active `agy` process.
 * On Windows, `agy` holds a mandatory OS lock (`LockFileEx`) so reading the lockfile fails with `EBUSY`.
 * On POSIX, `flock` is advisory so we return `'missing'` and rely on `conversation_summaries.db` status.
 */
export async function checkAntigravityPresence(
  antigravityHome: string,
  id: string,
  platform: NodeJS.Platform = process.platform,
): Promise<AntigravityPresenceState> {
  if (platform !== 'win32') return 'missing';
  const lockPath = path.join(antigravityHome, 'presence', `${id}.lock`);
  try {
    await fs.promises.readFile(lockPath);
    return 'unlocked';
  } catch (err: any) {
    const code = err?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') return 'locked';
    return 'missing';
  }
}

export interface AntigravityAnnotation {
  title?: string;
  archived?: boolean;
}

export interface AntigravityDbReadResult {
  ok: boolean;
  summaries: Map<string, AntigravitySummaryEntry>;
}

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

let cachedSqlite: SqliteModule | null | undefined;

/** Loads Node's built-in `node:sqlite` (Node 22.5+ / VS Code Node 24+) without failing on older Node runtimes. */
export function loadNodeSqlite(): SqliteModule | undefined {
  if (cachedSqlite !== undefined) return cachedSqlite ?? undefined;
  try {
    const modName = 'node:sqlite';
    // Indirect require keeps esbuild from trying to statically bundle `node:sqlite` for older target runtimes.
    const req = typeof require === 'function' ? require : undefined;
    const mod = req ? (req(modName) as SqliteModule) : undefined;
    cachedSqlite = typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    cachedSqlite = null;
  }
  return cachedSqlite ?? undefined;
}

/** Converts an Antigravity `file://` workspace URI (including `%3A` Windows drive letters) or absolute path to a local path. */
export function workspaceUriToPath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(trimmed) ? trimmed : undefined;
}

/** Parses Antigravity SQLite/ISO timestamps (including Go's `YYYY-MM-DD HH:MM:SS.nnnnnnn+00:00`), rejecting zero times. */
export function parseAntigravityTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // Normalize space-separated Go SQLite datetimes to ISO 8601 so `0001-01-01 00:00:00+00:00` does not parse as 2001.
  const normalized = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function unescapePbtxtString(raw: string): string {
  return raw.replace(/\\(["\\nrt])/g, (_, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      default:
        return ch;
    }
  });
}

/** Parses `annotations/<id>.pbtxt` for user-visible `title` and `archived` flags. */
export function parseAntigravityAnnotation(text: string): AntigravityAnnotation {
  const out: AntigravityAnnotation = {};
  const titleMatch = /^\s*title\s*:\s*"((?:[^"\\]|\\.)*)"/m.exec(text);
  if (titleMatch) {
    const cleaned = unescapePbtxtString(titleMatch[1]).trim();
    if (cleaned && cleaned.toLowerCase() !== '(untitled)') out.title = cleaned;
  }
  const archivedMatch = /^\s*archived\s*:\s*(true|false)\b/m.exec(text);
  if (archivedMatch) out.archived = archivedMatch[1] === 'true';
  return out;
}

interface ProtoField {
  field: number;
  wire: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

function readVarint(buf: Uint8Array, start: number, end: number): { value: bigint; next: number } | undefined {
  let value = 0n;
  let shift = 0n;
  let i = start;
  while (i < end && shift < 70n) {
    const b = buf[i++];
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value, next: i };
    shift += 7n;
  }
  return undefined;
}

function decodeProtoFields(buf: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;
  const end = buf.length;
  while (pos < end) {
    const tagRes = readVarint(buf, pos, end);
    if (!tagRes) break;
    pos = tagRes.next;
    const tag = tagRes.value;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (!Number.isSafeInteger(field) || field <= 0) break;

    if (wire === 0) {
      const val = readVarint(buf, pos, end);
      if (!val) break;
      pos = val.next;
      fields.push({ field, wire, varint: val.value });
    } else if (wire === 1) {
      if (pos + 8 > end) break;
      pos += 8;
      fields.push({ field, wire });
    } else if (wire === 2) {
      const lenRes = readVarint(buf, pos, end);
      if (!lenRes) break;
      const len = Number(lenRes.value);
      pos = lenRes.next;
      if (!Number.isSafeInteger(len) || len < 0 || pos + len > end) break;
      fields.push({ field, wire, bytes: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wire === 5) {
      if (pos + 4 > end) break;
      pos += 4;
      fields.push({ field, wire });
    } else {
      break;
    }
  }
  return fields;
}

function decodeUtf8(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || bytes.length === 0) return undefined;
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

function decodeTimestampMs(bytes: Uint8Array | undefined): number | undefined {
  if (!bytes || bytes.length === 0) return undefined;
  let seconds = 0n;
  let nanos = 0n;
  for (const f of decodeProtoFields(bytes)) {
    if (f.field === 1 && f.varint !== undefined) seconds = f.varint;
    else if (f.field === 2 && f.varint !== undefined) nanos = f.varint;
  }
  if (seconds <= 0n) return undefined;
  const ms = seconds * 1000n + nanos / 1_000_000n;
  return ms <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(ms) : undefined;
}

function pushUniqueUri(list: string[], uri: string | undefined): void {
  const cleaned = uri?.trim();
  if (cleaned && !list.includes(cleaned)) list.push(cleaned);
}

function decodeWorkspaceMessage(bytes: Uint8Array | undefined, out: string[]): void {
  if (!bytes || bytes.length === 0) return;
  for (const f of decodeProtoFields(bytes)) {
    if (f.field === 1 && f.bytes) pushUniqueUri(out, decodeUtf8(f.bytes));
  }
}

/** Extracts workspace URIs (and cascade ID if present) from a `trajectory_metadata_blob` / `summary.field17` protobuf. */
export function parseTrajectoryMetadataProto(buf: Uint8Array): { id?: string; workspaceUris: string[] } {
  let id: string | undefined;
  const workspaceUris: string[] = [];
  for (const f of decodeProtoFields(buf)) {
    if (f.field === 1 && f.bytes) {
      decodeWorkspaceMessage(f.bytes, workspaceUris);
    } else if (f.field === 6 && f.bytes) {
      const rawId = decodeUtf8(f.bytes)?.trim();
      if (rawId && UUID.test(rawId)) id = rawId;
    } else if (f.field === 7 && f.bytes) {
      pushUniqueUri(workspaceUris, decodeUtf8(f.bytes));
    }
  }
  return { id, workspaceUris };
}

/** Parses one `CascadeTrajectorySummary` protobuf (used in `conversation_summaries.raw_summary` and `jetbox_summaries_proto.pb`). */
export function parseCascadeSummaryProto(id: string, buf: Uint8Array): AntigravitySummaryEntry {
  let title: string | undefined;
  let preview: string | undefined;
  let stepCount: number | undefined;
  let modified: number | undefined;
  let isRunning: boolean | undefined;
  const workspaceUris: string[] = [];

  for (const f of decodeProtoFields(buf)) {
    if (f.field === 1 && f.bytes) {
      const s = decodeUtf8(f.bytes)?.trim();
      if (s && s.toLowerCase() !== '(untitled)') title = s;
    } else if (f.field === 2 && f.varint !== undefined) {
      const n = Number(f.varint);
      if (Number.isSafeInteger(n) && n >= 0) stepCount = n;
    } else if (f.field === 3 && f.bytes) {
      modified = decodeTimestampMs(f.bytes);
    } else if (f.field === 5 && f.varint !== undefined) {
      if (f.varint === 2n) isRunning = true;
    } else if (f.field === 9 && f.bytes) {
      decodeWorkspaceMessage(f.bytes, workspaceUris);
    } else if (f.field === 15 && f.bytes) {
      for (const sub of decodeProtoFields(f.bytes)) {
        if (sub.field === 1 && sub.bytes) {
          const s = decodeUtf8(sub.bytes)?.trim();
          if (s) preview = s;
        }
      }
    } else if (f.field === 17 && f.bytes) {
      for (const uri of parseTrajectoryMetadataProto(f.bytes).workspaceUris) {
        pushUniqueUri(workspaceUris, uri);
      }
    }
  }

  return { id, workspaceUris, title, preview, stepCount, modified, ...(isRunning ? { isRunning } : {}) };
}

/**
 * Zero-dependency fallback parser for `~/.gemini/antigravity-cli/jetbox_summaries_proto.pb`.
 * Used when `conversation_summaries.db` is absent or `node:sqlite` is unavailable.
 */
export function parseJetboxSummariesProto(buf: Uint8Array): Map<string, AntigravitySummaryEntry> {
  const summaries = new Map<string, AntigravitySummaryEntry>();
  for (const outer of decodeProtoFields(buf)) {
    if (outer.field !== 1 || !outer.bytes) continue;
    let id: string | undefined;
    let payload: Uint8Array | undefined;
    for (const entry of decodeProtoFields(outer.bytes)) {
      if (entry.field === 1 && entry.bytes) id = decodeUtf8(entry.bytes)?.trim();
      else if (entry.field === 2 && entry.bytes) payload = entry.bytes;
    }
    if (!id || !UUID.test(id) || !payload) continue;
    const normId = id.toLowerCase();
    summaries.set(normId, parseCascadeSummaryProto(normId, payload));
  }
  return summaries;
}

function parseWorkspaceUrisColumn(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string') pushUniqueUri(out, item);
    }
    return out;
  } catch {
    return [];
  }
}

function cleanTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === '(untitled)') return undefined;
  return trimmed;
}

/**
 * Reads Antigravity CLI's SQLite index (`conversation_summaries.db`, WAL-aware) via built-in `node:sqlite`.
 * Introspects available columns via `PRAGMA table_info` so future CLI schema additions never break queries.
 */
export function readAntigravitySummariesDb(
  dbPath: string,
  sqlite: SqliteModule | null = loadNodeSqlite() ?? null,
): AntigravityDbReadResult {
  const summaries = new Map<string, AntigravitySummaryEntry>();
  if (!sqlite || !fs.existsSync(dbPath)) return { ok: false, summaries };

  let db: SqliteDatabase | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 500;');
    } catch {
      // Ignore if busy_timeout is unsupported in readOnly mode on a given build.
    }

    const colRows = db.prepare('PRAGMA table_info(conversation_summaries)').all();
    const cols = new Set(colRows.map((r) => String(r.name ?? '')));
    if (!cols.has('conversation_id') || !cols.has('workspace_uris')) {
      return { ok: false, summaries };
    }

    const childIds = new Set<string>();
    const hasParents = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'")
      .get();
    if (hasParents) {
      for (const r of db.prepare('SELECT conversation_id FROM conversation_parents').all()) {
        if (typeof r.conversation_id === 'string' && r.conversation_id) {
          childIds.add(r.conversation_id.trim().toLowerCase());
        }
      }
    }

    const wanted = [
      'conversation_id',
      'title',
      'preview',
      'step_count',
      'last_modified_time',
      'workspace_uris',
      'status',
      'not_fully_idle',
      'parent_conversation_id',
      'nesting_depth',
      'app_data_dir',
      'raw_summary',
    ].filter((c) => cols.has(c));

    const rows = db.prepare(`SELECT ${wanted.join(', ')} FROM conversation_summaries`).all();
    for (const row of rows) {
      const id = typeof row.conversation_id === 'string' ? row.conversation_id.trim().toLowerCase() : '';
      if (!UUID.test(id)) continue;

      const workspaceUris = parseWorkspaceUrisColumn(row.workspace_uris);
      const rowTitle = cleanTitle(row.title);
      const rowPreview = cleanTitle(row.preview);
      let rawSummaryParsed: AntigravitySummaryEntry | undefined;
      if (
        row.raw_summary instanceof Uint8Array &&
        row.raw_summary.length > 0 &&
        (workspaceUris.length === 0 || (!rowTitle && !rowPreview))
      ) {
        rawSummaryParsed = parseCascadeSummaryProto(id, row.raw_summary);
        for (const uri of rawSummaryParsed.workspaceUris) pushUniqueUri(workspaceUris, uri);
      }

      const parentId = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '';
      const nestingDepth = typeof row.nesting_depth === 'number' ? row.nesting_depth : 0;
      const isSubagent = !!parentId || nestingDepth > 0 || childIds.has(id);
      const statusStr = typeof row.status === 'string' ? row.status.trim() : '';
      const notFullyIdle =
        row.not_fully_idle === 1 || row.not_fully_idle === true || row.not_fully_idle === 'true';
      const isRunning = statusStr === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle;
      const stepCount =
        typeof row.step_count === 'number' && Number.isFinite(row.step_count)
          ? row.step_count
          : rawSummaryParsed?.stepCount;
      const appDataDir = typeof row.app_data_dir === 'string' ? row.app_data_dir.trim() : undefined;

      summaries.set(id, {
        id,
        workspaceUris,
        title: rowTitle ?? rawSummaryParsed?.title,
        preview: rowPreview ?? rawSummaryParsed?.preview,
        stepCount,
        modified: parseAntigravityTimestamp(row.last_modified_time) ?? rawSummaryParsed?.modified,
        isSubagent,
        isRunning,
        appDataDir,
      });
    }

    return { ok: true, summaries };
  } catch {
    return { ok: false, summaries: new Map() };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Fallback metadata reader for an individual `conversations/<id>.db` SQLite file when a conversation
 * has not yet been indexed in `conversation_summaries.db` or `jetbox_summaries_proto.pb`.
 */
export function readAntigravityConversationDbMeta(
  id: string,
  dbPath: string,
  sqlite: SqliteModule | null = loadNodeSqlite() ?? null,
): AntigravitySummaryEntry | undefined {
  if (!sqlite || !UUID.test(id) || !fs.existsSync(dbPath)) return undefined;
  let db: SqliteDatabase | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 500;');
    } catch {
      // Ignore
    }

    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name ?? '')),
    );

    let isSubagent = false;
    if (tables.has('parent_references')) {
      const parentCount = db.prepare('SELECT COUNT(*) AS c FROM parent_references').get();
      if (typeof parentCount?.c === 'number' && parentCount.c > 0) isSubagent = true;
    }

    let stepCount: number | undefined;
    if (tables.has('steps')) {
      const countRow = db.prepare('SELECT COUNT(*) AS c FROM steps').get();
      if (typeof countRow?.c === 'number') stepCount = countRow.c;
    }

    const workspaceUris: string[] = [];
    if (tables.has('trajectory_metadata_blob')) {
      const blobRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      if (blobRow?.data instanceof Uint8Array && blobRow.data.length > 0) {
        for (const uri of parseTrajectoryMetadataProto(blobRow.data).workspaceUris) {
          pushUniqueUri(workspaceUris, uri);
        }
      }
    }

    if (workspaceUris.length === 0) return undefined;
    return { id, workspaceUris, stepCount, isSubagent };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore
    }
  }
}
