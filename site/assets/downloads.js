export const releaseEndpoint = 'https://api.github.com/repos/yee94/yuri/releases/latest';

// Verified public release: also consumed at build time for the no-JavaScript HTML.
export const snapshot = /* release-snapshot:start */ Object.freeze({
  "version": "0.4.0",
  "prerelease": false,
  "targets": {
    "mac": "https://github.com/yee94/yuri/releases/download/v0.4.0/Yuri-0.4.0-mac-arm64.dmg",
    "windows": "https://github.com/yee94/yuri/releases/download/v0.4.0/Yuri-0.4.0-win-x64.exe",
    "linux": "https://github.com/yee94/yuri/releases/download/v0.4.0/yuri-0.4.0-linux-x64.tar.gz",
    "linuxArm": "https://github.com/yee94/yuri/releases/download/v0.4.0/yuri-0.4.0-linux-arm64.tar.gz",
    "android": "https://github.com/yee94/yuri/releases/download/v0.4.0/YuriNative-0.4.0-android-arm64.apk",
    "ios": "https://testflight.apple.com/join/rT1dvHjm",
    "androidArm32": "https://github.com/yee94/yuri/releases/download/v0.4.0/YuriNative-0.4.0-android-arm32.apk",
    "androidX64": "https://github.com/yee94/yuri/releases/download/v0.4.0/YuriNative-0.4.0-android-x86_64.apk"
  }
}) /* release-snapshot:end */;

/**
 * Select one complete stable release; absent assets are null, never borrowed
 * from another version. Betas and prereleases are never offered for download.
 */
export function resolveRelease(releases) {
  if (!Array.isArray(releases)) throw new TypeError('Expected a release array');
  const candidates = releases.filter((release) => release && !release.draft
    && typeof release.tag_name === 'string' && /^v\d+\.\d+\.\d+$/.test(release.tag_name)
    && release.prerelease === false && Array.isArray(release.assets));
  const published = (release) => Date.parse(release.published_at || release.created_at) || 0;
  candidates.sort((a, b) => published(b) - published(a)
    || b.tag_name.localeCompare(a.tag_name, 'en', { numeric: true }));
  const release = candidates[0];
  if (!release) return null;

  const version = release.tag_name.replace(/^v/, '');
  const names = {
    mac: [`Yuri-${version}-mac-arm64.dmg`],
    windows: [`Yuri-${version}-win-x64.exe`],
    linux: [`yuri-${version}-linux-x64.tar.gz`, `Yuri-${version}-linux-x86_64.AppImage`],
    linuxArm: [`yuri-${version}-linux-arm64.tar.gz`, `Yuri-${version}-linux-arm64.AppImage`],
    android: [`YuriNative-${version}-android-arm64.apk`, `YuriNative-${version}-android.apk`, 'app-release.apk'],
    androidArm32: [`YuriNative-${version}-android-arm32.apk`],
    androidX64: [`YuriNative-${version}-android-x86_64.apk`],
  };
  const targets = { mac: null, windows: null, linux: null, linuxArm: null, android: null, ios: snapshot.targets.ios };
  for (const [platform, candidates] of Object.entries(names)) {
    for (const name of candidates) {
      const asset = release.assets.find((item) => item?.name === name);
      if (typeof asset?.browser_download_url !== 'string') continue;
      try {
        const url = new URL(asset.browser_download_url);
        const expectedPath = `/yee94/yuri/releases/download/${release.tag_name}/${name}`;
        if (url.origin === 'https://github.com' && !url.username && !url.password
          && decodeURIComponent(url.pathname) === expectedPath && !url.search && !url.hash) {
          targets[platform] = asset.browser_download_url;
          break;
        }
      } catch {
        // Malformed asset metadata is unavailable, not a reason to synthesize a URL.
      }
    }
  }
  return { version, prerelease: false, targets };
}

