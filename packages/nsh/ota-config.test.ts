import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { readOtaConfig, writeShellOtaConfig } from './scripts/ota-config.mjs';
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
    for (const platform of ['ios', 'android']) {
      await writeFile(path.join(root, `yuri-ota-sdk-${platform}`), `${nshVersion}\n`);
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
