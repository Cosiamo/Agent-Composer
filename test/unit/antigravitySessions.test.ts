import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
  checkAntigravityPresence,
  loadNodeSqlite,
  parseAntigravityAnnotation,
  parseAntigravityTimestamp,
  parseJetboxSummariesProto,
  parseTrajectoryMetadataProto,
  readAntigravityConversationDbMeta,
  readAntigravitySummariesDb,
  workspaceUriToPath,
} from '../../src/core/antigravitySessions';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ac-agy-'));
const uuid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function encodeVarint(value: bigint | number): Buffer {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  const bytes: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function protoVarint(field: number, value: bigint | number): Buffer {
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 0n), encodeVarint(value)]);
}

function protoBytes(field: number, payload: Buffer | string): Buffer {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 2n), encodeVarint(buf.length), buf]);
}

function encodeTimestamp(ms: number): Buffer {
  const sec = BigInt(Math.floor(ms / 1000));
  const nanos = BigInt((ms % 1000) * 1_000_000);
  return Buffer.concat([protoVarint(1, sec), protoVarint(2, nanos)]);
}

function encodeWorkspace(uri: string): Buffer {
  return protoBytes(1, uri);
}

function encodeCascadeSummary(opts: {
  title?: string;
  stepCount?: number;
  modifiedMs?: number;
  workspaceUris?: string[];
  preview?: string;
  metaWorkspaceUri?: string;
}): Buffer {
  const parts: Buffer[] = [];
  if (opts.title) parts.push(protoBytes(1, opts.title));
  if (opts.stepCount !== undefined) parts.push(protoVarint(2, opts.stepCount));
  if (opts.modifiedMs !== undefined) parts.push(protoBytes(3, encodeTimestamp(opts.modifiedMs)));
  for (const uri of opts.workspaceUris ?? []) {
    parts.push(protoBytes(9, encodeWorkspace(uri)));
  }
  if (opts.preview) parts.push(protoBytes(15, protoBytes(1, opts.preview)));
  if (opts.metaWorkspaceUri) parts.push(protoBytes(17, protoBytes(7, opts.metaWorkspaceUri)));
  return Buffer.concat(parts);
}

function encodeJetboxSummaries(entries: Array<{ id: string; summary: Buffer }>): Buffer {
  return Buffer.concat(
    entries.map((e) => protoBytes(1, Buffer.concat([protoBytes(1, e.id), protoBytes(2, e.summary)]))),
  );
}

test('workspaceUriToPath decodes file URIs, spaces, Windows percent-encoded drive letters, and absolute paths', () => {
  const dir = path.join(os.tmpdir(), 'my project folder');
  const uri = pathToFileURL(dir).href;
  assert.equal(workspaceUriToPath(uri), dir);
  assert.equal(workspaceUriToPath(dir), dir);
  assert.equal(workspaceUriToPath(''), undefined);
  assert.equal(workspaceUriToPath('relative/path'), undefined);
  assert.equal(workspaceUriToPath('https://example.com/repo'), undefined);

  if (process.platform === 'win32') {
    assert.equal(
      workspaceUriToPath('file:///c%3A/Users/Dev/My%20Repo'),
      'c:\\Users\\Dev\\My Repo',
    );
  }
});

test('parseAntigravityTimestamp handles Go SQLite timestamps, ISO strings, and rejects zero times', () => {
  assert.equal(parseAntigravityTimestamp('2026-12-14 17:41:30.3662267+00:00'), 1797270090366);
  assert.equal(parseAntigravityTimestamp('2026-12-14T17:41:30.366Z'), 1797270090366);
  assert.equal(parseAntigravityTimestamp(1797270090366), 1797270090366);
  assert.equal(parseAntigravityTimestamp('0001-01-01 00:00:00+00:00'), undefined);
  assert.equal(parseAntigravityTimestamp(''), undefined);
  assert.equal(parseAntigravityTimestamp(0), undefined);
  assert.equal(parseAntigravityTimestamp('not-a-date'), undefined);
});

