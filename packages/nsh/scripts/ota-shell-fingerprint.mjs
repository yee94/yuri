import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopOtaShellFingerprint } from './desktop-ota-config.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sdkBuilder = 'packages/nsh/scripts/build-ota-sdk.mjs';
// This exact revision changes workspace reuse and cleanup only. Keep the previous
// fingerprint; any other builder revision is hashed in full as before.
const cachedSdkBuilderHash = 'b96eded39e584ad91cfde991808bb8e28ffb04d77858af07c3aeadd3f9919333';
const previousSdkBuilderHash = 'a647bfd9493ee6c2f69856ca4e8425d86042160a1af05402f3ee25bde36afd3b';
const shellFiles = [
  'packages/nsh/android/AndroidManifest.xml', 'packages/nsh/android/res', 'packages/nsh/android/src',
  'packages/nsh/ios', 'packages/nsh/nsh.json', sdkBuilder,
  'packages/nsh/scripts/build-ios.mjs', 'packages/nsh/scripts/build-android.mjs', 'packages/nsh/scripts/ota-config.mjs',
  'packages/nsh/scripts/nsh-toolchain.mjs',
  'packages/nsh/scripts/build-gui-plugin-preview.mjs', 'packages/nsh/scripts/generate-branding.swift', 'packages/nsh/terminal-offline.mjs',
  'packages/nsh/assets/fonts/jetbrains-mono', 'assets/brand/yuri', 'packages/mobile/ios/App/App/YuriViewExportRenderer.swift',
  'packages/mobile/ios/App/App/YuriLiveActivityManager.swift', 'packages/mobile/ios/App/YuriWidget/YuriActivityAttributes.swift',
  'packages/mobile/ios/App/YuriWidget/YuriLiveActivity.swift',
];

async function files(relative) {
  const children = await readdir(path.join(root, relative), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!children) return [relative];
  return (await Promise.all(children.filter(child => !child.name.endsWith('.md')).map(child => files(path.join(relative, child.name))))).flat();
}

export async function otaShellFingerprint() {
  const hash = createHash('sha256');
  for (const file of (await Promise.all(shellFiles.map(files))).flat().sort()) {
    const digest = createHash('sha256').update(await readFile(path.join(root, file))).digest('hex');
    const shellDigest = file === sdkBuilder && digest === cachedSdkBuilderHash ? previousSdkBuilderHash : digest;
    hash.update(file).update('\0').update(Buffer.from(shellDigest, 'hex'));
  }
  return hash.digest('hex');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] || 'mobile';
  if (target === 'desktop') console.log(await desktopOtaShellFingerprint());
  else if (target === 'mobile') console.log(await otaShellFingerprint());
  else throw new Error(`Unknown NSH OTA shell target: ${target}`);
}
