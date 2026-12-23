const archiveNames = version => ({
  'macos-aarch64': `Yuri-${version}-mac-arm64.tar.gz`,
  'windows-x86_64': `Yuri-${version}-win-x64.zip`,
});

function archiveEntry(asset, filename) {
  const url = new URL(asset.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname.split('/').at(-1) !== filename
    || !/^[a-f0-9]{64}$/.test(asset.sha256)
    || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error(`Invalid desktop update archive: ${filename}`);
  }
  return { url: url.href, sha256: asset.sha256, size: asset.size };
}

function archiveDeltaEntry(delta, version, platform) {
  if (!delta || typeof delta.from !== 'string' || !delta.from.trim() || delta.from === version) {
    throw new Error(`Invalid desktop update delta version for ${platform}`);
  }
  const url = new URL(delta.url);
  const expectedName = `Yuri-${version}-${platform}.from-${delta.from}.patch`;
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname.split('/').at(-1) !== expectedName
    || !/^[a-f0-9]{64}$/.test(delta.base)
    || !/^[a-f0-9]{64}$/.test(delta.sha256)
    || !/^[a-f0-9]{64}$/.test(delta.result)
    || !Number.isSafeInteger(delta.size) || delta.size <= 0) {
    throw new Error(`Invalid desktop update delta: ${expectedName}`);
  }
  return {
    from: delta.from,
    base: delta.base,
    url: url.href,
    sha256: delta.sha256,
    size: delta.size,
    result: delta.result,
  };
}

function validateDeltas(list, version, platform) {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list.map(delta => archiveDeltaEntry(delta, version, platform));
}

export function desktopUpdatePlatforms(version, { release, previous, deltas } = {}) {
  if (release && (release.tag_name !== `v${version}` || release.draft !== false || !Array.isArray(release.assets))) {
    throw new Error(`Desktop update requires a published v${version} release`);
  }
  if (previous && previous.version !== version) throw new Error('Desktop update archive version changed');

  const platforms = {};
  for (const [platform, filename] of Object.entries(archiveNames(version))) {
    if (release) {
      const matches = release.assets.filter(asset => asset.name === filename && asset.state === 'uploaded');
      const asset = matches[0];
      if (matches.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
        throw new Error(`Published desktop update archive or digest missing: ${filename}`);
      }
      const validatedDeltas = validateDeltas(deltas?.[platform], version, platform);
      platforms[platform] = {
        ...archiveEntry({ url: asset.browser_download_url, size: asset.size, sha256: asset.digest.slice(7) }, filename),
        ...(validatedDeltas ? { deltas: validatedDeltas } : {}),
      };
    } else {
      const asset = previous?.platforms?.[platform];
      if (asset?.sha256) {
        const validatedDeltas = validateDeltas(deltas?.[platform] ?? asset.deltas, version, platform);
        platforms[platform] = {
          ...archiveEntry(asset, filename),
          ...(validatedDeltas ? { deltas: validatedDeltas } : {}),
        };
      }
    }
  }
  return platforms;
}
