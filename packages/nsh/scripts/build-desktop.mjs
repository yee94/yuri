import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertNshRevision, nshRevision, resolveNshExecutable } from './nsh-toolchain.mjs';
import { readDesktopOtaConfig, writeDesktopOtaConfig } from './desktop-ota-config.mjs';
import { stageWindowsTerminal, verifyWindowsTerminal } from './windows-terminal.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = path.join(packageRoot, 'desktop');
const argv = process.argv.slice(2);
const readArgValue = flag => {
  const idx = argv.indexOf(flag);
  if (idx >= 0) {
    const val = argv[idx + 1];
    if (!val || val.startsWith('--')) throw new Error(`${flag} requires a value`);
    return val;
  }
  const prefixed = argv.find(item => item.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : '';
};
const args = new Set(argv);
const stageGatewayOnlyDir = readArgValue('--stage-gateway-only');
const gatewayDistOverride = readArgValue('--gateway-dist');
const requireSwarmSdks =
  args.has('--require-swarm-sdks') ||
  ['1', 'true', 'yes'].includes((process.env.YURI_SWARM_SDKS_REQUIRED || '').trim().toLowerCase());
const debug = args.has('--debug');
const hostOnly = args.has('--host-only');
const withDev = args.has('--dev') || debug;
const release = args.has('--release') || (!debug && !hostOnly);
const skipBundle = args.has('--no-bundle') || Boolean(stageGatewayOnlyDir);
const skipGateway = args.has('--no-gateway');
const bundleBun = args.has('--bundle-bun') || process.env.YURI_BUNDLE_BUN === '1';
const repoRoot = path.resolve(packageRoot, '../..');
const webDir = path.join(repoRoot, 'packages', 'web');
const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const releaseVersion = (process.env.YURI_NSH_RELEASE_VERSION || '').trim() || rootPkg.version || '0.1.0';
const releaseBuild = (process.env.YURI_NSH_RELEASE_BUILD || '').trim() || '1';
const bundleName = (process.env.YURI_DESKTOP_BUNDLE_NAME || '').trim() || 'YuriNative';
const displayName = (process.env.YURI_DESKTOP_DISPLAY_NAME || '').trim() || (bundleName === 'Yuri' ? 'Yuri' : 'Yuri Native');
const { schemes } = JSON.parse(readFileSync(path.join(packageRoot, 'nsh.json'), 'utf8'));

const cargoArgs = ['build', '--manifest-path', path.join(desktopDir, 'Cargo.toml')];
if (release) cargoArgs.push('--release');
if (withDev) cargoArgs.push('--features', 'dev');

const sdkArgs = [];
const nshSourceDir = process.env.NSH_SOURCE_DIR;
if (nshSourceDir) {
  const resolved = path.resolve(nshSourceDir);
  const crates = [
    'nsh-engine',
    'nsh-base',
    'nsh-core',
    'nsh-platform-macos',
    'nsh-platform-windows',
    'nsh-platform-apple',
    'nsh-dev',
    'nsh-testing',
    'nsh-js',
    'nsh-package',
    'nsh-i18n',
    'nsh-updater',
    'nsh-macros',
    'nsh-gpu',
  ];
  for (const name of crates) {
    const cratePath = path.join(resolved, 'crates', name);
    if (existsSync(cratePath)) {
      sdkArgs.push(
        '--config',
        `patch."https://github.com/longbridge/nsh".${name}.path="${cratePath.replace(/\\/g, '/')}"`,
      );
    }
  }
}

const cargoBin = path.join(homedir(), '.cargo', 'bin');
const env = {
  ...process.env,
  PATH: [process.env.PATH ?? '', cargoBin].filter(Boolean).join(path.delimiter),
};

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

const prebuilt = process.env.YURI_DESKTOP_PREBUILT_HOST;
if (prebuilt && (withDev || hostOnly || !release || args.has('--test-input') || args.has('--test-popover'))) {
  throw new Error('Only release packaging accepts a prebuilt desktop host');
}
if (!stageGatewayOnlyDir && !prebuilt && process.platform === 'win32') {
  const { stageWindowsInput } = await import('../desktop/windows-input/stage.mjs');
  sdkArgs.push(...stageWindowsInput(env, sdkArgs));
  if (args.has('--test-input') || args.has('--test-popover')) {
    const filter = args.has('--test-popover') ? 'yuri_popover_' : 'yuri_inline_';
    execFileSync('cargo', ['test', ...sdkArgs, '-p', 'nsh-platform-windows', '--lib', filter], { cwd: desktopDir, env, stdio: 'inherit' });
    process.exit(0);
  }
}
if (!stageGatewayOnlyDir && !prebuilt) {
  const { stageWindowAppearance } = await import('../desktop/window-appearance/stage.mjs');
  sdkArgs.push(...stageWindowAppearance(env, sdkArgs));
  execFileSync('cargo', [...cargoArgs, ...sdkArgs], { cwd: desktopDir, env, stdio: 'inherit' });
}

const profile = release ? 'release' : 'debug';
const exeName = process.platform === 'win32' ? 'yuri-nsh-desktop.exe' : 'yuri-nsh-desktop';
const builtBin = prebuilt ? path.resolve(repoRoot, prebuilt) : path.join(desktopDir, 'target', profile, exeName);
if (!stageGatewayOnlyDir && !existsSync(builtBin)) {
  throw new Error(`Expected built desktop host binary at ${builtBin}`);
}

const outRoot = path.join(packageRoot, '.nsh', 'out', 'desktop');
mkdirSync(outRoot, { recursive: true });

if (hostOnly) {
  console.log(builtBin);
  process.exit(0);
}

const bundleDir = path.join(outRoot, 'bundle');
const guiPreviewDir = path.join(outRoot, 'gui-plugin-preview');
if (!skipBundle) {
  const { stageNativeApplication, validateNativeApplicationBundle } = await import('./stage-native-application.mjs');
  const nshBin = await resolveDesktopNshBin();
  // The bundle imports runtime exports (e.g. `nsh:rt`'s `clone`) from the CLI's
  // revision; a newer CLI against the pinned Rust platform crate compiles a
  // bundle the desktop host cannot evaluate, leaving the window stuck at startup.
  if (!nshSourceDir) {
    assertNshRevision(nshBin);
  }
  const stageParent = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-stage-'));
  const stageRoot = path.join(stageParent, 'stage');
  try {
    const staged = await stageNativeApplication({ root: stageRoot, entry: 'packages/nsh/DesktopApp.tsx' });
    rmSync(bundleDir, { recursive: true, force: true });
    execFileSync(
      nshBin,
      ['build', staged.entry, '--release', '--split', '--out', bundleDir],
      { cwd: staged.cwd, stdio: 'inherit' },
    );
    await validateNativeApplicationBundle(bundleDir, staged.manifest);
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }
  const nshTsconfig = path.join(packageRoot, '.nsh', 'tsconfig.json');
  if (!existsSync(nshTsconfig)) {
    const scaffoldParent = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-scaffold-'));
    const scaffoldDir = path.join(scaffoldParent, 'scaffold');
    try {
      execFileSync(nshBin, ['init', scaffoldDir, '--template', 'ts'], { stdio: 'inherit' });
      mkdirSync(path.join(packageRoot, '.nsh'), { recursive: true });
      cpSync(path.join(scaffoldDir, '.nsh'), path.join(packageRoot, '.nsh'), { recursive: true });
    } finally {
      rmSync(scaffoldParent, { recursive: true, force: true });
    }
  }
  rmSync(guiPreviewDir, { recursive: true, force: true });
  execFileSync(
    process.execPath,
    [path.join(packageRoot, 'scripts', 'build-gui-plugin-preview.mjs'), '--out', guiPreviewDir],
    { cwd: packageRoot, stdio: 'inherit' },
  );
}

const resolveBunExecutable = () => {
  const explicit = process.env.YURI_BUN_BIN?.trim();
  if (explicit && existsSync(explicit)) return realpathSync(explicit);
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(lookup, [exe], { env, encoding: 'utf8' }).trim().split(/\r?\n/)[0]?.trim();
    if (out && existsSync(out)) return realpathSync(out);
  } catch {
    // fallback below
  }
  const homeCandidate = path.join(homedir(), '.bun', 'bin', exe);
  if (existsSync(homeCandidate)) return realpathSync(homeCandidate);
  throw new Error(`Unable to locate ${exe}; set YURI_BUN_BIN`);
};

