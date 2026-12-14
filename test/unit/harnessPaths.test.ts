import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { antigravityExecutable, claudeExecutable, codexExecutable, codexPlatformDir } from '../../src/core/harnessPaths';

test('claudeExecutable and codexExecutable locate bundled binaries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-paths-'));
  const claudeBin = path.join(root, 'resources', 'native-binary', 'claude.exe');
  fs.mkdirSync(path.dirname(claudeBin), { recursive: true });
  fs.writeFileSync(claudeBin, '');
  assert.equal(claudeExecutable(root, 'win32'), claudeBin);
  assert.equal(claudeExecutable(root, 'linux'), undefined);

  const codexBin = path.join(root, 'bin', codexPlatformDir('win32', 'x64'), 'codex.exe');
  fs.mkdirSync(path.dirname(codexBin), { recursive: true });
  fs.writeFileSync(codexBin, '');
  assert.equal(codexExecutable(root, 'win32', 'x64'), codexBin);

  fs.rmSync(root, { recursive: true, force: true });
});

test('antigravityExecutable finds standard installer location and PATH fallback', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-agy-'));
  const localAppData = path.join(root, 'Local');
  const stdWin = path.join(localAppData, 'agy', 'bin', 'agy.exe');
  fs.mkdirSync(path.dirname(stdWin), { recursive: true });
  fs.writeFileSync(stdWin, '');
  assert.equal(antigravityExecutable('win32', { LOCALAPPDATA: localAppData }, root), stdWin);

  const pathDir = path.join(root, 'custom-bin');
  const winPathBin = path.join(pathDir, 'agy.exe');
  fs.mkdirSync(pathDir, { recursive: true });
  fs.writeFileSync(winPathBin, '');
  assert.equal(
    antigravityExecutable('win32', { LOCALAPPDATA: path.join(root, 'empty'), PATH: `"${pathDir}"` }, root),
    winPathBin,
  );

  fs.rmSync(root, { recursive: true, force: true });
});
