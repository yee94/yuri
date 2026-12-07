import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const PLATFORM_PACKAGES = {
  'linux-x64': '@yuriai/relay-native-linux-x64',
  'linux-arm64': '@yuriai/relay-native-linux-arm64',
  'darwin-arm64': '@yuriai/relay-native-darwin-arm64',
  'darwin-x64': '@yuriai/relay-native-darwin-x64',
  'win32-x64': '@yuriai/relay-native-win32-x64',
};

export function resolveNativeBinary(binBaseName) {
  const envKey =
    binBaseName === 'yuri-push-relay' ? 'YURI_PUSH_RELAY_NATIVE_BIN' : 'YURI_RELAY_NATIVE_BIN';
  const envOverride = process.env[envKey];
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }

  const exeName = process.platform === 'win32' ? `${binBaseName}.exe` : binBaseName;
  const platformKey = `${process.platform}-${process.arch}`;
  const platformPkg = PLATFORM_PACKAGES[platformKey];

  // 1. Prebuilt platform optionalDependency package
  if (platformPkg) {
    try {
      const pkgJsonPath = require.resolve(`${platformPkg}/package.json`);
      const candidate = path.join(path.dirname(pkgJsonPath), exeName);
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Optional dependency not installed for this platform; fall through.
    }
  }

  // 2. Local staged directory or monorepo cargo build outputs
  const localCandidates = [
    path.join(pkgRoot, 'native', platformKey, exeName),
    path.join(pkgRoot, 'npm', platformKey, exeName),
    path.join(pkgRoot, 'target', 'release', exeName),
    path.join(pkgRoot, 'target', 'debug', exeName),
  ];
  for (const candidate of localCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  const hint = platformPkg
    ? `Ensure optional dependency "${platformPkg}" is installed (avoid --omit=optional) or build locally with "bun run --cwd packages/relay-native build:native".`
    : `Unsupported platform "${platformKey}". Build from source with Cargo or run the Docker image.`;
  throw new Error(`Unable to locate native binary "${exeName}". ${hint}`);
}

export function runNativeBinary(binBaseName, argv = process.argv.slice(2)) {
  let binPath;
  try {
    binPath = resolveNativeBinary(binBaseName);
  } catch (err) {
    const jsonMode = argv.includes('--json');
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify({ status: 'error', error: err.message })}\n`);
    } else {
      process.stderr.write(`${err.message}\n`);
    }
    process.exit(1);
  }

  const child = spawn(binPath, argv, {
    stdio: 'inherit',
    env: process.env,
  });

  const forwardSignal = (signal) => {
    if (!child.killed) {
      try {
        child.kill(signal);
      } catch {
        // Ignore ESRCH if child already exited.
      }
    }
  };

  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    process.stderr.write(`Failed to spawn ${binPath}: ${err.message}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 1);
    }
  });
}