const gatewayDistDir = gatewayDistOverride ? path.resolve(gatewayDistOverride) : path.join(webDir, 'dist-gateway');
const gatewayNativeStageDir = path.join(webDir, 'native');
if (!skipGateway && !gatewayDistOverride) {
  const bunBin = resolveBunExecutable();
  const gatewayArgs = ['run', '--cwd', webDir, 'build:gateway'];
  if (requireSwarmSdks) gatewayArgs.push('--', '--require-swarm-sdks');
  execFileSync(bunBin, gatewayArgs, {
    cwd: repoRoot,
    env: {
      ...env,
      YURI_STAGE_LOCAL_NATIVE: '1',
      ...(requireSwarmSdks ? { YURI_SWARM_SDKS_REQUIRED: '1' } : {}),
    },
    stdio: 'inherit',
  });
}

const stageGatewayServer = async dst => {
  if (skipGateway) return;
  mkdirSync(dst, { recursive: true });
  writeFileSync(path.join(dst, 'package.json'), `${JSON.stringify({ type: 'module', version: releaseVersion }, null, 2)}\n`);
  cpSync(path.join(desktopDir, 'local-server.mjs'), path.join(dst, 'local-server.mjs'));
  if (existsSync(gatewayDistDir)) {
    cpSync(gatewayDistDir, path.join(dst, 'dist-gateway'), {
      recursive: true,
      filter: entryPath => !entryPath.endsWith('.map'),
    });
  }
  if (existsSync(gatewayNativeStageDir)) {
    cpSync(gatewayNativeStageDir, path.join(dst, 'native'), { recursive: true });
  }
  const swarmSdksUrl = pathToFileURL(path.join(webDir, 'scripts', 'swarm-sdks.mjs')).href;
  const { verifyStagedSwarmSdks } = await import(swarmSdksUrl);
  await verifyStagedSwarmSdks(path.join(dst, 'dist-gateway'), { required: requireSwarmSdks });
  const portableBuildUrl = pathToFileURL(path.join(webDir, 'scripts', 'portable', 'build.mjs')).href;
  const { copyProductionDependencies, assertContainedSymlinks } = await import(portableBuildUrl);
  await copyProductionDependencies(webDir, dst, { runtimeOnly: !withDev });
  if (process.platform === 'win32') {
    stageWindowsTerminal(dst);
  } else {
    await assertContainedSymlinks(dst);
  }
};

