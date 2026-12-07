import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNshExecutable } from './nsh-toolchain.mjs';
import { stageNativeApplication, validateNativeApplicationBundle } from './stage-native-application.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = path.join(packageRoot, 'desktop');
const args = new Set(process.argv.slice(2));
const debug = args.has('--debug');
const hostOnly = args.has('--host-only');
const withDev = args.has('--dev') || debug;
const release = args.has('--release') || (!debug && !hostOnly);
const skipBundle = args.has('--no-bundle');

const cargoArgs = ['build', '--manifest-path', path.join(desktopDir, 'Cargo.toml')];
if (release) cargoArgs.push('--release');
if (withDev) cargoArgs.push('--features', 'dev');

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
      cargoArgs.push(
        '--config',
        `patch."https://github.com/longbridge/nsh".${name}.path="${cratePath.replace(/\\/g, '/')}"`,
      );
    }
  }
}

const env = {
  ...process.env,
  PATH: `${process.env.HOME ?? ''}/.cargo/bin:${process.env.PATH ?? ''}`,
};

execFileSync('cargo', cargoArgs, { cwd: desktopDir, env, stdio: 'inherit' });

const profile = release ? 'release' : 'debug';
const exeName = process.platform === 'win32' ? 'yuri-nsh-desktop.exe' : 'yuri-nsh-desktop';
const builtBin = path.join(desktopDir, 'target', profile, exeName);
if (!existsSync(builtBin)) {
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
  const nshBin = await resolveNshExecutable();
  const stageParent = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-stage-'));
  const stageRoot = path.join(stageParent, 'stage');
  try {
    const staged = await stageNativeApplication({ root: stageRoot });
    rmSync(bundleDir, { recursive: true, force: true });
    execFileSync(
      nshBin,
      ['build', staged.entry, '--release', '--out', bundleDir],
      { cwd: staged.cwd, stdio: 'inherit' },
    );
    await validateNativeApplicationBundle(bundleDir, staged.manifest);
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }
  rmSync(guiPreviewDir, { recursive: true, force: true });
  execFileSync(
    process.execPath,
    [path.join(packageRoot, 'scripts', 'build-gui-plugin-preview.mjs'), '--out', guiPreviewDir],
    { cwd: packageRoot, stdio: 'inherit' },
  );
}

if (process.platform === 'darwin') {
  const appBundle = path.join(outRoot, 'YuriNative.app');
  const contents = path.join(appBundle, 'Contents');
  const macosDir = path.join(contents, 'MacOS');
  const resourcesNsh = path.join(contents, 'Resources', 'nsh');
  rmSync(appBundle, { recursive: true, force: true });
  mkdirSync(macosDir, { recursive: true });
  mkdirSync(resourcesNsh, { recursive: true });

  cpSync(builtBin, path.join(macosDir, 'YuriNative'));
  if (existsSync(bundleDir)) {
    cpSync(bundleDir, resourcesNsh, { recursive: true });
  }
  if (existsSync(guiPreviewDir)) {
    cpSync(guiPreviewDir, path.join(contents, 'Resources', 'gui-plugin-preview'), { recursive: true });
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
  <string>YuriNative</string>
  <key>CFBundleIdentifier</key>
  <string>com.yee94.yuri.nsh</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Yuri Native</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>Yuri uses the microphone for voice dictation.</string>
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
  const winOut = path.join(outRoot, 'YuriNative-win');
  rmSync(winOut, { recursive: true, force: true });
  mkdirSync(path.join(winOut, 'nsh'), { recursive: true });
  cpSync(builtBin, path.join(winOut, 'YuriNative.exe'));
  if (existsSync(bundleDir)) {
    cpSync(bundleDir, path.join(winOut, 'nsh'), { recursive: true });
  }
  if (existsSync(guiPreviewDir)) {
    cpSync(guiPreviewDir, path.join(winOut, 'gui-plugin-preview'), { recursive: true });
  }
  console.log(winOut);
} else {
  console.log(builtBin);
}
