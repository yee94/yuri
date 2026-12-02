import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nshVersion } from './nsh-toolchain.mjs';

export async function readOtaConfig(env = process.env) {
  const app = JSON.parse(await readFile(new URL('../nsh.json', import.meta.url), 'utf8'));
  const version = env.YURI_NSH_RELEASE_VERSION || app.version;
  const build = Number(env.YURI_NSH_RELEASE_BUILD || app.build);
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.(?:0|[1-9]\d*))?$/.test(version)
    || !Number.isSafeInteger(build) || build < 1 || build > 2_100_000_000) {
    throw new Error('Invalid NSH release version or build');
  }
  const base = env.YURI_NSH_OTA_BASE;
  const publicKey = env.YURI_NSH_OTA_MANIFEST_KEY?.trim();
  const root = env.YURI_NSH_OTA_PACKAGE_ROOT?.trim();
  if (!base && !publicKey && !root) return { app, version, build, updater: null };
  const url = new URL(base);
  const validKey = key => !!key && /^[A-Za-z0-9+/]{43}=?$/.test(key) && Buffer.from(key, 'base64').length === 32;
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !/^\/nsh-ota\/[1-9]\d*\/?$/.test(url.pathname) || !validKey(publicKey) || !validKey(root)) {
    throw new Error('NSH OTA requires a trusted HTTPS base and both public keys');
  }
  const prefix = url.href.replace(/\/$/, '');
  const updater = { url: `${prefix}/stable/latest.json`, channels: { beta: `${prefix}/beta/latest.json` }, publicKey, packages: { roots: [root] } };
  return { app, version, build, updater };
}

export async function writeShellOtaConfig(config, dist, platform, resources, feedOnly = process.env.YURI_NSH_OTA_FEED_ONLY === '1') {
  if (!config.updater) return;
  const marker = await readFile(path.join(dist, `yuri-ota-sdk-${platform}`), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (marker.trim() !== nshVersion) {
    throw new Error(`Build the OTA-enabled NSH SDK for ${platform} first`);
  }
  const assets = path.join(resources, 'nsh/assets');
  await mkdir(assets, { recursive: true });
  const { packages, ...feed } = config.updater;
  await writeFile(path.join(assets, 'nsh-updater.json'), JSON.stringify({
    id: config.app.id, name: config.app.name, version: config.version, build: config.build, ...feed,
    ...(feedOnly ? {} : { packages }),
  }));
}