if (stageGatewayOnlyDir) {
  await stageGatewayServer(path.resolve(stageGatewayOnlyDir));
  console.log(path.resolve(stageGatewayOnlyDir));
  process.exit(0);
}

const writeStartupChunksManifest = dir => {
  const visited = [];
  const seen = new Set();
  const queue = ['bundle.js'];
  while (queue.length > 0) {
    const file = queue.shift();
    const full = path.join(dir, file);
    if (!existsSync(full)) continue;
    const src = readFileSync(full, 'utf8');
    for (const m of src.matchAll(/\b(?:from|import)\s*["']\.\/([^"'/]+\.js)["']/g)) {
      const spec = m[1];
      if (!seen.has(spec)) {
        seen.add(spec);
        visited.push(spec);
        queue.push(spec);
      }
    }
  }
  writeFileSync(path.join(dir, 'startup-chunks.json'), JSON.stringify(visited));
  return new Set(visited);
};

const copyDesktopBundle = (src, dst) => {
  const startupJs = writeStartupChunksManifest(src);
  const startupNshc = new Set([...startupJs].map(f => f.replace(/\.js$/, '.nshc')));
  cpSync(src, dst, {
    recursive: true,
    // Ship precompiled `bundle.nshc` + static startup `*.nshc` + on-demand lazy `*.js` chunks + assets.
    // Exclude `.js.map`, unused root `bundle.js`, startup chunk `.js` (already compiled to `.nshc`),
    // and lazy chunk `.nshc` (loaded on demand from `.js`).
    filter: entryPath => {
      const rel = path.relative(src, entryPath);
      if (!rel || rel === 'assets' || rel.startsWith(`assets${path.sep}`)) return true;
      if (rel.endsWith('.map')) return false;
      if (rel === 'bundle.js') return false;
      if (rel === 'bundle.nshc' || rel === 'app.json' || rel === 'capabilities.json' || rel === 'startup-chunks.json') {
        return true;
      }
      if (rel.endsWith('.nshc')) return startupNshc.has(rel);
      if (rel.endsWith('.js')) return !startupJs.has(rel);
      return true;
    },
  });
};

