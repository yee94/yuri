import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const shellFiles = [
  'packages/nsh/android/AndroidManifest.xml', 'packages/nsh/android/res', 'packages/nsh/android/src',
  'packages/nsh/ios', 'packages/nsh/nsh.json', 'packages/nsh/scripts/build-ota-sdk.mjs',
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
    hash.update(file).update('\0').update(createHash('sha256').update(await readFile(path.join(root, file))).digest());
  }
  return hash.digest('hex');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(await otaShellFingerprint());
