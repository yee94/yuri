const apkNames = version => [
  `YuriNative-${version}-android-arm64.apk`,
  `YuriNative-${version}-android.apk`,
];

function apkEntry(asset, allowedFilenames) {
  const url = new URL(asset.url);
  const basename = url.pathname.split('/').at(-1);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || !allowedFilenames.includes(basename)
    || !/^[a-f0-9]{64}$/.test(asset.sha256)
    || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error(`Invalid Android update APK: ${basename || asset.url}`);
  }
  return { url: url.href, sha256: asset.sha256, size: asset.size };
}

/**
 * Resolves the verified direct-install Android ARM64 APK entry (`android-aarch64`) for NSH 0.11+
 * `nsh/updater`. Full/native releases extract the uploaded APK digest from GitHub Release metadata;
 * OTA-only releases preserve the previously verified entry for the same installer version.
 */
export function mobileAndroidApkPlatforms(version, { release, previous } = {}) {
  if (release && (release.tag_name !== `v${version}` || release.draft !== false || !Array.isArray(release.assets))) {
    throw new Error(`Android APK update requires a published v${version} release`);
  }
  if (previous && previous.version !== version) {
    throw new Error('Android APK update version changed');
  }

  const allowed = apkNames(version);
  if (release) {
    for (const filename of allowed) {
      const matches = release.assets.filter(asset => asset.name === filename && asset.state === 'uploaded');
      if (matches.length === 0) continue;
      const asset = matches[0];
      if (matches.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
        throw new Error(`Published Android update APK or digest missing: ${filename}`);
      }
      return {
        'android-aarch64': apkEntry(
          { url: asset.browser_download_url, size: asset.size, sha256: asset.digest.slice(7) },
          allowed,
        ),
      };
    }
    throw new Error(`Published Android update APK missing: ${allowed[0]}`);
  }

  const existing = previous?.platforms?.['android-aarch64'];
  if (existing?.sha256) {
    return { 'android-aarch64': apkEntry(existing, allowed) };
  }
  return {};
}
