import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

const [base, directory, verifyDesktopArchives] = process.argv.slice(2);
const manifest = await readFile(path.join(directory, 'latest.json'));
const signature = await readFile(path.join(directory, 'latest.json.sig'));
const { package: pkg, platforms } = JSON.parse(manifest);
const request = (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(30_000) });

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
  const [bundle, range] = await Promise.all([request(pkg.url), request(pkg.url, { headers: { Range: 'bytes=0-31' } })]);
  if (!bundle.ok || range.status !== 206 || range.headers.get('content-range') !== `bytes 0-31/${pkg.size}`) throw new Error('NSH package or Range unavailable');
  const bytes = Buffer.from(await bundle.arrayBuffer());
  if (bytes.length !== pkg.size || createHash('sha256').update(bytes).digest('hex') !== pkg.sha256 || !bytes.subarray(0, 32).equals(Buffer.from(await range.arrayBuffer()))) {
    throw new Error('EdgeOne served an incorrect NSH package');
  }
}

for (let attempt = 1; ; attempt += 1) {
  try {
    await verify();
    break;
  } catch (error) {
    if (attempt >= 25) throw error;
    await setTimeout(15_000);
  }
}
