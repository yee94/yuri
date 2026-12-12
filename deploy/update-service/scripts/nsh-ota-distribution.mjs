import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const limit = 24 * 1024 * 1024;
const githubAssets = 'https://github.com/yee94/yuri/releases/download';

async function mirrorTarget({ source, output, urlPrefix, packagePrefix, request }) {
  const epochs = await readdir(source, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const epoch of epochs) {
    if (!epoch.isDirectory() || !/^[1-9]\d*$/.test(epoch.name)) continue;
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
        const destination = path.join(files, name);
        const hash = createHash('sha256');
        let bytes = 0;
        const response = await request(`${githubAssets}/nsh-ota-${pkg.build}/${name}`, { signal: AbortSignal.timeout(90_000) });
        if (!response.ok || !response.body) throw new Error(`Cannot download NSH release asset ${name}`);
        try {
          await pipeline(Readable.fromWeb(response.body), new Transform({ transform(chunk, _encoding, done) {
            bytes += chunk.length;
            if (bytes > pkg.size) return done(new Error('NSH release asset exceeds declared size'));
            hash.update(chunk);
            done(null, chunk);
          } }), createWriteStream(destination, { flags: 'wx' }));
          if (bytes !== pkg.size || hash.digest('hex') !== pkg.sha256) throw new Error(`NSH release asset integrity mismatch for ${name}`);
        } catch (error) {
          await rm(destination, { force: true });
          throw error;
        }
      }
      const destination = path.join(output, epoch.name, channel);
      await mkdir(destination, { recursive: true });
      await cp(path.join(folder, 'latest.json'), path.join(destination, 'latest.json'));
      await cp(path.join(folder, 'latest.json.sig'), path.join(destination, 'latest.json.sig'));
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
