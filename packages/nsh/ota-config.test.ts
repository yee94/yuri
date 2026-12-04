import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { assertOtaSdk, otaSdkMarker, readOtaConfig, writeShellOtaConfig } from './scripts/ota-config.mjs';
import { nshVersion } from './scripts/nsh-toolchain.mjs';

const publicKey = Buffer.alloc(32, 1).toString('base64');
const options = {
  YURI_NSH_RELEASE_VERSION: '1.2.0-beta.3', YURI_NSH_RELEASE_BUILD: '432',
  YURI_NSH_OTA_BASE: 'https://updates.example.com/nsh-ota/2',
  YURI_NSH_OTA_MANIFEST_KEY: publicKey,
  YURI_NSH_OTA_PACKAGE_ROOT: publicKey,
};

test('configured shells share channel and package trust configuration', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'nsh-ota-config-'));
  try {
    const config = await readOtaConfig(options);
    expect((await readOtaConfig({})).updater).toBeNull();
    await expect(readOtaConfig({ ...options, YURI_NSH_OTA_BASE: 'http://updates.example.com/nsh-ota/2' })).rejects.toThrow('trusted HTTPS');
    await expect(readOtaConfig({ ...options, YURI_NSH_OTA_MANIFEST_KEY: '' })).rejects.toThrow('both public keys');
    await expect(writeShellOtaConfig(config, root, 'ios', root)).rejects.toThrow('OTA-enabled NSH SDK');
    await writeFile(path.join(root, 'yuri-ota-sdk-ios'), '0.7.2\n');
    await expect(writeShellOtaConfig(config, root, 'ios', root)).rejects.toThrow('OTA-enabled NSH SDK');
    for (const platform of ['ios', 'android'] as const) {
      await writeFile(path.join(root, `yuri-ota-sdk-${platform}`), otaSdkMarker(platform));
      await writeShellOtaConfig(config, root, platform, path.join(root, platform), platform === 'ios');
      const file = JSON.parse(await readFile(path.join(root, platform, 'nsh/assets/nsh-updater.json'), 'utf8'));
      expect(file).toMatchObject({ id: 'com.yee94.yuri.nsh', version: '1.2.0-beta.3', build: 432,
        url: 'https://updates.example.com/nsh-ota/2/stable/latest.json',
        channels: { beta: 'https://updates.example.com/nsh-ota/2/beta/latest.json' }, publicKey });
      expect(file.packages).toEqual(platform === 'android' ? { roots: [publicKey] } : undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('production shells reject a stock or stale NSH SDK even without OTA configuration', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'nsh-ota-sdk-'));
  try {
    const marker = otaSdkMarker('android');
    expect(marker).toMatch(new RegExp(`^${nshVersion.replaceAll('.', '\\.')}\\n[0-9a-f]{64}\\n$`));
    await expect(assertOtaSdk(root, 'android')).rejects.toThrow('OTA-enabled NSH SDK for android');
    await writeFile(path.join(root, 'yuri-ota-sdk-android'), `${nshVersion}\n`);
    await expect(assertOtaSdk(root, 'android')).rejects.toThrow('OTA-enabled NSH SDK for android');
    await writeFile(path.join(root, 'yuri-ota-sdk-android'), `${nshVersion}\n${'0'.repeat(64)}\n`);
    await expect(assertOtaSdk(root, 'android')).rejects.toThrow('OTA-enabled NSH SDK for android');
    await writeFile(path.join(root, 'yuri-ota-sdk-android'), marker);
    await assertOtaSdk(root, 'android');
    await writeFile(path.join(root, 'yuri-ota-sdk-ios'), marker);
    await expect(assertOtaSdk(root, 'ios')).rejects.toThrow('OTA-enabled NSH SDK for ios');
    await writeFile(path.join(root, 'yuri-ota-sdk-ios'), otaSdkMarker('ios'));
    await assertOtaSdk(root, 'ios');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
