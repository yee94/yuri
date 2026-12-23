import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, verify } from 'node:crypto';
import { expect, test } from 'vitest';
import { assertOtaSdk, otaSdkMarker, readOtaConfig, writeShellOtaConfig } from './scripts/ota-config.mjs';
import { desktopOtaShellFingerprint, readDesktopOtaConfig, signUpdaterManifest, writeDesktopOtaConfig } from './scripts/desktop-ota-config.mjs';
import { desktopUpdatePlatforms } from './scripts/desktop-update-assets.mjs';
import { mobileAndroidApkPlatforms } from './scripts/mobile-update-assets.mjs';

test('desktop full releases require both archives and OTA-only releases retain verified archive entries and binary deltas', () => {
  const version = '0.4.0-beta.51';
  const prevVersion = '0.4.0-beta.50';
  const names = [`Yuri-${version}-mac-arm64.tar.gz`, `Yuri-${version}-win-x64.zip`];
  const assets = names.map(name => ({ name, browser_download_url: `https://example.com/download/${name}`, state: 'uploaded', size: 1234, digest: `sha256:${'a'.repeat(64)}` }));
  const release = { tag_name: `v${version}`, draft: false, assets };
  const macDelta = {
    from: prevVersion,
    base: '1'.repeat(64),
    url: `https://example.com/download/Yuri-${version}-macos-aarch64.from-${prevVersion}.patch`,
    sha256: '2'.repeat(64),
    size: 512,
    result: '3'.repeat(64),
  };
  const platforms = desktopUpdatePlatforms(version, { release, deltas: { 'macos-aarch64': [macDelta] } });
  expect(platforms).toEqual({
    'macos-aarch64': { url: assets[0].browser_download_url, sha256: 'a'.repeat(64), size: 1234, deltas: [macDelta] },
    'windows-x86_64': { url: assets[1].browser_download_url, sha256: 'a'.repeat(64), size: 1234 },
  });
  expect(desktopUpdatePlatforms(version, { previous: { version, platforms } })).toEqual(platforms);
  expect(desktopUpdatePlatforms(version, { previous: { version, platforms: { 'windows-x86_64': { url: 'https://example.com/release' } } } })).toEqual({});
  expect(() => desktopUpdatePlatforms(version, { release, deltas: { 'macos-aarch64': [{ ...macDelta, url: 'https://example.com/download/evil.patch' }] } })).toThrow('Invalid desktop update delta');
  expect(() => desktopUpdatePlatforms(version, { release: { ...release, assets: assets.slice(0, 1) } })).toThrow('archive or digest missing');
  expect(() => desktopUpdatePlatforms(version, { release: { ...release, draft: true } })).toThrow('published');
});

test('mobile full releases expose verified android-aarch64 APK entries and OTA-only releases preserve them', async () => {
  const version = '0.4.7-beta.12';
  const arm64 = {
    name: `YuriNative-${version}-android-arm64.apk`,
    browser_download_url: `https://github.com/yee94/yuri/releases/download/v${version}/YuriNative-${version}-android-arm64.apk`,
    state: 'uploaded',
    size: 28_000_000,
    digest: `sha256:${'b'.repeat(64)}`,
  };
  const release = { tag_name: `v${version}`, draft: false, assets: [arm64] };
  const platforms = mobileAndroidApkPlatforms(version, { release });
  expect(platforms).toEqual({
    'android-aarch64': { url: arm64.browser_download_url, sha256: 'b'.repeat(64), size: 28_000_000 },
  });
  expect(mobileAndroidApkPlatforms(version, { previous: { version, platforms } })).toEqual(platforms);
  expect(mobileAndroidApkPlatforms(version, { previous: { version, platforms: { android: { url: 'https://github.com/yee94/yuri/releases/tag/v0.4.7-beta.12' } } } })).toEqual({});

  const legacy = { ...arm64, name: `YuriNative-${version}-android.apk`, browser_download_url: `https://github.com/yee94/yuri/releases/download/v${version}/YuriNative-${version}-android.apk` };
  expect(mobileAndroidApkPlatforms(version, { release: { ...release, assets: [legacy] } })).toEqual({
    'android-aarch64': { url: legacy.browser_download_url, sha256: 'b'.repeat(64), size: 28_000_000 },
  });
  expect(() => mobileAndroidApkPlatforms(version, { release: { ...release, draft: true } })).toThrow('published');
  expect(() => mobileAndroidApkPlatforms(version, { release: { ...release, assets: [] } })).toThrow('APK missing');

  const manifest = await readFile(new URL('./android/AndroidManifest.xml', import.meta.url), 'utf8');
  expect(manifest).toContain('android.permission.REQUEST_INSTALL_PACKAGES');
  expect(manifest).toContain('android:name="com.longbridge.nsh.UpdateApkProvider"');
  expect(manifest).toContain('android:authorities="com.yee94.yuri.nsh.nsh-updater"');
  expect(manifest).toContain('android:exported="false"');
  expect(manifest).toContain('android:grantUriPermissions="true"');
});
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

test('desktop OTA config validates desktop feed paths, writes runtime package source, and signs manifests', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'nsh-desktop-ota-config-'));
  try {
    const desktopOptions = {
      YURI_NSH_RELEASE_VERSION: '0.4.0-beta.36',
      YURI_NSH_RELEASE_BUILD: '1150',
      YURI_NSH_DESKTOP_OTA_BASE: 'https://updates.example.com/nsh-ota/desktop/1',
      YURI_NSH_OTA_MANIFEST_KEY: publicKey,
      YURI_NSH_OTA_PACKAGE_ROOT: publicKey,
    };
    const config = await readDesktopOtaConfig(desktopOptions);
    expect((await readDesktopOtaConfig({})).updater).toBeNull();
    await expect(readDesktopOtaConfig({ ...desktopOptions, YURI_NSH_DESKTOP_OTA_BASE: 'https://updates.example.com/nsh-ota/1' })).rejects.toThrow('/nsh-ota/desktop/<epoch>');
    await writeDesktopOtaConfig(config, root, { displayName: 'Yuri' });
    const written = JSON.parse(await readFile(path.join(root, 'assets/nsh-updater.json'), 'utf8'));
    expect(written).toEqual({
      id: 'com.yee94.yuri.nsh',
      name: 'Yuri',
      version: '0.4.0-beta.36',
      build: 1150,
      url: 'https://updates.example.com/nsh-ota/desktop/1/stable/latest.json',
      channels: { beta: 'https://updates.example.com/nsh-ota/desktop/1/beta/latest.json' },
      publicKey,
      packages: { roots: [publicKey], source: 'runtime' },
    });

    const fp = await desktopOtaShellFingerprint();
    expect(fp).toMatch(/^[0-9a-f]{64}$/);

    const { publicKey: pubObj, privateKey: privObj } = generateKeyPairSync('ed25519');
    const seedB64 = privObj.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64');
    const pubB64 = pubObj.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
    const payload = Buffer.from(JSON.stringify({ id: 'com.yee94.yuri.nsh', version: '0.4.0-beta.36', platforms: {} }));
    const sigB64 = signUpdaterManifest(seedB64, payload, pubB64).trim();
    const framed = Buffer.concat([Buffer.from('nsh-updater-manifest\0'), payload]);
    expect(verify(null, framed, pubObj, Buffer.from(sigB64, 'base64'))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
