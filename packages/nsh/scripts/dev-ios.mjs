#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNshExecutable } from './nsh-toolchain.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundleID = 'com.yee94.yuri.nsh';
const args = process.argv.slice(2);
const usage = 'node packages/nsh/scripts/dev-ios.mjs [--device <simulator name|UDID>] [--port <port>] [--no-build]\nBuilds the hot-reload host, starts `nsh dev --server-only` and launches the app in a simulator connected to it.\nSaving a TSX file under packages/nsh (or the shared packages/ui sources it imports) reloads the running app.';
if (args.includes('--help')) { console.log(usage); process.exit(0); }

function option(name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value\n${usage}`);
  return value;
}
const known = new Set(['--device', '--port', '--no-build']);
args.forEach((arg, index) => {
  if (arg.startsWith('--') && !known.has(arg)) throw new Error(`Unknown option ${arg}\n${usage}`);
  if (!arg.startsWith('--') && !['--device', '--port'].includes(args[index - 1])) throw new Error(`Unexpected argument ${arg}\n${usage}`);
});
const port = Number(option('--port') ?? 8790);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be a TCP port');
const requested = option('--device');

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', stdio: options.capture ? 'pipe' : 'inherit', env: options.env ?? process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${commandArgs[0]} failed (${result.status})${options.capture ? `: ${result.stderr}` : ''}`);
  return result.stdout?.trim();
}

function simulator() {
  const listing = JSON.parse(run('xcrun', ['simctl', 'list', 'devices', '-j'], { capture: true }));
  const devices = Object.entries(listing.devices).filter(([runtime]) => runtime.includes('iOS')).flatMap(([, entries]) => entries.filter(entry => entry.isAvailable));
  const match = requested
    ? devices.find(entry => entry.udid === requested || entry.name === requested)
    : devices.find(entry => entry.state === 'Booted') ?? devices.filter(entry => entry.name.startsWith('iPhone')).at(-1);
  if (!match) throw new Error(requested ? `No available iOS simulator named or identified as ${requested}` : 'No available iPhone simulator; install one with `xcodebuild -downloadPlatform iOS`');
  return match;
}

if (!args.includes('--no-build')) run(process.execPath, [path.join(packageRoot, 'scripts/build-ios.mjs'), '--dev']);
const app = path.join(packageRoot, '.nsh/out/YuriNative-Dev.app');
const target = simulator();
const nsh = await resolveNshExecutable();
const url = `http://127.0.0.1:${port}`;

// Loopback only: the simulator shares the Mac's network, and the dev server serves the app's source.
// --release is required: the unminified graph keeps @pierre/diffs, which needs Intl.PluralRules at load and fails on NSH's engine.
const server = spawn(nsh, ['dev', '.', '--server-only', '--release', '--host', '127.0.0.1', '--port', String(port)], { cwd: packageRoot, stdio: 'inherit' });
let stopping = false;
const stop = code => { if (stopping) return; stopping = true; server.kill('SIGTERM'); process.exit(code); };
server.on('exit', code => { if (!stopping) { stopping = true; process.exit(code ?? 1); } });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(0));

const deadline = Date.now() + 180_000;
for (;;) {
  try { if ((await fetch(`${url}/bundle.js`)).ok) break; } catch { /* The first bundle is still compiling. */ }
  if (Date.now() > deadline) { console.error(`Dev server did not serve a bundle on ${url} within 180s`); stop(1); }
  await new Promise(resolve => setTimeout(resolve, 500));
}

try {
  if (target.state !== 'Booted') run('xcrun', ['simctl', 'boot', target.udid]);
  run('open', ['-a', 'Simulator']);
  run('xcrun', ['simctl', 'bootstatus', target.udid, '-b']);
  run('xcrun', ['simctl', 'install', target.udid, app]);
  spawnSync('xcrun', ['simctl', 'terminate', target.udid, bundleID], { stdio: 'ignore' });
  // The host expects the WebSocket endpoint, as `nsh dev --target ios` passes to its own host.
  run('xcrun', ['simctl', 'launch', target.udid, bundleID], { env: { ...process.env, SIMCTL_CHILD_YURI_NSH_DEV_SERVER: `ws://127.0.0.1:${port}/ws` } });
  console.log(`Yuri Native (hot reload) running on ${target.name} (${target.udid}), dev server ${url}. Ctrl-C stops the server.`);
} catch (error) {
  console.error(error.message);
  stop(1);
}
