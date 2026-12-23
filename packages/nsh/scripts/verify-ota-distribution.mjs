import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

const [base, directory, verifyDesktopArchives] = process.argv.slice(2);
const manifest = await readFile(path.join(directory, 'latest.json'));
const signature = await readFile(path.join(directory, 'latest.json.sig'));
const { package: pkg, platforms } = JSON.parse(manifest);
const request = (url, options, timeoutMs = 30_000) => fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });

async function verifyAsset(url, expectedSize, expectedSha256, label) {
  const probeEnd = Math.min(31, expectedSize - 1);
  const probeLength = probeEnd + 1;
  // The deadline includes reading the entire package, which can be up to 24 MiB.
  // Read the range immediately so its short deadline never waits on the full download.
  const [bytes, prefix] = await Promise.all([
    request(url, {}, 120_000).then(async bundle => {
      if (!bundle.ok) throw new Error(`${label} unavailable (${bundle.status})`);
      return Buffer.from(await bundle.arrayBuffer());
    }),
    request(url, { headers: { Range: `bytes=0-${probeEnd}` } }).then(async range => {
      if (range.status !== 206 || range.headers.get('content-range') !== `bytes 0-${probeEnd}/${expectedSize}`) {
        await range.body?.cancel();
        throw new Error(`${label} Range unavailable (${range.status})`);
      }
      return Buffer.from(await range.arrayBuffer());
    }),
  ]);
  if (bytes.length !== expectedSize || createHash('sha256').update(bytes).digest('hex') !== expectedSha256 || !bytes.subarray(0, probeLength).equals(prefix)) {
    throw new Error(`EdgeOne served an incorrect ${label}`);
  }
}

async function verify() {
  const [remote, signed] = await Promise.all([request(`${base}/latest.json`), request(`${base}/latest.json.sig`)]);
  if (!remote.ok || !signed.ok || !Buffer.from(await remote.arrayBuffer()).equals(manifest) || !Buffer.from(await signed.arrayBuffer()).equals(signature)) {
    throw new Error('EdgeOne has not published the signed NSH manifest');
  }
  if (verifyDesktopArchives === '--desktop-archives') {
    await Promise.all(Object.values(platforms ?? {}).map(async asset => {
      const range = await request(asset.url, { headers: { Range: 'bytes=0-31' } });
      if (!asset.sha256 || range.status !== 206 || range.headers.get('content-range') !== `bytes 0-31/${asset.size}`) {
        await range.body?.cancel();
        throw new Error(`Desktop update archive is not available for direct download: ${asset.url}`);
      }
      if ((await range.arrayBuffer()).byteLength !== 32) throw new Error(`Incomplete desktop update archive range: ${asset.url}`);
    }));
  }
  if (!pkg) return;
  await verifyAsset(pkg.url, pkg.size, pkg.sha256, 'NSH package');
  if (Array.isArray(pkg.deltas) && pkg.deltas.length > 0) {
    await Promise.all(pkg.deltas.map(delta => verifyAsset(delta.url, delta.size, delta.sha256, `NSH delta ${path.posix.basename(new URL(delta.url).pathname)}`)));
  }
}

for (let attempt = 1; ; attempt += 1) {
  try {
    await verify();
    break;
  } catch (error) {
    console.warn(`NSH distribution check ${attempt}/25 (${new URL(base).pathname}, ${pkg ? 'bundle' : 'installer'}): ${error.name}: ${error.message}`);
    if (attempt >= 25) throw error;
    await setTimeout(15_000);
  }
}
