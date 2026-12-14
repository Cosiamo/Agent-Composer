import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** What each VS Code window publishes so other windows can reach it. */
export interface RegistryEntry {
  windowId: string;
  /** Extension host pid; used to detect windows that went away without cleaning up. */
  pid: number;
  port: number;
  token: string;
  name: string;
  folders: string[];
  startedAt: number;
}

export function defaultRegistryDir(): string {
  return path.join(os.homedir(), '.agent-composer', 'windows');
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

export class Registry {
  constructor(
    readonly dir: string = defaultRegistryDir(),
    private readonly isAlive: (pid: number) => boolean = pidAlive,
  ) {}

  private file(windowId: string): string {
    return path.join(this.dir, `${windowId}.json`);
  }

  write(entry: RegistryEntry): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.file(entry.windowId);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
    fs.renameSync(tmp, target);
  }

  remove(windowId: string): void {
    fs.rmSync(this.file(windowId), { force: true });
  }

  /** Every other live window. Files for dead or malformed windows are cleaned up. */
  listPeers(selfId: string): RegistryEntry[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const peers: RegistryEntry[] = [];
    for (const name of names) {
      const full = path.join(this.dir, name);
      let entry: RegistryEntry;
      try {
        entry = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (typeof entry.windowId !== 'string' || typeof entry.port !== 'number' || typeof entry.pid !== 'number') {
          throw new Error('bad entry');
        }
      } catch {
        fs.rmSync(full, { force: true });
        continue;
      }
      if (entry.windowId === selfId) continue;
      if (!this.isAlive(entry.pid)) {
        fs.rmSync(full, { force: true });
        continue;
      }
      peers.push(entry);
    }
    return peers;
  }
}