if (process.platform === 'darwin') {
  const appBundle = path.join(outRoot, `${bundleName}.app`);
  const contents = path.join(appBundle, 'Contents');
  const macosDir = path.join(contents, 'MacOS');
  const resourcesNsh = path.join(contents, 'Resources', 'nsh');
  rmSync(appBundle, { recursive: true, force: true });
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesNsh, { recursive: true });

  cpSync(builtBin, path.join(macosDir, bundleName));
  cpSync(fileURLToPath(new URL('./macos-app-light.icns', import.meta.url)), path.join(contents, 'Resources', 'icon.icns'));
  cpSync(fileURLToPath(new URL('./macos-app.icns', import.meta.url)), path.join(contents, 'Resources', 'icon-dark.icns'));
  if (existsSync(bundleDir)) {
    copyDesktopBundle(bundleDir, resourcesNsh);
  }
  if (!withDev) {
    const otaConfig = await readDesktopOtaConfig(process.env);
    await writeDesktopOtaConfig(otaConfig, resourcesNsh, { displayName });
  }
  if (existsSync(guiPreviewDir)) {
    cpSync(guiPreviewDir, path.join(contents, 'Resources', 'gui-plugin-preview'), { recursive: true });
  }
  await stageGatewayServer(path.join(contents, 'Resources', 'server'));
  if (bundleBun) {
    const bunSrc = resolveBunExecutable();
    const bunDstDir = path.join(contents, 'Resources', 'bun', 'bin');
    mkdirSync(bunDstDir, { recursive: true });
    const bunDst = path.join(bunDstDir, 'bun');
    cpSync(bunSrc, bunDst);
    chmodSync(bunDst, 0o755);
  }

  writeFileSync(
    path.join(contents, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleAllowMixedLocalizations</key>
  <true/>
  <key>CFBundleLocalizations</key>
  <array>
    <string>en</string>
    <string>zh-Hans</string>
    <string>zh-Hant</string>
    <string>ja</string>
    <string>ko</string>
    <string>fr</string>
    <string>es</string>
    <string>pl</string>
    <string>pt-BR</string>
    <string>uk</string>
  </array>
  <key>CFBundleExecutable</key>
  <string>${bundleName}</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundleIdentifier</key>
  <string>com.yee94.yuri.nsh</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleDisplayName</key>
  <string>${displayName}</string>
  <key>CFBundleName</key>
  <string>${displayName}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
${withDev ? '' : `  <key>CFBundleURLTypes</key>
  <array><dict>
    <key>CFBundleURLName</key><string>com.yee94.yuri.nsh</string>
    <key>CFBundleURLSchemes</key>
    <array>${schemes.map(scheme => `<string>${scheme}</string>`).join('')}</array>
  </dict></array>
`}  <key>CFBundleShortVersionString</key>
  <string>${releaseVersion}</string>
  <key>CFBundleVersion</key>
  <string>${releaseBuild}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>Yuri uses the microphone for voice dictation.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Yuri uses Screen Recording for Remote Desktop streaming.</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoadsInWebContent</key>
    <true/>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`,
  );
  console.log(appBundle);
} else if (process.platform === 'win32') {
  const winOut = path.join(outRoot, `${bundleName}-win`);
  rmSync(winOut, { recursive: true, force: true });
  mkdirSync(path.join(winOut, 'nsh'), { recursive: true });
  cpSync(builtBin, path.join(winOut, `${bundleName}.exe`));
  if (existsSync(bundleDir)) {
    copyDesktopBundle(bundleDir, path.join(winOut, 'nsh'));
  }
  cpSync(fileURLToPath(new URL('./windows-installer.ico', import.meta.url)), path.join(winOut, 'nsh', 'icon.ico'));
  if (!withDev) {
    const otaConfig = await readDesktopOtaConfig(process.env);
    await writeDesktopOtaConfig(otaConfig, path.join(winOut, 'nsh'), { displayName });
  }
  if (existsSync(guiPreviewDir)) {
    cpSync(guiPreviewDir, path.join(winOut, 'gui-plugin-preview'), { recursive: true });
  }
  await stageGatewayServer(path.join(winOut, 'server'));
  if (bundleBun) {
    const bunSrc = resolveBunExecutable();
    const bunDstDir = path.join(winOut, 'bun');
    mkdirSync(bunDstDir, { recursive: true });
    cpSync(bunSrc, path.join(bunDstDir, 'bun.exe'));
    if (!skipGateway) verifyWindowsTerminal(path.join(bunDstDir, 'bun.exe'), path.join(winOut, 'server'));
  }
  console.log(winOut);
} else {
  console.log(builtBin);
}
