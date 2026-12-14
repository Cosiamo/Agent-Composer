import type { AgentInfo } from '../types';
import type { ContextSource, DiagnosticItem, WindowSnapshot, WindowsResult } from '../core/pickWindow';
import type { Registry, RegistryEntry } from '../core/registry';
import { samePath } from '../core/paths';
import { peerGet } from '../server/peerClient';
import type { WindowState } from './windowState';

/** Context from this window plus every other live window. */
export class ContextService implements ContextSource {
  constructor(
    readonly selfId: string,
    private readonly state: WindowState,
    private readonly registry: Registry,
  ) {}

  peers(): RegistryEntry[] {
    return this.registry.listPeers(this.selfId);
  }

  async windows(): Promise<WindowsResult> {
    const peers = this.peers();
    const answers = await Promise.all(peers.map((p) => peerGet<WindowSnapshot>(p, '/window').catch(() => undefined)));
    const windows: WindowSnapshot[] = [await this.state.snapshot()];
    const unreachable: WindowsResult['unreachable'] = [];
    answers.forEach((w, i) => (w ? windows.push(w) : unreachable.push({ windowId: peers[i].windowId, name: peers[i].name })));
    return { windows, unreachable };
  }

  async diagnostics(windowId: string, path?: string): Promise<DiagnosticItem[]> {
    if (windowId === this.selfId) return this.state.diagnostics(path);
    const peer = this.peers().find((p) => p.windowId === windowId);
    if (!peer) throw new Error('that window has closed');
    const query = path ? `?path=${encodeURIComponent(path)}` : '';
    return peerGet<DiagnosticItem[]>(peer, `/diagnostics${query}`);
  }

  /** Agent tabs hosted by other windows, with the registry entry needed to reach each one. */
  async peerAgents(): Promise<{ entry: RegistryEntry; agents: AgentInfo[] }[]> {
    return Promise.all(
      this.peers().map(async (entry) => ({ entry, agents: await peerGet<AgentInfo[]>(entry, '/agents').catch(() => []) })),
    );
  }

  /** True when another window has `folder` open, or hosts an agent working in it. */
  async folderInUseElsewhere(folder: string): Promise<boolean> {
    const peers = this.peers();
    if (peers.some((p) => p.folders.some((f) => samePath(f, folder)))) return true;
    const remote = await this.peerAgents();
    return remote.some(({ agents }) => agents.some((a) => samePath(a.cwd, folder)));
  }
}
