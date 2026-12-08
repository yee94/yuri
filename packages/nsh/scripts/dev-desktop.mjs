import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProcessAlive, readSharedServiceRegistration } from '../../web/server/lib/opencode/shared-service.js';
import { nshRevision, resolveNshExecutable } from './nsh-toolchain.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const portIndex = args.indexOf('--port');
const port = portIndex >= 0 && args[portIndex + 1] ? args[portIndex + 1] : '8791';

if (!noBuild) {
  execFileSync(process.execPath, [path.join(packageRoot, 'scripts', 'build-desktop.mjs'), '--host-only', '--dev'], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
}

async function resolveDesktopNshBin() {
  if (process.platform !== 'win32') {
    return resolveNshExecutable();
  }
  const explicit = process.env.NSH_BIN?.trim();
  if (explicit && existsSync(explicit)) return path.resolve(explicit);
  const bundled = path.join(packageRoot, `.nsh/toolchain/nightly-${nshRevision.slice(0, 7)}/bin/nsh.exe`);
  if (existsSync(bundled)) return bundled;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of ['nsh.exe', 'nsh']) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error('Cannot find nsh.exe on PATH; set NSH_BIN');
}

const nshBin = await resolveDesktopNshBin();
const exeName = process.platform === 'win32' ? 'yuri-nsh-desktop.exe' : 'yuri-nsh-desktop';
const hostBin = path.join(packageRoot, 'desktop', 'target', 'debug', exeName);

const devServer = spawn(nshBin, ['dev', 'App.tsx', '--server-only', '--release', '--host', '127.0.0.1', '--port', port], {
  cwd: packageRoot,
  stdio: 'inherit',
});

let hostProc;
const shutdown = () => {
  devServer.kill('SIGTERM');
  hostProc?.kill('SIGTERM');
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);

// Keep the dev host apart from an installed Yuri: own data directories, and attach
// to a running OpenCode service without ever starting, restarting or stopping it.
const dataRoot = process.env.YURI_NSH_DATA_DIR || path.join(
  process.platform === 'win32' ? process.env.APPDATA ?? homedir() : path.join(homedir(), 'Library', 'Application Support'),
  'com.yee94.yuri.nsh.dev',
);
const hostEnv = { ...process.env, YURI_NSH_DATA_DIR: dataRoot, YURI_DATA_DIR: path.join(dataRoot, 'yuri') };

const service = await readSharedServiceRegistration();
if (!process.env.OPENCODE_HOST && service && isProcessAlive(service.pid)) {
  Object.assign(hostEnv, {
    OPENCODE_HOST: service.origin,
    OPENCODE_SKIP_START: 'true',
    OPENCODE_SERVER_PASSWORD: service.password ?? '',
  });
}
console.log(`[desktop:dev] data: ${dataRoot}`);
console.log(`[desktop:dev] OpenCode: ${hostEnv.OPENCODE_HOST ?? 'managed by the local server'}`);

setTimeout(() => {
  // Detached: the local server's login-shell probe would otherwise take over the
  // terminal's foreground group and swallow Ctrl+C.
  hostProc = spawn(hostBin, ['--dev-server', `ws://127.0.0.1:${port}/ws`], {
    cwd: packageRoot,
    env: hostEnv,
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: process.platform !== 'win32',
  });
  hostProc.on('exit', code => {
    shutdown();
    process.exit(code ?? 0);
  });
}, 1200);
