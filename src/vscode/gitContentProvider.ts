import * as vscode from 'vscode';
import { showFile } from '../core/git';

export const GIT_SCHEME = 'agent-composer-git';

/** A read-only URI for `relPath` as committed at `ref` in the checkout at `cwd`. */
export function gitUri(cwd: string, ref: string, relPath: string): vscode.Uri {
  return vscode.Uri.from({ scheme: GIT_SCHEME, path: `/${relPath}`, query: JSON.stringify({ cwd, ref, path: relPath }) });
}

export class GitContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    try {
      const { cwd, ref, path } = JSON.parse(uri.query) as { cwd: string; ref: string; path: string };
      if (!ref) return '';
      return await showFile(cwd, ref, path);
    } catch {
      return '';
    }
  }
}
