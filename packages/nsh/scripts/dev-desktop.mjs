import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nshRevision, resolveNshExecutable } from './nsh-toolchain.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const webDir = path.join(repoRoot, 'packages', 'web');
const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const noGatewayBuild = args.includes('--no-gateway-build');
const portIndex = args.indexOf('--port');
const port = portIndex >= 0 && args[portIndex + 1] ? args[portIndex + 1] : '8791';

if (!noBuild) {
  execFileSync(process.execPath, [path.join(packageRoot, 'scripts', 'build-desktop.mjs'), '--host-only', '--dev'], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
}

// Ensure the vNext Effect v4 + Bun + Rust Gateway bundle is up to date before spawning the desktop host.
const gatewayBundle = path.join(webDir, 'dist-gateway', 'index.mjs');
if (!noGatewayBuild || !existsSync(gatewayBundle)) {
  const bunBin = process.env.YURI_BUN_BIN?.trim() || 'bun';
  execFileSync(bunBin, ['run', '--cwd', webDir, 'build:gateway'], {
    cwd: repoRoot,
    env: { ...process.env, YURI_STAGE_LOCAL_NATIVE: '1' },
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

if (process.platform === 'darwin') {
  // app_icon.rs looks for ../Resources/icon.icns relative to the host executable.
  const resources = path.resolve(path.dirname(hostBin), '..', 'Resources');
  mkdirSync(resources, { recursive: true });
  copyFileSync(new URL('./macos-app-light.icns', import.meta.url), path.join(resources, 'icon.icns'));
  copyFileSync(new URL('./macos-app.icns', import.meta.url), path.join(resources, 'icon-dark.icns'));
}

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

// Keep the dev host strictly isolated from an installed production Yuri host:
// own data root + YURI_DEV=1 so dev mode never claims or replaces the production Relay host lock.
const dataRoot = process.env.YURI_NSH_DATA_DIR || path.join(
  process.platform === 'win32' ? process.env.APPDATA ?? homedir() : path.join(homedir(), 'Library', 'Application Support'),
  'com.yee94.yuri.nsh.dev',
);
const workspaceClientVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(webDir, 'package.json'), 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '';
  } catch {
    return '';
  }
})();
const hostEnv = {
  ...process.env,
  YURI_NSH_DATA_DIR: dataRoot,
  YURI_DATA_DIR: path.join(dataRoot, 'yuri'),
  YURI_DEV: '1',
  ...(workspaceClientVersion && !process.env.YURI_NSH_CLIENT_VERSION
    ? { YURI_NSH_CLIENT_VERSION: workspaceClientVersion }
    : {}),
};

console.log(`[desktop:dev] data: ${dataRoot}`);
console.log('[desktop:dev] backend: Yuri Gateway (Effect v4 + Bun + Rust, independent OpenCode service)');

setTimeout(() => {
  // Detached: avoid child process taking over the terminal's foreground group and swallowing Ctrl+C.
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
