import * as vscode from 'vscode';
import { repoInfo } from '../core/git';
import { samePath } from '../core/paths';
import type { DiagnosticItem, WindowSnapshot } from '../core/pickWindow';

export const MAX_SELECTION_CHARS = 20_000;
const BRANCH_CACHE_MS = 3000;

/** 1-based inclusive lines covered by a selection. A selection ending at column 0 doesn't include that last line. */
export function lineRangeOf(sel: vscode.Selection): { start: number; end: number } {
  const end = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
  return { start: sel.start.line + 1, end };
}

/** Tracks what this window is showing so agents (here or in other windows) can query it via MCP. */
export class WindowState implements vscode.Disposable {
  private lastActiveAt = Date.now();
  private selection: WindowSnapshot['selection'];
  private branchCache: { at: number; folders: WindowSnapshot['folders'] } | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(readonly windowId: string) {
    this.disposables.push(
      vscode.window.onDidChangeWindowState(() => this.touch()),
      vscode.window.onDidChangeActiveTextEditor(() => this.touch()),
      vscode.window.onDidChangeTextEditorSelection((e) => this.onSelection(e.textEditor)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => (this.branchCache = undefined)),
    );
    if (vscode.window.activeTextEditor) this.onSelection(vscode.window.activeTextEditor);
  }

  name(): string {
    return vscode.workspace.name ?? 'Window without a folder';
  }

  folders(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  }

  private touch(): void {
    this.lastActiveAt = Date.now();
  }

  private onSelection(editor: vscode.TextEditor): void {
    this.touch();
    const sel = editor.selection;
    if (sel.isEmpty || editor.document.uri.scheme !== 'file') return;
    const lines = lineRangeOf(sel);
    this.selection = {
      path: editor.document.uri.fsPath,
      startLine: lines.start,
      endLine: lines.end,
      text: editor.document.getText(sel).slice(0, MAX_SELECTION_CHARS),
      at: Date.now(),
    };
  }

  private async foldersWithBranches(): Promise<WindowSnapshot['folders']> {
    if (this.branchCache && Date.now() - this.branchCache.at < BRANCH_CACHE_MS) return this.branchCache.folders;
    const folders = await Promise.all(this.folders().map(async (p) => ({ path: p, branch: (await repoInfo(p))?.branch })));
    this.branchCache = { at: Date.now(), folders };
    return folders;
  }

  private openEditors(): string[] {
    const seen = new Set<string>();
    for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
      const input = tab.input;
      const uri =
        input instanceof vscode.TabInputText ? input.uri : input instanceof vscode.TabInputTextDiff ? input.modified : undefined;
      if (uri?.scheme === 'file') seen.add(uri.fsPath);
    }
    return [...seen];
  }

  async snapshot(): Promise<WindowSnapshot> {
    const editor = vscode.window.activeTextEditor;
    const activeFile = editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : undefined;
    return {
      windowId: this.windowId,
      name: this.name(),
      focused: vscode.window.state.focused,
      lastActiveAt: vscode.window.state.focused ? Date.now() : this.lastActiveAt,
      folders: await this.foldersWithBranches(),
      workspaceFile: vscode.workspace.workspaceFile?.toString(),
      activeFile,
      cursor:
        editor && activeFile
          ? { path: activeFile, line: editor.selection.active.line + 1, column: editor.selection.active.character + 1 }
          : undefined,
      openEditors: this.openEditors(),
      selection: this.selection,
    };
  }

  diagnostics(filePath?: string): DiagnosticItem[] {
    const items: DiagnosticItem[] = [];
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (uri.scheme !== 'file') continue;
      if (filePath && !samePath(uri.fsPath, filePath)) continue;
      for (const d of diags) {
        if (d.severity !== vscode.DiagnosticSeverity.Error && d.severity !== vscode.DiagnosticSeverity.Warning) continue;
        const code = typeof d.code === 'object' ? d.code.value : d.code;
        items.push({
          path: uri.fsPath,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
          message: d.message,
          source: d.source,
          code: code === undefined ? undefined : String(code),
        });
      }
    }
    return items.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}
