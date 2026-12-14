import * as fs from 'fs';
import type { HarnessId } from '../types';
import {
  codexNames,
  findSessionFile,
  readAntigravitySession,
  readClaudeSession,
  readCodexSession,
  type SessionHomes,
} from './sessions';

export interface TitledAgent {
  harness: HarnessId;
  sessionId?: string;
  cwd: string;
}

interface Entry {
  file?: string;
  lookedAt: number;
  readAt: number;
  size?: number;
  mtime?: number;
  title?: string;
}

const LOOKUP_MS = 4000;
const READ_MS = 2000;

const keyOf = (a: TitledAgent) => `${a.harness}:${a.sessionId}`;

/**
 * Polls and caches one-line conversation topic summaries from each harness's saved transcript files.
 * Each file is located once and re-read only when its size or mtime changes.
 */
export class SessionTitles {
  private readonly entries = new Map<string, Entry>();
  private running: Promise<boolean> | undefined;
  private latest: readonly TitledAgent[] | undefined;

  constructor(
    private readonly homes: SessionHomes,
    private readonly now: () => number = Date.now,
  ) {}

  title(agent: TitledAgent): string | undefined {
    return agent.sessionId ? this.entries.get(keyOf(agent))?.title : undefined;
  }

  refresh(agents: readonly TitledAgent[]): Promise<boolean> {
    this.latest = agents;
    this.running ??= (async () => {
      let changed = false;
      while (this.latest) {
        const batch = this.latest;
        this.latest = undefined;
        if (await this.check(batch)) changed = true;
      }
      return changed;
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async check(agents: readonly TitledAgent[]): Promise<boolean> {
    const now = this.now();
    const withConversation = agents.filter((a) => a.sessionId);
    const keys = new Set(withConversation.map(keyOf));
    for (const key of [...this.entries.keys()]) if (!keys.has(key)) this.entries.delete(key);
    const changed = await Promise.all(
      withConversation.map((a) => {
        const key = keyOf(a);
        let entry = this.entries.get(key);
        if (!entry) this.entries.set(key, (entry = { lookedAt: -Infinity, readAt: -Infinity }));
        return this.checkOne(a, entry, now).catch(() => false);
      }),
    );
    return changed.some(Boolean);
  }

  private async checkOne(a: TitledAgent, e: Entry, now: number): Promise<boolean> {
    if (!e.file) {
      if (now - e.lookedAt < LOOKUP_MS) return false;
      e.lookedAt = now;
      e.file = await findSessionFile(this.homes, a.harness, a.sessionId!, a.cwd);
      if (!e.file) return false;
    }
    if (now - e.readAt < READ_MS) return false;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(e.file);
    } catch {
      e.file = undefined;
      return false;
    }
    if (stat.size === e.size && stat.mtimeMs === e.mtime) return false;
    e.readAt = now;
    e.size = stat.size;
    e.mtime = stat.mtimeMs;
    const session =
      a.harness === 'claude'
        ? await readClaudeSession(e.file)
        : a.harness === 'codex'
          ? await readCodexSession(e.file, await codexNames(this.homes.codex))
          : await readAntigravitySession(e.file, { id: a.sessionId, cwd: a.cwd });
    if (session?.title === e.title) return false;
    e.title = session?.title;
    return true;
  }
}
