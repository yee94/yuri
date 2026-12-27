import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnAgentProcess } from './acp.ts';
import { resolveTerminalCommand, terminalInstalled } from './terminal-command.ts';

const argv = ['--model=provider/name', 'a b & whoami | more', '%PATH%', '"quoted"', '^!<>', ''];
const npm = 'C:\\Program Files\\npm';
const node = 'D:\\Node\\node.exe';
const entry = 'node_modules\\@openai\\codex\\bin\\codex.js';
const shim = [
  '@ECHO off', 'SET dp0=%~dp0', 'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\${entry}" %*`,
].join('\r\n');

// Use win32 path operations on every CI host, including case-insensitive lookups.
function windows(command: string, files: Record<string, string | boolean>, path = `"${npm}";D:\\Node`) {
  const disk = new Map(Object.entries(files).map(([file, content]) => [file.toLowerCase(), content]));
  return resolveTerminalCommand(command, argv, { Path: path }, true, ({ file }) => disk.get(file.toLowerCase()) ?? false);
}

describe('Windows terminal command resolution', () => {
  it('prefers a native executable over shims earlier on PATH and ignores relative directories', () => {
    expect(windows('codex', {
      'codex.exe': true, 'bin\\codex.exe': true, [`${npm}\\codex.cmd`]: shim,
      [`${npm}\\${entry}`]: true, [node]: true, 'D:\\Node\\codex.EXE': true,
    }, `.;bin;;${npm};D:\\Node`)).toEqual({ command: 'D:\\Node\\codex.exe', args: argv });
  });

  it('uses a verified Node entry without shell quoting or wrapper arguments', () => {
    const files = { [`${npm}\\codex.cmd`]: shim, [`${npm}\\${entry}`]: true, [node]: true };
    const args = [`${npm}\\${entry}`, ...argv];
    expect(windows('codex', files)).toEqual({ command: node, args });
    expect(windows('/c/Program Files/npm/codex.CMD', { ...files, [`${npm}\\node.exe`]: true }))
      .toEqual({ command: `${npm}\\node.exe`, args });
  });

  it('supports local .bin, Bun global scripts and direct package executables', () => {
    const local = 'D:\\tools\\node_modules';
    expect(windows(`${local}\\.bin\\tool.bat`, {
      [`${local}\\.bin\\tool.bat`]: '@node "%~dp0..\\tool\\cli.cjs" %*', [`${local}\\tool\\cli.cjs`]: true, [node]: true,
    })).toEqual({ command: node, args: [`${local}\\tool\\cli.cjs`, ...argv] });
    const bun = 'D:\\.bun';
    const script = `${bun}\\install\\global\\node_modules\\@org\\agent\\cli.ts`;
    expect(windows(`${bun}\\bin\\agent.cmd`, {
      [`${bun}\\bin\\agent.cmd`]: 'bun "%~dp0..\\install\\global\\node_modules\\@org\\agent\\cli.ts" %*',
      [script]: true, [`${bun}\\bin\\bun.exe`]: true,
    })).toEqual({ command: `${bun}\\bin\\bun.exe`, args: [script, ...argv] });
    const exe = 'node_modules\\@sourcegraph\\amp\\node_modules\\@ampcode\\cli\\bin\\amp.exe';
    expect(windows('amp', { [`${npm}\\amp.cmd`]: `"%dp0%\\${exe}"  %*`, [`${npm}\\${exe}`]: true }))
      .toEqual({ command: `${npm}\\${exe}`, args: argv });
  });

  it('fails closed for missing runtimes, stale targets, arbitrary batch code and escaping paths', () => {
    const file = `${npm}\\codex.cmd`;
    expect(windows('codex', { [file]: shim, [node]: true })).toBeUndefined();
    expect(windows('codex', { [file]: shim, [`${npm}\\${entry}`]: true })).toBeUndefined();
    for (const source of ['cmd /c echo %*', 'node "%dp0%\\node_modules\\..\\other.js" %*',
      `node --require injected.js "%dp0%\\${entry}" %*`, `node "%dp0%\\${entry}" %* & echo bad`,
      `node "%dp0%\\${entry}" %*\nnode "%dp0%\\node_modules\\other\\cli.js" %*`]) {
      expect(windows('codex', { [file]: source, [node]: true, [`${npm}\\${entry}`]: true, [`${npm}\\other.js`]: true })).toBeUndefined();
    }
    expect(windows('..\\codex', { 'C:\\Program Files\\codex.exe': true })).toBeUndefined();
    expect(windows('tool.ps1', { [`${npm}\\tool.ps1`]: true })).toBeUndefined();
  });
});

it('agrees on installed and missing files and passes literal argv through spawnAgentProcess', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'terminal command '));
  const command = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  try {
    expect(await terminalInstalled(command)).toBe(false);
    expect(() => spawnAgentProcess({ command }, dir)).toThrow('No supported terminal executable');
    const script = 'console.log(JSON.stringify(process.argv.slice(2)))';
    if (process.platform === 'win32') {
      writeFileSync(command, shim);
      expect(await terminalInstalled(command)).toBe(false);
      mkdirSync(join(dir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
      writeFileSync(join(dir, entry), script);
    } else {
      writeFileSync(command, `#!/usr/bin/env node\n${script}`, { mode: 0o700 });
    }
    expect(await terminalInstalled(command)).toBe(true);
    const { child, close } = spawnAgentProcess({ command, args: argv }, dir);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    await close();
    expect(JSON.parse(output)).toEqual(argv);
    expect(await terminalInstalled(dir)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
