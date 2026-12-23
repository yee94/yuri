import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const limit = 24 * 1024 * 1024;
const githubAssets = 'https://github.com/yee94/yuri/releases/download';

async function mirrorAsset({ url, destination, expectedSize, expectedSha256, label, request }) {
  const hash = createHash('sha256');
  let bytes = 0;
  const response = await request(url, { signal: AbortSignal.timeout(90_000) });
  if (!response.ok || !response.body) throw new Error(`Cannot download NSH release asset ${label}`);
  try {
    await pipeline(Readable.fromWeb(response.body), new Transform({ transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > expectedSize) return done(new Error('NSH release asset exceeds declared size'));
      hash.update(chunk);
      done(null, chunk);
    } }), createWriteStream(destination, { flags: 'wx' }));
    if (bytes !== expectedSize || hash.digest('hex') !== expectedSha256) throw new Error(`NSH release asset integrity mismatch for ${label}`);
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  }
}

async function mirrorTarget({ source, output, urlPrefix, packagePrefix, request }) {
  const epochs = await readdir(source, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const channelState = {
    stable: { present: new Set(), maxEpoch: 0, fallbackInstaller: null },
    beta: { present: new Set(), maxEpoch: 0, fallbackInstaller: null },
  };
  for (const epoch of epochs) {
    if (!epoch.isDirectory() || !/^[1-9]\d*$/.test(epoch.name)) continue;
    const epochNum = Number(epoch.name);
    for (const channel of ['stable', 'beta']) {
      const folder = path.join(source, epoch.name, channel);
      const manifest = await readFile(path.join(folder, 'latest.json'), 'utf8').then(JSON.parse).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!manifest) continue;
      if (manifest.id !== 'com.yee94.yuri.nsh') throw new Error('Unexpected NSH update identity');
      if (manifest.package) {
        const pkg = manifest.package;
        const name = `${packagePrefix}-${channel}-${pkg.build}.nshpkg`;
        if (!Number.isSafeInteger(pkg.build) || pkg.build < 1 || !/^[a-f0-9]{64}$/.test(pkg.sha256)
          || !Number.isSafeInteger(pkg.size) || pkg.size < 1 || pkg.size >= limit
          || !pkg.url.startsWith('https://') || new URL(pkg.url).pathname !== `${urlPrefix}/${epoch.name}/bundles/${name}`) throw new Error('Invalid NSH update artifact');
        const files = path.join(output, epoch.name, 'bundles');
        await mkdir(files, { recursive: true });
        await mirrorAsset({
          url: `${githubAssets}/nsh-ota-${pkg.build}/${name}`,
          destination: path.join(files, name),
          expectedSize: pkg.size,
          expectedSha256: pkg.sha256,
          label: name,
          request,
        });
        if (Array.isArray(pkg.deltas)) {
          const seenDeltas = new Set();
          for (const delta of pkg.deltas) {
            if (!delta || typeof delta.url !== 'string' || !delta.url.startsWith('https://')) {
              throw new Error('Invalid NSH delta update artifact');
            }
            const deltaUrl = new URL(delta.url);
            const deltaPrefix = `${urlPrefix}/${epoch.name}/bundles/`;
            if (!deltaUrl.pathname.startsWith(deltaPrefix)) throw new Error('Invalid NSH delta update artifact');
            const deltaName = deltaUrl.pathname.slice(deltaPrefix.length);
            if (!deltaName.startsWith(`${name}.from-`)
              || !/\.from-[1-9]\d*-[a-f0-9]{12}\.nshpatch$/.test(deltaName)
              || !/^[a-f0-9]{64}$/.test(delta.sha256)
              || !/^[a-f0-9]{64}$/.test(delta.base)
              || !/^[a-f0-9]{64}$/.test(delta.result)
              || !Number.isSafeInteger(delta.size) || delta.size < 1 || delta.size >= limit) {
              throw new Error('Invalid NSH delta update artifact');
            }
            if (seenDeltas.has(deltaName)) continue;
            seenDeltas.add(deltaName);
            await mirrorAsset({
              url: `${githubAssets}/nsh-ota-${pkg.build}/${deltaName}`,
              destination: path.join(files, deltaName),
              expectedSize: delta.size,
              expectedSha256: delta.sha256,
              label: deltaName,
              request,
            });
          }
        }
      }
      const destination = path.join(output, epoch.name, channel);
      await mkdir(destination, { recursive: true });
      await cp(path.join(folder, 'latest.json'), path.join(destination, 'latest.json'));
      await cp(path.join(folder, 'latest.json.sig'), path.join(destination, 'latest.json.sig'));
      const state = channelState[channel];
      state.present.add(epochNum);
      if (epochNum > state.maxEpoch) state.maxEpoch = epochNum;
      if (!manifest.package && (!state.fallbackInstaller || epochNum > state.fallbackInstaller.epoch)) {
        state.fallbackInstaller = { epoch: epochNum, folder };
      }
    }
  }
  // Safety net: fill any missing intermediate epoch 1..(maxEpoch-1) with the highest signed
  // installer-only manifest so orphaned native shells never hit HTTP 404 when checking updates.
  for (const channel of ['stable', 'beta']) {
    const state = channelState[channel];
    if (!state.fallbackInstaller || state.maxEpoch <= 1) continue;
    for (let gap = 1; gap < state.maxEpoch; gap++) {
      if (state.present.has(gap)) continue;
      const destination = path.join(output, String(gap), channel);
      await mkdir(destination, { recursive: true });
      await cp(path.join(state.fallbackInstaller.folder, 'latest.json'), path.join(destination, 'latest.json'));
      await cp(path.join(state.fallbackInstaller.folder, 'latest.json.sig'), path.join(destination, 'latest.json.sig'));
    }
  }
}

export async function mirrorNshOta({ source, output, request = fetch }) {
  await Promise.all([
    mirrorTarget({ source, output, urlPrefix: '/nsh-ota', packagePrefix: 'yuri-nsh', request }),
    mirrorTarget({
      source: path.join(source, 'desktop'),
      output: path.join(output, 'desktop'),
      urlPrefix: '/nsh-ota/desktop',
      packagePrefix: 'yuri-nsh-desktop',
      request,
    }),
  ]);
}
