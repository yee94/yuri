import path from 'node:path';

export function createTerminalShellConfig({ buildAugmentedPath, searchPathFor, isExecutable }) {
  function candidates() {
    const windows = process.platform === 'win32';
    const defaults = windows ? [
      process.env.ComSpec,
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      'pwsh.exe', 'powershell.exe', 'cmd.exe',
    ] : ['/bin/zsh', '/bin/bash', '/bin/sh', 'zsh', 'bash', 'sh'];
    const resolved = new Set();
    for (const value of [process.env.YURI_TERMINAL_SHELL, process.env.SHELL, ...defaults]) {
      const candidate = value?.trim();
      if (!candidate) continue;
      const literal = windows ? /[\\/]/.test(candidate) : candidate.includes('/');
      const lookedUp = literal ? candidate : searchPathFor(candidate);
      if (lookedUp && isExecutable(lookedUp)) resolved.add(lookedUp);
      else if (isExecutable(candidate)) resolved.add(candidate);
    }
    return [...resolved];
  }

  function environment() {
    const env = { ...process.env, PATH: buildAugmentedPath() };
    delete env.BASH_XTRACEFD;
    delete env.BASH_ENV;
    delete env.ENV;
    return env;
  }

  return { candidates, environment };
}