test('parseAntigravityAnnotation parses escaped titles, ignores (untitled), and reads archived flag', () => {
  assert.deepEqual(parseAntigravityAnnotation('title:"Fix \\"auth\\" bug\\\\edge"'), {
    title: 'Fix "auth" bug\\edge',
  });
  assert.deepEqual(parseAntigravityAnnotation('title: "(untitled)"\narchived: true\n'), {
    archived: true,
  });
  assert.deepEqual(parseAntigravityAnnotation('title: "Active chat"\narchived: false\n'), {
    title: 'Active chat',
    archived: false,
  });
});

test('parseJetboxSummariesProto and parseTrajectoryMetadataProto decode protobuf wire messages safely', () => {
  const id1 = uuid(1);
  const id2 = uuid(2);
  const dir1 = path.join(os.tmpdir(), 'repo-one');
  const dir2 = path.join(os.tmpdir(), 'repo-two');
  const uri1 = pathToFileURL(dir1).href;
  const uri2 = pathToFileURL(dir2).href;
  const modifiedMs = 1797270090366;

  const buf = encodeJetboxSummaries([
    {
      id: id1,
      summary: encodeCascadeSummary({
        title: 'Debug Antigravity discovery',
        stepCount: 14,
        modifiedMs,
        workspaceUris: [uri1],
        preview: 'Fallback preview text',
      }),
    },
    {
      id: id2,
      summary: encodeCascadeSummary({
        title: '(untitled)',
        stepCount: 4,
        metaWorkspaceUri: uri2,
        preview: 'Preview when title is untitled',
      }),
    },
  ]);

  const parsed = parseJetboxSummariesProto(buf);
  assert.equal(parsed.size, 2);
  const first = parsed.get(id1)!;
  assert.equal(first.title, 'Debug Antigravity discovery');
  assert.equal(first.preview, 'Fallback preview text');
  assert.equal(first.stepCount, 14);
  assert.equal(first.modified, modifiedMs);
  assert.deepEqual(first.workspaceUris, [uri1]);

  const second = parsed.get(id2)!;
  assert.equal(second.title, undefined);
  assert.equal(second.preview, 'Preview when title is untitled');
  assert.deepEqual(second.workspaceUris, [uri2]);

  // Truncated/corrupt buffer does not throw
  assert.equal(parseJetboxSummariesProto(Buffer.from([0xff, 0xff, 0xff])).size, 0);

  const metaBuf = Buffer.concat([
    protoBytes(1, encodeWorkspace(uri1)),
    protoBytes(6, id1),
    protoBytes(7, uri2),
  ]);
  const meta = parseTrajectoryMetadataProto(metaBuf);
  assert.equal(meta.id, id1);
  assert.deepEqual(meta.workspaceUris, [uri1, uri2]);
});

