import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runTests } from '@vscode/test-electron';

function codeExeOverride(): string | undefined {
  return process.env.VSCODE_EXE || undefined;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

/** Creates a tiny mock CLI executable that stays open until it receives `/exit` on stdin. */
function writeMockHarness(dir: string): string {
  const jsPath = path.join(dir, 'mock-agent.js');
  fs.writeFileSync(
    jsPath,
    [
      "const readline = require('readline');",
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      "rl.on('line', (line) => {",
      "  if (line.trim() === '/exit') process.exit(0);",
      '});',
      'setInterval(() => {}, 60000);',
    ].join('\n'),
  );
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'mock-agent.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    return cmdPath;
  }
  const shPath = path.join(dir, 'mock-agent.sh');
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
}

async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..', '..', '..');
  const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-composer-it-')));
  const repo = path.join(work, 'sample-repo');
  const bareOrigin = path.join(work, 'sample-origin.git');
  fs.mkdirSync(bareOrigin, { recursive: true });
  git(bareOrigin, 'init', '--bare', '-b', 'master');

  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });

  git(repo, 'init', '-b', 'master');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'remote', 'add', 'origin', bareOrigin);

  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Initial commit');
  git(repo, 'push', '-u', 'origin', 'master');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master');

  git(repo, 'checkout', '-b', 'feature/checkout-test');
  fs.writeFileSync(path.join(repo, 'src', 'feature.ts'), 'export const feature = true;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Feature commit');
  git(repo, 'push', '-u', 'origin', 'feature/checkout-test');

  git(repo, 'checkout', '-b', 'feature/remote-only', 'master');
  fs.writeFileSync(path.join(repo, 'src', 'remote.ts'), 'export const remote = true;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Remote branch commit');
  git(repo, 'push', 'origin', 'feature/remote-only');
  git(repo, 'checkout', 'master');
  git(repo, 'branch', '-D', 'feature/remote-only');

  // Push 2 extra commits to bare origin's feature/checkout-test from a separate clone so sample-repo
  // can exercise Fetch + behindCount -> Pull end-to-end.
  const pusher = path.join(work, 'sample-pusher');
  execFileSync('git', ['clone', bareOrigin, pusher], { encoding: 'utf8' });
  git(pusher, 'config', 'user.email', 'test@example.com');
  git(pusher, 'config', 'user.name', 'Test');
  git(pusher, 'config', 'commit.gpgsign', 'false');
  git(pusher, 'checkout', '-t', 'origin/feature/checkout-test');
  fs.writeFileSync(path.join(pusher, 'src', 'feature.ts'), 'export const feature = 2;\n');
  git(pusher, 'add', '.');
  git(pusher, 'commit', '-m', 'Remote feature commit 2');
  fs.writeFileSync(path.join(pusher, 'src', 'feature.ts'), 'export const feature = 3;\n');
  git(pusher, 'add', '.');
  git(pusher, 'commit', '-m', 'Remote feature commit 3');
  git(pusher, 'push', 'origin', 'feature/checkout-test');
  fs.rmSync(pusher, { recursive: true, force: true });

  const secondRepo = path.join(work, 'second-repo');
  fs.mkdirSync(secondRepo, { recursive: true });
  git(secondRepo, 'init', '-b', 'main');
  git(secondRepo, 'config', 'user.email', 'test@example.com');
  git(secondRepo, 'config', 'user.name', 'Test');
  git(secondRepo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(secondRepo, 'README.md'), '# Second Repo\n');
  git(secondRepo, 'add', '.');
  git(secondRepo, 'commit', '-m', 'Initial commit');
  git(secondRepo, 'branch', 'dev');

  const plainDir = path.join(work, 'plain-folder');
  fs.mkdirSync(plainDir, { recursive: true });

  const mockCli = writeMockHarness(work);
  const claudeHome = path.join(work, 'claude-home');
  const codexHome = path.join(work, 'codex-home');
  const antigravityHome = path.join(work, 'antigravity-home');
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(antigravityHome, { recursive: true });
  const userData = path.join(work, 'user-data');
  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'User', 'settings.json'),
    JSON.stringify(
      {
        'agentComposer.claudePath': mockCli,
        'agentComposer.codexPath': mockCli,
        'agentComposer.antigravityPath': mockCli,
        'telemetry.telemetryLevel': 'off',
        'workbench.startupEditor': 'none',
        'security.workspace.trust.enabled': false,
      },
      null,
      2,
    ),
  );

  try {
    const ciLinuxArgs = process.env.CI === 'true' && process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu'] : [];
    await runTests({
      ...(codeExeOverride() ? { vscodeExecutablePath: codeExeOverride() } : { version: 'stable' }),
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite', 'index'),
      launchArgs: [
        repo,
        ...ciLinuxArgs,
        '--user-data-dir',
        userData,
        '--disable-extensions',
        '--skip-welcome',
        '--skip-release-notes',
      ],
      extensionTestsEnv: {
        AC_TEST_REPO: repo,
        AC_TEST_REPO_2: secondRepo,
        AC_TEST_PLAIN_DIR: plainDir,
        AC_TEST_WORK: work,
        CLAUDE_CONFIG_DIR: claudeHome,
        CODEX_HOME: codexHome,
        ANTIGRAVITY_HOME: antigravityHome,
        AC_TEST_CLAUDE_HOME: claudeHome,
        AC_TEST_CODEX_HOME: codexHome,
        AC_TEST_ANTIGRAVITY_HOME: antigravityHome,
      },
    });
  } finally {
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {
      // Leave temp folder if a handle lingers briefly on Windows
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
