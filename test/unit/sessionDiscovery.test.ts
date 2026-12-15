import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { loadNodeSqlite } from '../../src/core/antigravitySessions';
import { claudeProjectDir } from '../../src/core/sessions';
import {
  claudeDirMatchesRoot,
  externalAgentId,
  matchProjectForCwd,
  previousBranchNotice,
  SessionDiscovery,
} from '../../src/core/sessionDiscovery';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ac-disc-'));
const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const jsonl = (entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n';

function writeClaude(home: string, cwd: string, id: string, entries: object[], mtimeMs?: number): string {
  const dir = path.join(home, 'projects', claudeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, jsonl(entries));
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(file, sec, sec);
  }
  return file;
}

function writeCodex(
  home: string,
  id: string,
  meta: object,
  entries: object[],
  day = '15',
  mtimeMs?: number,
): string {
  const dir = path.join(home, 'sessions', '2026', '12', day);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-${day}T10-00-00-${id}.jsonl`);
  fs.writeFileSync(file, jsonl([{ type: 'session_meta', payload: meta }, ...entries]));
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(file, sec, sec);
  }
  return file;
}

test('previousBranchNotice reports mismatch only for git repos on a different branch', () => {
  assert.equal(
    previousBranchNotice('feature/old', { isGitRepo: true, branch: 'master' }),
    'Session was previously in branch feature/old',
  );
  assert.equal(
    previousBranchNotice('master', { isGitRepo: true, branch: undefined }),
    'Session was previously in branch master',
  );
  assert.equal(previousBranchNotice('master', { isGitRepo: true, branch: 'master' }), undefined);
  assert.equal(previousBranchNotice(undefined, { isGitRepo: true, branch: 'master' }), undefined);
  assert.equal(previousBranchNotice('feature/old', { isGitRepo: false, branch: undefined }), undefined);
  assert.equal(previousBranchNotice('feature/old', undefined), undefined);
});

test('matchProjectForCwd assigns nested worktrees ahead of their parent repo and excludes siblings', () => {
  const base = path.join(os.tmpdir(), 'ac-match-root');
  const main = { id: 'main', root: path.join(base, 'repo') };
  const nestedWt = { id: 'wt', root: path.join(base, 'repo', '.worktrees', 'feat') };
  const projects = [main, nestedWt];

  assert.equal(matchProjectForCwd(main.root, projects)?.id, 'main');
  assert.equal(matchProjectForCwd(path.join(main.root, 'packages', 'ui'), projects)?.id, 'main');
  assert.equal(matchProjectForCwd(nestedWt.root, projects)?.id, 'wt');
  assert.equal(matchProjectForCwd(path.join(nestedWt.root, 'src'), projects)?.id, 'wt');
  assert.equal(matchProjectForCwd(path.join(base, 'repo-other'), projects), undefined);
});

test('claudeDirMatchesRoot matches exact dirs and subdirectories without colliding on concatenated names', () => {
  const repo = path.join(os.tmpdir(), 'my-repo');
  const encoded = claudeProjectDir(repo);
  assert.equal(claudeDirMatchesRoot(encoded, repo), true);
  assert.equal(claudeDirMatchesRoot(`${encoded}-src`, repo), true);
  assert.equal(claudeDirMatchesRoot(`${encoded}extra`, repo), false);
});

test('SessionDiscovery discovers Claude Code sessions across root, subdirs, nested worktrees, and updates cache', async () => {
  const claudeHome = tempDir();
  const codexHome = tempDir();
  const agyHome = tempDir();
  const work = tempDir();
  const repo = path.join(work, 'app');
  const subdir = path.join(repo, 'packages', 'web');
  const nestedWt = path.join(repo, '.worktrees', 'fix-auth');
  const unrelated = path.join(work, 'app-2');
  const now = Date.now();

  const sid1 = uuid(1);
  const sid2 = uuid(2);
  const sidWt = uuid(3);
  const sidOther = uuid(4);
  const sidEmpty = uuid(5);

  const file1 = writeClaude(
    claudeHome,
    repo,
    sid1,
    [{ type: 'user', cwd: repo, gitBranch: 'feature/login', message: { role: 'user', content: 'Fix login redirect' } }],
    now - 10_000,
  );
  writeClaude(
    claudeHome,
    subdir,
    sid2,
    [{ type: 'user', cwd: subdir, gitBranch: 'master', message: { role: 'user', content: 'Update web styles' } }],
    now - 5_000,
  );
  writeClaude(
    claudeHome,
    nestedWt,
    sidWt,
    [{ type: 'user', cwd: nestedWt, gitBranch: 'fix/auth', message: { role: 'user', content: 'Patch token expiry' } }],
    now - 2_000,
  );
  writeClaude(
    claudeHome,
    unrelated,
    sidOther,
    [{ type: 'user', cwd: unrelated, gitBranch: 'master', message: { role: 'user', content: 'Other project task' } }],
    now - 1_000,
  );
  // Empty session without user prompts and a non-UUID file should both be ignored
  writeClaude(claudeHome, repo, sidEmpty, [{ type: 'system', cwd: repo }]);
  fs.writeFileSync(path.join(claudeHome, 'projects', claudeProjectDir(repo), 'agent-sub123.jsonl'), '{}\n');

  const discovery = new SessionDiscovery({ claude: claudeHome, codex: codexHome, antigravity: agyHome });
  const projects = [
    { id: 'proj-main', root: repo, isGitRepo: true, branch: 'master' },
    { id: 'proj-wt', root: nestedWt, isGitRepo: true, branch: 'fix/auth' },
  ];

  const first = await discovery.discover(projects);
  const mainList = first.get('proj-main') ?? [];
  const wtList = first.get('proj-wt') ?? [];

  assert.deepEqual(
    mainList.map((s) => s.id),
    [sid2, sid1],
    'Main project gets newest-first root and subdir sessions only',
  );
  assert.equal(mainList[0].agentId, externalAgentId('claude', sid2));
  assert.equal(mainList[1].branch, 'feature/login');
  assert.equal(mainList[1].title, 'Fix login redirect');

  assert.deepEqual(
    wtList.map((s) => s.id),
    [sidWt],
    'Nested worktree claims its own session ahead of parent repo',
  );

  // Updating file1 with an ai-title invalidates its cache entry and refreshes title
  fs.appendFileSync(file1, `${JSON.stringify({ type: 'ai-title', aiTitle: 'Login redirect bugfix' })}\n`);
  const bumpedSec = (now + 5_000) / 1000;
  fs.utimesSync(file1, bumpedSec, bumpedSec);

  const second = await discovery.discover(projects);
  const updatedMain = second.get('proj-main') ?? [];
  assert.equal(updatedMain[0].id, sid1);
  assert.equal(updatedMain[0].title, 'Login redirect bugfix');

  // Deleting file1 removes it cleanly from discovery results
  fs.rmSync(file1);
  const third = await discovery.discover(projects);
  assert.deepEqual((third.get('proj-main') ?? []).map((s) => s.id), [sid2]);

  fs.rmSync(claudeHome, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
  fs.rmSync(agyHome, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('SessionDiscovery discovers interactive Codex sessions, merges with Claude newest-first, and handles late project addition + index renames', async () => {
  const claudeHome = tempDir();
  const codexHome = tempDir();
  const agyHome = tempDir();
  const work = tempDir();
  const repoA = path.join(work, 'repo-a');
  const repoB = path.join(work, 'repo-b');
  const now = Date.now();

  const claudeId = uuid(10);
  const codexA = uuid(11);
  const codexB = uuid(12);
  const codexExec = uuid(13);
  const codexSub = uuid(14);

  writeClaude(
    claudeHome,
    repoA,
    claudeId,
    [{ type: 'user', cwd: repoA, gitBranch: 'master', message: { role: 'user', content: 'Claude task' } }],
    now - 20_000,
  );
  writeCodex(
    codexHome,
    codexA,
    { id: codexA, cwd: repoA, source: 'cli', git: { branch: 'feature/codex-work' } },
    [{ type: 'event_msg', payload: { type: 'user_message', message: 'Codex interactive task' } }],
    '15',
    now - 10_000,
  );
  writeCodex(
    codexHome,
    codexB,
    { id: codexB, cwd: repoB, source: 'vscode', git: { branch: 'main' } },
    [{ type: 'event_msg', payload: { type: 'user_message', message: 'Repo B session' } }],
    '14',
    now - 15_000,
  );
  // Non-interactive and subagent rollouts must be skipped
  writeCodex(
    codexHome,
    codexExec,
    { id: codexExec, cwd: repoA, source: 'exec' },
    [{ type: 'event_msg', payload: { type: 'user_message', message: 'Headless run' } }],
    '15',
    now - 1_000,
  );
  writeCodex(
    codexHome,
    codexSub,
    { id: codexSub, cwd: repoA, source: 'cli', parent_thread_id: codexA },
    [{ type: 'event_msg', payload: { type: 'user_message', message: 'Subagent task' } }],
    '15',
    now - 1_000,
  );

  const discovery = new SessionDiscovery({ claude: claudeHome, codex: codexHome, antigravity: agyHome });

  // Scan with only repoA first (codexB is cached as non-matching via head peek)
  const first = await discovery.discover([{ id: 'a', root: repoA }]);
  const listA = first.get('a') ?? [];
  assert.deepEqual(
    listA.map((s) => `${s.harness}:${s.id}`),
    [`codex:${codexA}`, `claude:${claudeId}`],
    'Merges Codex and Claude newest-first and excludes exec/subagent sessions',
  );
  assert.equal(listA[0].branch, 'feature/codex-work');
  assert.equal(listA[0].title, 'Codex interactive task');

  // Now add repoB AND update session_index.jsonl with a custom thread name for codexA
  fs.writeFileSync(
    path.join(codexHome, 'session_index.jsonl'),
    `${JSON.stringify({ id: codexA, thread_name: 'Renamed Codex thread' })}\n`,
  );

  const second = await discovery.discover([
    { id: 'a', root: repoA },
    { id: 'b', root: repoB },
  ]);
  assert.equal(second.get('a')?.[0].title, 'Renamed Codex thread');
  assert.equal(second.get('a')?.[0].name, 'Renamed Codex thread');
  assert.deepEqual((second.get('b') ?? []).map((s) => s.id), [codexB]);
  assert.equal(second.get('b')?.[0].title, 'Repo B session');

  fs.rmSync(claudeHome, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
  fs.rmSync(agyHome, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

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

function encodeAgySummaryProto(opts: { title?: string; stepCount?: number; modifiedMs?: number; uri: string }): Buffer {
  const parts: Buffer[] = [];
  if (opts.title) parts.push(protoBytes(1, opts.title));
  if (opts.stepCount !== undefined) parts.push(protoVarint(2, opts.stepCount));
  if (opts.modifiedMs !== undefined) {
    const sec = BigInt(Math.floor(opts.modifiedMs / 1000));
    const nanos = BigInt((opts.modifiedMs % 1000) * 1_000_000);
    parts.push(protoBytes(3, Buffer.concat([protoVarint(1, sec), protoVarint(2, nanos)])));
  }
  parts.push(protoBytes(9, protoBytes(1, opts.uri)));
  return Buffer.concat(parts);
}

test('SessionDiscovery discovers Antigravity CLI sessions via conversation_summaries.db (WAL), annotations, and filters subagents/app/archived/empty', async () => {
  const sqlite = loadNodeSqlite();
  assert.ok(sqlite);

  const claudeHome = tempDir();
  const codexHome = tempDir();
  const agyHome = tempDir();
  const work = tempDir();
  const repo = path.join(work, 'app');
  const subdir = path.join(repo, 'packages', 'api');
  const nestedWt = path.join(repo, '.worktrees', 'feat-agy');
  const other = path.join(work, 'other');

  fs.mkdirSync(path.join(agyHome, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(agyHome, 'annotations'), { recursive: true });

  const idMain = uuid(30);
  const idSubdir = uuid(31);
  const idWt = uuid(32);
  const idSubagent = uuid(33);
  const idArchived = uuid(34);
  const idEmpty = uuid(35);
  const idAppOnly = uuid(36);
  const idMissingFile = uuid(37);
  const idOther = uuid(38);
  const claudeId = uuid(39);
  const idRunning = uuid(41);

  // Create backing CLI conversation files for local CLI sessions (not for idMissingFile)
  for (const id of [idMain, idSubdir, idWt, idSubagent, idArchived, idEmpty, idAppOnly, idOther, idRunning]) {
    fs.writeFileSync(path.join(agyHome, 'conversations', `${id}.db`), '');
  }

  fs.writeFileSync(path.join(agyHome, 'annotations', `${idArchived}.pbtxt`), 'title:"Old thread"\narchived: true\n');

  const dbPath = path.join(agyHome, 'conversation_summaries.db');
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
      app_data_dir TEXT NOT NULL DEFAULT ''
    );
  `);
  const insert = writer.prepare(`
    INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, not_fully_idle, parent_conversation_id, nesting_depth, app_data_dir)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const now = Date.now();
  const iso = (deltaMs: number) => new Date(now + deltaMs).toISOString().replace('T', ' ').replace('Z', '+00:00');
  const uri = (p: string) => pathToFileURL(p).href;

  insert.all(idMain, 'Antigravity root task', 'Root prompt', 10, iso(-10_000), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(idSubdir, '', 'API subdir prompt', 6, iso(-4_000), JSON.stringify([uri(other), uri(subdir)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(idWt, 'Worktree task', 'WT prompt', 8, iso(-2_000), JSON.stringify([uri(nestedWt)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(idSubagent, 'Subagent task', 'Child', 5, iso(-1_000), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, idMain, 1, 'antigravity-cli');
  insert.all(idArchived, 'Archived chat', 'Archived', 5, iso(-1_000), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(idEmpty, 'Empty chat', '', 0, iso(-1_000), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(idAppOnly, 'Desktop App chat', 'Desktop', 12, iso(-1_000), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity');
  insert.all(idMissingFile, 'Deleted CLI chat', 'Deleted', 9, iso(-1_000), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(idOther, 'Other repo chat', 'Other', 9, iso(-1_000), JSON.stringify([uri(other)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');
  insert.all(idRunning, 'Currently running chat', 'Running', 15, iso(-500), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_RUNNING', 1, '', 0, 'antigravity-cli');

  // Also seed a Claude session between idSubdir and idMain to verify merged newest-first ordering
  writeClaude(
    claudeHome,
    repo,
    claudeId,
    [{ type: 'user', cwd: repo, gitBranch: 'master', message: { role: 'user', content: 'Claude middle task' } }],
    now - 6_000,
  );

  const discovery = new SessionDiscovery({ claude: claudeHome, codex: codexHome, antigravity: agyHome });
  const projects = [
    { id: 'main', root: repo, isGitRepo: true, branch: 'master' },
    { id: 'wt', root: nestedWt, isGitRepo: true, branch: 'feat/agy' },
  ];

  const first = await discovery.discover(projects);
  const mainList = first.get('main') ?? [];
  const wtList = first.get('wt') ?? [];

  assert.deepEqual(
    mainList.map((s) => `${s.harness}:${s.id}`),
    [`antigravity:${idSubdir}`, `claude:${claudeId}`, `antigravity:${idMain}`],
    'Merges Antigravity and Claude newest-first while excluding subagent, archived, empty, desktop-app, missing-file, and unrelated sessions',
  );
  assert.equal(mainList[0].agentId, externalAgentId('antigravity', idSubdir));
  assert.equal(mainList[0].cwd, subdir);
  assert.equal(mainList[0].title, 'API subdir prompt');
  assert.equal(mainList[2].title, 'Antigravity root task');

  assert.deepEqual(wtList.map((s) => s.id), [idWt], 'Nested worktree claims its own Antigravity session');

  // Rename via annotations/<id>.pbtxt, transition idRunning to IDLE, AND insert a new WAL row while writer remains open
  fs.writeFileSync(path.join(agyHome, 'annotations', `${idMain}.pbtxt`), 'title:"Renamed root task"\n');
  writer
    .prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?")
    .all(idRunning);
  const idNewWal = uuid(40);
  fs.writeFileSync(path.join(agyHome, 'conversations', `${idNewWal}.db`), '');
  insert.all(idNewWal, 'Live WAL session', 'WAL prompt', 2, iso(-200), JSON.stringify([uri(repo)]), 'CASCADE_RUN_STATUS_IDLE', 0, '', 0, 'antigravity-cli');

  const second = await discovery.discover(projects);
  const updatedMain = second.get('main') ?? [];
  assert.equal(updatedMain[0].id, idNewWal);
  assert.equal(updatedMain[0].title, 'Live WAL session');
  assert.equal(updatedMain[1].id, idRunning, 'Session appears once it finishes running and becomes idle');
  assert.equal(updatedMain.find((s) => s.id === idMain)?.title, 'Renamed root task');

  writer.close();
  fs.rmSync(claudeHome, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
  fs.rmSync(agyHome, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

test('SessionDiscovery falls back to jetbox_summaries_proto.pb and per-conversation db/transcript when summaries DB is absent', async () => {
  const sqlite = loadNodeSqlite();
  assert.ok(sqlite);

  const claudeHome = tempDir();
  const codexHome = tempDir();
  const agyHome = tempDir();
  const work = tempDir();
  const repo = path.join(work, 'fallback-repo');
  const uri = pathToFileURL(repo).href;
  const now = Date.now();

  fs.mkdirSync(path.join(agyHome, 'conversations'), { recursive: true });

  // 1. Legacy .pb conversation indexed only in jetbox_summaries_proto.pb
  const idProto = uuid(50);
  fs.writeFileSync(path.join(agyHome, 'conversations', `${idProto}.pb`), 'pb');
  const summaryBuf = encodeAgySummaryProto({
    title: 'From jetbox proto fallback',
    stepCount: 7,
    modifiedMs: now - 5_000,
    uri,
  });
  fs.writeFileSync(
    path.join(agyHome, 'jetbox_summaries_proto.pb'),
    protoBytes(1, Buffer.concat([protoBytes(1, idProto), protoBytes(2, summaryBuf)])),
  );

  // 2. Unindexed .db conversation whose title comes from brain/<id>/.../transcript.jsonl
  const idUnindexed = uuid(51);
  const convDbPath = path.join(agyHome, 'conversations', `${idUnindexed}.db`);
  const convDb = new sqlite.DatabaseSync(convDbPath);
  convDb.exec(`
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  convDb
    .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)")
    .all(Buffer.concat([protoBytes(1, protoBytes(1, uri)), protoBytes(6, idUnindexed)]));
  convDb.exec('INSERT INTO steps VALUES (0), (1);');
  convDb.close();
  const newerSec = (now - 1_000) / 1000;
  fs.utimesSync(convDbPath, newerSec, newerSec);

  const logsDir = path.join(agyHome, 'brain', idUnindexed, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    jsonl([
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nPrompt from brain transcript\n</USER_REQUEST>',
      },
    ]),
  );

  const discovery = new SessionDiscovery({ claude: claudeHome, codex: codexHome, antigravity: agyHome });
  const result = await discovery.discover([{ id: 'p1', root: repo }]);
  const list = result.get('p1') ?? [];

  assert.deepEqual(
    list.map((s) => ({ id: s.id, title: s.title })),
    [
      { id: idUnindexed, title: 'Prompt from brain transcript' },
      { id: idProto, title: 'From jetbox proto fallback' },
    ],
  );

  fs.rmSync(claudeHome, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
  fs.rmSync(agyHome, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});
