#!/usr/bin/env node
/**
 * Stages publishable per-platform npm packages for the Rust `packages/gateway-native` engine:
 *   - @yuriai/gateway-native-linux-x64-gnu
 *   - @yuriai/gateway-native-linux-arm64-gnu
 *   - @yuriai/gateway-native-darwin-arm64
 *   - @yuriai/gateway-native-darwin-x64
 *   - @yuriai/gateway-native-win32-x64
 *
 * `@yuriai/web` lists these in `optionalDependencies` so `npm install -g @yuriai/web` on Linux/macOS/Windows
 * automatically installs the matching prebuilt Rust FFI library + NDJSON sidecar binary, while keeping
 * graceful TypeScript fallback on unsupported architectures.
 *
 * Usage:
 *   node packages/gateway-native/scripts/stage-npm-packages.mjs [--artifact-dir <path>] [--target <platform-key>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, '..');
const webPkgPath = path.resolve(nativeRoot, '../web/package.json');
const webPkg = JSON.parse(fs.readFileSync(webPkgPath, 'utf8'));
const version = webPkg.version;

const PLATFORMS = [
  {
    key: 'linux-x64-gnu',
    pkgName: '@yuriai/gateway-native-linux-x64-gnu',
    os: ['linux'],
    cpu: ['x64'],
    libc: ['glibc'],
    libFile: 'libyuri_gateway_native.so',
    binFile: 'yuri-gateway-native',
  },
  {
    key: 'linux-arm64-gnu',
    pkgName: '@yuriai/gateway-native-linux-arm64-gnu',
    os: ['linux'],
    cpu: ['arm64'],
    libc: ['glibc'],
    libFile: 'libyuri_gateway_native.so',
    binFile: 'yuri-gateway-native',
  },
  {
    key: 'darwin-arm64',
    pkgName: '@yuriai/gateway-native-darwin-arm64',
    os: ['darwin'],
    cpu: ['arm64'],
    libFile: 'libyuri_gateway_native.dylib',
    binFile: 'yuri-gateway-native',
  },
  {
    key: 'darwin-x64',
    pkgName: '@yuriai/gateway-native-darwin-x64',
    os: ['darwin'],
    cpu: ['x64'],
    libFile: 'libyuri_gateway_native.dylib',
    binFile: 'yuri-gateway-native',
  },
  {
    key: 'win32-x64',
    pkgName: '@yuriai/gateway-native-win32-x64',
    os: ['win32'],
    cpu: ['x64'],
    libFile: 'yuri_gateway_native.dll',
    binFile: 'yuri-gateway-native.exe',
  },
];

const args = process.argv.slice(2);
let artifactDir = path.join(nativeRoot, 'target/release');
let onlyTarget = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--artifact-dir' && args[i + 1]) artifactDir = path.resolve(args[++i]);
  if (args[i] === '--target' && args[i + 1]) onlyTarget = args[++i];
}

const currentPlatformKey =
  process.platform === 'linux' ? `linux-${process.arch}-gnu` : `${process.platform}-${process.arch}`;
const outRoot = path.join(nativeRoot, 'npm');
fs.mkdirSync(outRoot, { recursive: true });

for (const plat of PLATFORMS) {
  if (onlyTarget && plat.key !== onlyTarget) continue;
  const dir = path.join(outRoot, plat.key);
  fs.mkdirSync(dir, { recursive: true });

  const pkgJson = {
    name: plat.pkgName,
    version,
    description: `Prebuilt Rust native engine (Relay E2EE, FS scanner, Git fast-path) for @yuriai/web (${plat.key})`,
    license: webPkg.license || 'Elastic-2.0',
    author: webPkg.author || 'yee94',
    publishConfig: { access: 'public' },
    os: plat.os,
    cpu: plat.cpu,
    ...(plat.libc ? { libc: plat.libc } : {}),
    files: [plat.libFile, plat.binFile, 'README.md'],
  };
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'README.md'),
    `# ${plat.pkgName}\n\nPrebuilt Rust native engine for \`@yuriai/web\` on \`${plat.key}\`.\n`,
    'utf8',
  );

  // Copy compiled binaries when staging for the matching host or explicit --target
  const shouldCopyArtifacts = onlyTarget === plat.key || (!onlyTarget && plat.key === currentPlatformKey);
  if (shouldCopyArtifacts) {
    const srcLib = path.join(artifactDir, plat.libFile);
    const srcBin = path.join(artifactDir, plat.binFile);
    let copied = 0;
    if (fs.existsSync(srcLib)) {
      fs.copyFileSync(srcLib, path.join(dir, plat.libFile));
      copied += 1;
    }
    if (fs.existsSync(srcBin)) {
      fs.copyFileSync(srcBin, path.join(dir, plat.binFile));
      if (!plat.binFile.endsWith('.exe')) fs.chmodSync(path.join(dir, plat.binFile), 0o755);
      copied += 1;
    }
    console.log(`[stage-npm-packages] staged ${plat.pkgName}@${version} (${copied} binaries copied from ${path.relative(nativeRoot, artifactDir)})`);
  } else {
    console.log(`[stage-npm-packages] wrote manifest for ${plat.pkgName}@${version}`);
  }
}
