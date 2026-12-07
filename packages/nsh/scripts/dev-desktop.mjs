import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNshExecutable } from './nsh-toolchain.mjs';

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

const nshBin = await resolveNshExecutable();
const exeName = process.platform === 'win32' ? 'yuri-nsh-desktop.exe' : 'yuri-nsh-desktop';
const hostBin = path.join(packageRoot, 'desktop', 'target', 'debug', exeName);

const devServer = spawn(nshBin, ['dev', 'App.tsx', '--server-only', '--release', '--port', port], {
  cwd: packageRoot,
  stdio: 'inherit',
});

const shutdown = () => {
  devServer.kill('SIGTERM');
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

setTimeout(() => {
  const hostProc = spawn(hostBin, ['--dev-server', `ws://127.0.0.1:${port}/ws`], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  hostProc.on('exit', code => {
    shutdown();
    process.exit(code ?? 0);
  });
}, 1200);