/** Return a target key, or null when the OS/CPU cannot safely select an installer. */
export function detectPlatform(navigatorLike = {}, hints = {}) {
  const ua = String(navigatorLike.userAgent || '');
  const platform = String(navigatorLike.platform || '');
  const data = navigatorLike.userAgentData || {};
  const os = String(hints.platform || data.platform || platform);
  if (/iPhone|iPad|iPod/i.test(ua) || /iOS/i.test(os)
    || (platform === 'MacIntel' && Number(navigatorLike.maxTouchPoints) > 1)) return 'ios';
  const architecture = String(hints.architecture || data.architecture || '').toLowerCase();
  const bitness = String(hints.bitness || data.bitness || '');
  if (/Android/i.test(`${ua} ${os}`)) {
    const evidence = architecture || `${ua} ${platform}`;
    if (/\b(x86_64|x64|amd64)\b/i.test(evidence) || (architecture === 'x86' && bitness === '64')) return 'androidX64';
    if (/\barmv7\w*\b/i.test(evidence) || (architecture === 'arm' && bitness === '32')) return 'androidArm32';
    return 'android';
  }
  let cpu = null;
  if (architecture) {
    if ((architecture === 'arm' && bitness === '64') || /^(arm64|aarch64)$/.test(architecture)) cpu = 'arm64';
    if ((architecture === 'x86' && bitness === '64') || /^(x86_64|x64|amd64)$/.test(architecture)) cpu = 'x64';
  } else {
    const evidence = `${ua} ${platform}`;
    if (/\b(aarch64|arm64)\b/i.test(evidence)) cpu = 'arm64';
    else if (/\b(arm|armv\d\w*)\b/i.test(evidence)) cpu = null;
    else if (/\b(x86_64|amd64|x64|Win64|WOW64)\b/i.test(evidence)) cpu = 'x64';
  }
  if (bitness === '32') cpu = null;

  if (/Mac/i.test(`${os} ${ua}`)) return cpu === 'arm64' ? 'mac' : null;
  if (/Win/i.test(`${os} ${ua}`)) return cpu === 'x64' ? 'windows' : null;
  if (/Linux/i.test(`${os} ${ua}`)) return cpu === 'x64' ? 'linux' : cpu === 'arm64' ? 'linuxArm' : null;
  return null;
}

const platformLabels = {
  mac: 'macOS · Apple Silicon',
  windows: 'Windows · x64',
  linux: 'Linux · x64',
  linuxArm: 'Linux · ARM64',
  android: 'Android APK',
  androidArm32: 'Android · ARM32',
  androidX64: 'Android · x86_64',
  ios: 'iOS · TestFlight',
};
const platformIcons = { mac: 'apple', windows: 'windows', linux: 'linux', linuxArm: 'linux', android: 'android', ios: 'apple' };

/** Enhance the build-time snapshot. Request failure leaves its links and version intact. */
export async function initializeDownloads(doc, nav, fetchRelease) {
  const section = doc.querySelector('#downloads');
  if (!section) return;
  let current = snapshot;
  let platform = detectPlatform(nav);
  const primaryButtons = [...doc.querySelectorAll('a[data-download-primary]')];
  const originalIcons = primaryButtons.map((button) => button.querySelector('[data-download-icon]')?.getAttribute('href'));
  const updatePrimary = () => {
    const android = platform?.startsWith('android');
    const genericApk = current.targets.android;
    const universal = genericApk && /(?:-android|\/app-release)\.apk$/.test(genericApk);
    const href = platform && (current.targets[platform] || (android && universal && genericApk));
    const androidLink = section.querySelector('a[data-platform="android"]');
    if (androidLink && android) {
      androidLink.hidden = !href;
      if (href) androidLink.setAttribute('href', href);
      else androidLink.removeAttribute('href');
    }
    for (const [index, button] of primaryButtons.entries()) {
      button.setAttribute('href', href || '#downloads');
      const label = button.querySelector('[data-download-label]');
      if (label) label.textContent = href
        ? `${section.dataset.downloadLabel} ${platformLabels[platform]}`
        : section.dataset.chooseLabel;
      const icon = button.querySelector('[data-download-icon]');
      const iconHref = href ? `#icon-${android ? 'android' : platformIcons[platform]}` : originalIcons[index];
      if (icon && iconHref) icon.setAttribute('href', iconHref);
    }
  };
  updatePrimary();

  const enrichPlatform = async () => {
    try {
      const hints = await nav.userAgentData?.getHighEntropyValues?.(['architecture', 'bitness', 'platform']);
      if (hints) {
        platform = detectPlatform(nav, hints);
        updatePrimary();
      }
    } catch {
      // High-entropy hints are optional; unsupported/denied hints retain manual choice.
    }
  };
  const refreshRelease = async () => {
    let next;
    try {
      const response = await fetchRelease(releaseEndpoint, { headers: { Accept: 'application/vnd.github+json' } });
      if (!response.ok) return;
      next = resolveRelease([await response.json()]);
    } catch {
      return;
    }
    if (!next) return;
    current = next;
    for (const anchor of section.querySelectorAll('a[data-platform]')) {
      const href = current.targets[anchor.dataset.platform];
      anchor.hidden = !href;
      if (href) anchor.setAttribute('href', href);
      else anchor.removeAttribute('href');
    }
    const hasInstallers = ['mac', 'windows', 'linux', 'linuxArm', 'android'].some((key) => current.targets[key]);
    for (const message of section.querySelectorAll('[data-no-downloads]')) message.hidden = hasInstallers;
    for (const version of doc.querySelectorAll('[data-release-version]')) {
      version.textContent = `${current.version}${current.prerelease ? ' Beta' : ''}`;
    }
    updatePrimary();
  };
  await Promise.all([enrichPlatform(), refreshRelease()]);
}

if (typeof document !== 'undefined' && typeof navigator !== 'undefined') {
  void initializeDownloads(document, navigator, (...args) => fetch(...args));
}
