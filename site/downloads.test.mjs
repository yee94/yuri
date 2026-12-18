import { describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { detectPlatform, initializeDownloads, resolveRelease, snapshot } from './assets/downloads.js';

const release = (version, prerelease, assets = [], published_at = '2026-10-01T00:00:00Z') => ({
  tag_name: `v${version}`, prerelease, assets, published_at,
});
const asset = (version, suffix) => {
  const name = suffix === 'app-release.apk' ? suffix : `Yuri-${version}-${suffix}`;
  return { name, browser_download_url: `https://github.com/yee94/yuri/releases/download/v${version}/${name}` };
};
const page = () => {
  const window = new Window();
  const doc = window.document;
  doc.body.innerHTML = `
    <a data-download-primary href="#downloads"><svg><use data-download-icon href="#icon-download"></use></svg><span data-download-label>Choose installer</span></a>
    <section id="downloads" data-download-label="Download" data-choose-label="Choose installer">
      <span data-release-version>0.1.1</span>
      ${Object.entries(snapshot.targets).map(([key, href]) => `<a data-platform="${key}" href="${href}">${key}</a>`).join('')}
      <p data-no-downloads hidden>No installers</p>
    </section>`;
  return doc;
};
const windows = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' };

describe('release selection', () => {
  it('selects the newest stable publication and never a beta, without mixing assets', () => {
    const result = resolveRelease([
      release('2.0.0-beta.1', true, [asset('2.0.0-beta.1', 'win-x64.exe')], '2026-10-25'),
      release('1.0.0', false, [asset('1.0.0', 'win-x64.exe')]),
      release('1.1.0', false, [asset('1.1.0', 'linux-arm64.AppImage')], '2026-10-20'),
    ]);
    expect(result.version).toBe('1.1.0');
    expect(result.prerelease).toBe(false);
    expect(result.targets.linuxArm).toBe(asset('1.1.0', 'linux-arm64.AppImage').browser_download_url);
    expect(result.targets.windows).toBeNull();
    expect(result.targets.ios).toBe(snapshot.targets.ios);
  });

  it('keeps the stable release when a newer beta is published', () => {
    expect(resolveRelease([
      release('2.0.0-beta.2', true, [], '2026-10-25'),
      release('2.0.0', false, [], '2026-10-26'),
      release('2.0.1-beta.1', true, [], '2026-10-28'),
    ])).toMatchObject({ version: '2.0.0', prerelease: false });
  });

  it('returns nothing when only betas or drafts exist', () => {
    expect(resolveRelease([
      { ...release('3.0.0', false), draft: true },
      release('2.0.0-beta.1', true),
      release('2.0.0-beta.2', true, [], '2026-10-20'),
    ])).toBeNull();
    expect(resolveRelease([])).toBeNull();
    expect(() => resolveRelease({ message: 'rate limited' })).toThrow();
  });

  it('accepts only real matching-release GitHub asset URLs', () => {
    const result = resolveRelease([release('1.0.0', false, [
      { ...asset('1.0.0', 'win-x64.exe'), browser_download_url: snapshot.targets.windows },
      { ...asset('1.0.0', 'mac-arm64.dmg'), browser_download_url: 'javascript:alert(1)' },
      asset('1.0.0', 'app-release.apk'),
    ])]);
    expect(result.targets.windows).toBeNull();
    expect(result.targets.mac).toBeNull();
    expect(result.targets.android).toBe(asset('1.0.0', 'app-release.apk').browser_download_url);
  });
  it('resolves NSH portable Linux CLI and YuriNative Android assets while preserving legacy fallback', () => {
    const nativeAsset = (version, name) => ({
      name,
      browser_download_url: `https://github.com/yee94/yuri/releases/download/v${version}/${name}`,
    });
    const result = resolveRelease([release('0.4.0', false, [
      nativeAsset('0.4.0', 'Yuri-0.4.0-mac-arm64.dmg'),
      nativeAsset('0.4.0', 'Yuri-0.4.0-win-x64.exe'),
      nativeAsset('0.4.0', 'yuri-0.4.0-linux-x64.tar.gz'),
      nativeAsset('0.4.0', 'yuri-0.4.0-linux-arm64.tar.gz'),
      nativeAsset('0.4.0', 'YuriNative-0.4.0-android.apk'),
    ])]);
    expect(result.targets.mac).toBe(nativeAsset('0.4.0', 'Yuri-0.4.0-mac-arm64.dmg').browser_download_url);
    expect(result.targets.windows).toBe(nativeAsset('0.4.0', 'Yuri-0.4.0-win-x64.exe').browser_download_url);
    expect(result.targets.linux).toBe(nativeAsset('0.4.0', 'yuri-0.4.0-linux-x64.tar.gz').browser_download_url);
    expect(result.targets.linuxArm).toBe(nativeAsset('0.4.0', 'yuri-0.4.0-linux-arm64.tar.gz').browser_download_url);
    expect(result.targets.android).toBe(nativeAsset('0.4.0', 'YuriNative-0.4.0-android.apk').browser_download_url);
  });
});

describe('safe platform detection', () => {
  it('does not offer an ARM64-only release to known ARM32 or x86_64 Android devices', async () => {
    const name = 'YuriNative-1.0.0-android-arm64.apk';
    const url = `https://github.com/yee94/yuri/releases/download/v1.0.0/${name}`;
    for (const platform of ['Linux armv7l', 'Linux x86_64', 'Linux aarch64']) {
      const doc = page();
      await initializeDownloads(doc, { userAgent: 'Android', platform }, async () => ({
        ok: true, json: async () => release('1.0.0', false, [{ name, browser_download_url: url }]),
      }));
      const supported = platform === 'Linux aarch64';
      expect(doc.querySelector('[data-download-primary]').getAttribute('href')).toBe(supported ? url : '#downloads');
      expect(doc.querySelector('[data-platform="android"]').getAttribute('href')).toBe(supported ? url : null);
    }
  });
  it('uses the matching Android APK for both download links independently of asset order', async () => {
    const assets = ['arm32', 'x86_64', 'arm64'].map(abi => {
      const name = `YuriNative-1.0.0-android-${abi}.apk`;
      return { name, browser_download_url: `https://github.com/yee94/yuri/releases/download/v1.0.0/${name}` };
    });
    for (const [platform, abi] of [['Linux armv7l', 'arm32'], ['Linux x86_64', 'x86_64'], ['Linux aarch64', 'arm64']]) {
      const doc = page();
      await initializeDownloads(doc, { userAgent: 'Android', platform }, async () => ({
        ok: true, json: async () => release('1.0.0', false, assets),
      }));
      for (const link of doc.querySelectorAll('[data-download-primary], [data-platform="android"]')) {
        expect(link.href).toMatch(new RegExp(`-android-${abi}\\.apk$`));
      }
    }
  });
  it('prioritizes mobile including desktop-mode iPadOS', () => {
    expect(detectPlatform({ userAgent: 'Macintosh; Intel Mac OS X', platform: 'MacIntel', maxTouchPoints: 5 })).toBe('ios');
    expect(detectPlatform({ userAgent: 'iPhone; CPU iPhone OS 18' })).toBe('ios');
    expect(detectPlatform({ userAgent: 'Linux; Android 15; arm64', platform: 'Linux aarch64' })).toBe('android');
  });

  it('requires architecture evidence and uses high-entropy hints over reduced UAs', () => {
    const mac = { userAgent: 'Macintosh; Intel Mac OS X', platform: 'MacIntel' };
    expect(detectPlatform(mac)).toBeNull();
    expect(detectPlatform(mac, { architecture: 'arm', bitness: '64' })).toBe('mac');
    expect(detectPlatform(mac, { architecture: 'x86', bitness: '64' })).toBeNull();
    expect(detectPlatform(windows)).toBe('windows');
    expect(detectPlatform(windows, { architecture: 'arm', bitness: '64' })).toBeNull();
    expect(detectPlatform(windows, { architecture: 'x86', bitness: '32' })).toBeNull();
    expect(detectPlatform(windows, { bitness: '32' })).toBeNull();
    expect(detectPlatform({ platform: 'Win32' })).toBeNull();
    expect(detectPlatform({ platform: 'Linux' })).toBeNull();
    expect(detectPlatform({ platform: 'Linux x86_64' })).toBe('linux');
    expect(detectPlatform({ platform: 'Linux aarch64' })).toBe('linuxArm');
    expect(detectPlatform({ platform: 'Linux armv7l' })).toBeNull();
    expect(detectPlatform({})).toBeNull();
  });
});

describe('download page enhancement', () => {
  it('preserves HTML links/version on network, HTTP and payload failures', async () => {
    const failures = [
      async () => { throw new Error('offline'); },
      async () => ({ ok: false }),
      async () => ({ ok: true, json: async () => ({ message: 'invalid' }) }),
    ];
    for (const fetchRelease of failures) {
      const doc = page();
      const before = doc.querySelector('#downloads').innerHTML;
      await initializeDownloads(doc, windows, fetchRelease);
      expect(doc.querySelector('#downloads').innerHTML).toBe(before);
      expect(doc.querySelector('[data-download-primary]').href).toBe(snapshot.targets.windows);
      expect(doc.querySelector('[data-download-label]').textContent).toBe('Download Windows · x64');
    }
  });

  it('updates links/version/icons, hides missing assets and keeps iOS when no installers remain', async () => {
    const doc = page();
    await initializeDownloads(doc, windows, async () => ({
      ok: true, json: async () => release('1.0.0', false, [asset('1.0.0', 'win-x64.exe')]),
    }));
    expect(doc.querySelector('[data-platform="mac"]').hidden).toBe(true);
    expect(doc.querySelector('[data-platform="mac"]').hasAttribute('href')).toBe(false);
    expect(doc.querySelector('[data-download-icon]').getAttribute('href')).toBe('#icon-windows');
    expect(doc.querySelector('[data-release-version]').textContent).toBe('1.0.0');
    expect(doc.querySelector('[data-no-downloads]').hidden).toBe(true);

    const betaOnly = page();
    const before = betaOnly.querySelector('#downloads').innerHTML;
    await initializeDownloads(betaOnly, windows, async () => ({ ok: true, json: async () => release('1.1.0-beta.1', true) }));
    expect(betaOnly.querySelector('#downloads').innerHTML).toBe(before);
    expect(betaOnly.querySelector('[data-download-primary]').href).toBe(snapshot.targets.windows);
  });

  it('coordinates delayed CPU hints with the currently selected release', async () => {
    const doc = page();
    let resolveHints;
    const hints = new Promise((resolve) => { resolveHints = resolve; });
    const nav = { platform: 'MacIntel', userAgentData: { getHighEntropyValues: () => hints } };
    const done = initializeDownloads(doc, nav, async () => ({
      ok: true, json: async () => release('1.0.0', false, [asset('1.0.0', 'mac-arm64.dmg')]),
    }));
    expect(doc.querySelector('[data-download-primary]').getAttribute('href')).toBe('#downloads');
    resolveHints({ architecture: 'arm', bitness: '64' });
    await done;
    expect(doc.querySelector('[data-download-primary]').href).toBe(asset('1.0.0', 'mac-arm64.dmg').browser_download_url);
    expect(doc.querySelector('[data-download-icon]').getAttribute('href')).toBe('#icon-apple');
  });
});