test('readAntigravitySummariesDb reads WAL SQLite databases, detects subagents, and handles missing sqlite cleanly', () => {
  const sqlite = loadNodeSqlite();
  assert.ok(sqlite, 'Node 22+ test runtime exposes built-in node:sqlite');

  const dir = tempDir();
  const dbPath = path.join(dir, 'conversation_summaries.db');
  const repoA = path.join(dir, 'repo-a');
  const uriA = pathToFileURL(repoA).href;
  const idMain = uuid(10);
  const idSubParentCol = uuid(11);
  const idSubTable = uuid(12);
  const idRawOnly = uuid(13);
  const idRunning = uuid(14);

  const writer = new sqlite.DatabaseSync(dbPath);
  writer.exec('PRAGMA journal_mode = WAL;');
  writer.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      not_fully_idle NUMERIC NOT NULL DEFAULT false,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      app_data_dir TEXT NOT NULL DEFAULT '',
      raw_summary BLOB
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);

  const insert = writer.prepare(`
    INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, parent_conversation_id, nesting_depth, app_data_dir, raw_summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.all(idMain, 'Main CLI thread', 'Hello', 12, '2026-12-14 17:41:30.3662267+00:00', JSON.stringify([uriA]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli', null);
  insert.all(idSubParentCol, 'Subagent 1', 'Task', 5, '2026-12-14 17:42:00+00:00', JSON.stringify([uriA]), 'CASCADE_RUN_STATUS_IDLE', 0, idMain, 1, 'antigravity-cli', null);
  insert.all(idSubTable, 'Subagent 2', 'Task', 5, '2026-12-14 17:42:05+00:00', JSON.stringify([uriA]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli', null);
  writer.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').all(idSubTable, idMain);

  const rawBlob = encodeCascadeSummary({ title: 'From raw_summary blob', stepCount: 6, workspaceUris: [uriA] });
  insert.all(idRawOnly, '', '', 6, '2026-12-14 17:43:00+00:00', '[]', 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli', rawBlob);
  insert.all(idRunning, 'Active turn', 'Working', 10, '2026-12-14 17:44:00+00:00', JSON.stringify([uriA]), 'CASCADE_RUN_STATUS_RUNNING', 1, '', 0, 'antigravity-cli', null);

  // Read while writer is still open (WAL frames active!)
  const res = readAntigravitySummariesDb(dbPath);
  assert.equal(res.ok, true);
  assert.equal(res.summaries.get(idMain)?.title, 'Main CLI thread');
  assert.equal(res.summaries.get(idMain)?.isSubagent, false);
  assert.equal(res.summaries.get(idMain)?.isRunning, false);
  assert.equal(res.summaries.get(idMain)?.modified, 1797270090366);
  assert.equal(res.summaries.get(idSubParentCol)?.isSubagent, true);
  assert.equal(res.summaries.get(idSubTable)?.isSubagent, true);
  assert.equal(res.summaries.get(idRawOnly)?.title, 'From raw_summary blob');
  assert.deepEqual(res.summaries.get(idRawOnly)?.workspaceUris, [uriA]);
  assert.equal(res.summaries.get(idRunning)?.isRunning, true);

  // Simulate Node < 22.5 without node:sqlite
  const noSqlite = readAntigravitySummariesDb(dbPath, null);
  assert.equal(noSqlite.ok, false);
  assert.equal(noSqlite.summaries.size, 0);

  writer.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readAntigravityConversationDbMeta reads trajectory_metadata_blob, steps, and parent_references', () => {
  const sqlite = loadNodeSqlite();
  assert.ok(sqlite);

  const dir = tempDir();
  const uri = pathToFileURL(path.join(dir, 'proj')).href;
  const topId = uuid(20);
  const subId = uuid(21);

  const writeConvDb = (id: string, hasParent: boolean) => {
    const file = path.join(dir, `${id}.db`);
    const db = new sqlite.DatabaseSync(file);
    db.exec(`
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY);
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    const meta = Buffer.concat([protoBytes(1, encodeWorkspace(uri)), protoBytes(6, id)]);
    db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").all(meta);
    db.exec('INSERT INTO steps VALUES (0), (1), (2);');
    if (hasParent) db.exec("INSERT INTO parent_references VALUES (0, X'01');");
    db.close();
    return file;
  };

  const topMeta = readAntigravityConversationDbMeta(topId, writeConvDb(topId, false));
  assert.deepEqual(topMeta?.workspaceUris, [uri]);
  assert.equal(topMeta?.stepCount, 3);
  assert.equal(topMeta?.isSubagent, false);

  const subMeta = readAntigravityConversationDbMeta(subId, writeConvDb(subId, true));
  assert.equal(subMeta?.isSubagent, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('checkAntigravityPresence reports missing or unlocked lockfiles safely', async () => {
  const dir = tempDir();
  const id = uuid(25);
  assert.equal(await checkAntigravityPresence(dir, id, 'win32'), 'missing');
  assert.equal(await checkAntigravityPresence(dir, id, 'linux'), 'missing');

  fs.mkdirSync(path.join(dir, 'presence'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'presence', `${id}.lock`), '');
  assert.equal(await checkAntigravityPresence(dir, id, 'win32'), 'unlocked');
  assert.equal(await checkAntigravityPresence(dir, id, 'linux'), 'missing');

  fs.rmSync(dir, { recursive: true, force: true });
});
