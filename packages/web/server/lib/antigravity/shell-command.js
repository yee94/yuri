import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const WINDOWS = process.platform === 'win32';
const MAX_OUTPUT_BYTES = 64 * 1024;

function start(shell, command, cwd, env) {
  const name = path.basename(shell).toLowerCase();
  const cmd = WINDOWS && name === 'cmd.exe';
  const powershell = /^(?:pwsh|powershell)(?:\.exe)?$/.test(name);
  let args = ['-c', command];
  if (cmd) args = ['/d', '/s', '/c', `"${command}"`];
  if (powershell) args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
  return spawn(path.resolve(shell), args, {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: !WINDOWS,
    windowsHide: true, windowsVerbatimArguments: cmd,
  });
}

export async function runShellCommand({ config, command, cwd, block, signal, onProgress }) {
  const env = config.environment();
  let remaining = MAX_OUTPUT_BYTES;
  for (const shell of config.candidates()) {
    if (signal.aborted) return false;
    let child;
    try {
      child = start(shell, command, cwd, env);
    } catch {
      continue;
    }
    let launchFailed = false;
    let forceTimer;
    child.once('error', () => { launchFailed = !child.pid; });
    const exited = new Promise((resolve) => child.once('close', (exitCode, exitSignal) => resolve({ exitCode, exitSignal })));

    const killGroup = (name) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, name); } catch { /* already gone */ }
    };
    const closeOutput = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const cancel = () => {
      if (!child.pid) return;
      if (WINDOWS) {
        const taskkill = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, (error) => {
          if (error && child.exitCode === null && child.signalCode === null) child.kill();
          closeOutput();
        });
      } else {
        killGroup('SIGTERM');
        forceTimer = setTimeout(() => {
          killGroup('SIGKILL');
          closeOutput();
        }, 1000);
        forceTimer.unref();
      }
    };
    signal.addEventListener('abort', cancel, { once: true });

    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    [child.stdout, child.stderr].forEach((stream, index) => {
      stream.on('data', (chunk) => {
        if (block.truncated) return;
        const bytes = Math.min(chunk.length, remaining);
        block.text += decoders[index].write(chunk.subarray(0, bytes));
        remaining -= bytes;
        if (bytes < chunk.length) block.truncated = true;
        onProgress();
      });
    });
    const { exitCode, exitSignal } = await exited;
    signal.removeEventListener('abort', cancel);
    if (forceTimer) {
      clearTimeout(forceTimer);
      killGroup('SIGKILL');
    }
    if (launchFailed) continue;
    if (!block.truncated) {
      for (const decoder of decoders) block.text += decoder.end();
    }
    if (exitCode !== null) block.exitCode = exitCode;
    if (exitSignal !== null) block.signal = exitSignal;
    return true;
  }
  return false;
}
