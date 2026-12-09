import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const MANIFEST_CONTEXT = Buffer.from('nsh-updater-manifest\0');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const desktopShellFiles = [
  'packages/nsh/desktop',
  'packages/gateway/src',
  'packages/gateway/package.json',
  'packages/gateway-native/Cargo.toml',
  'packages/gateway-native/Cargo.lock',
  'packages/gateway-native/src',
  'packages/nsh/nsh.json',
  'packages/nsh/scripts/build-desktop.mjs',
  'packages/nsh/scripts/build-gui-plugin-preview.mjs',
  'packages/nsh/scripts/desktop-ota-config.mjs',
  'packages/nsh/scripts/nsh-toolchain.mjs',
  'packages/nsh/assets/fonts/jetbrains-mono',
  'assets/brand/yuri',
];

const EXCLUDED_DIRS = new Set(['target', 'node_modules', '.git']);
const EXCLUDED_FILES = new Set([
  'packages/gateway/src/domains/llm/bridge-plugin.bundle.js',
]);

const validKey = key => !!key && /^[A-Za-z0-9+/]{43}=?$/.test(key) && Buffer.from(key, 'base64').length === 32;

async function collectFiles(relative) {
  const normalized = relative.replace(/\\/g, '/');
  if (EXCLUDED_FILES.has(normalized)) return [];
  const children = await readdir(path.join(root, relative), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOTDIR') return null;
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (children === null) return [normalized];
  const entries = [];
  for (const child of children) {
    if (child.isDirectory() && EXCLUDED_DIRS.has(child.name)) continue;
    if (!child.isDirectory() && (child.name.endsWith('.md') || child.name === '.DS_Store')) continue;
    entries.push(...await collectFiles(path.join(relative, child.name)));
  }
  return entries;
}

export async function desktopOtaShellFingerprint() {
  const hash = createHash('sha256');
  const all = (await Promise.all(desktopShellFiles.map(collectFiles))).flat().sort();
  for (const file of all) {
    const digest = createHash('sha256').update(await readFile(path.join(root, file))).digest();
    hash.update(file).update('\0').update(digest);
  }
  return hash.digest('hex');
}

export async function readDesktopOtaConfig(env = process.env) {
  const app = JSON.parse(await readFile(new URL('../nsh.json', import.meta.url), 'utf8'));
  const version = env.YURI_NSH_RELEASE_VERSION || app.version;
  const build = Number(env.YURI_NSH_RELEASE_BUILD || app.build);
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.(?:0|[1-9]\d*))?$/.test(version)
    || !Number.isSafeInteger(build) || build < 1 || build > 2_100_000_000) {
    throw new Error('Invalid NSH desktop release version or build');
  }
  const base = env.YURI_NSH_DESKTOP_OTA_BASE || env.YURI_NSH_OTA_BASE;
  const publicKey = env.YURI_NSH_OTA_MANIFEST_KEY?.trim();
  const rootKey = env.YURI_NSH_OTA_PACKAGE_ROOT?.trim();
  if (!base && !publicKey && !rootKey) return { app, version, build, updater: null };
  if (!base) throw new Error('NSH desktop OTA requires a trusted HTTPS base and both public keys');
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || !/^\/nsh-ota\/desktop\/[1-9]\d*\/?$/.test(url.pathname)
    || !validKey(publicKey) || !validKey(rootKey)) {
    throw new Error('NSH desktop OTA requires a trusted HTTPS base (/nsh-ota/desktop/<epoch>) and both public keys');
  }
  const prefix = url.href.replace(/\/$/, '');
  const updater = {
    url: `${prefix}/stable/latest.json`,
    channels: { beta: `${prefix}/beta/latest.json` },
    publicKey,
    packages: { roots: [rootKey], source: 'runtime' },
  };
  return { app, version, build, updater };
}

export async function writeDesktopOtaConfig(config, nshDir, { displayName } = {}) {
  if (!config.updater) return;
  const assets = path.join(nshDir, 'assets');
  await mkdir(assets, { recursive: true });
  await writeFile(path.join(assets, 'nsh-updater.json'), JSON.stringify({
    id: config.app.id,
    name: displayName || config.app.name,
    version: config.version,
    build: config.build,
    ...config.updater,
  }));
}

/** Signs `manifestBytes` in the exact `nsh-updater` Ed25519 framing and verifies against `publicKeyBase64`. */
export function signUpdaterManifest(secretKeyBase64, manifestBytes, publicKeyBase64) {
  const seed = Buffer.from(secretKeyBase64.trim(), 'base64');
  if (seed.length !== 32) throw new Error('Invalid Ed25519 manifest secret key');
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const framed = Buffer.concat([MANIFEST_CONTEXT, Buffer.from(manifestBytes)]);
  const sig = sign(null, framed, privateKey);
  if (publicKeyBase64) {
    const pubRaw = Buffer.from(publicKeyBase64.trim(), 'base64');
    if (pubRaw.length !== 32) throw new Error('Invalid Ed25519 manifest public key');
    const publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubRaw]),
      format: 'der',
      type: 'spki',
    });
    if (!verify(null, framed, publicKey, sig)) {
      throw new Error('Manifest signing key does not match updater publicKey');
    }
  }
  return `${sig.toString('base64')}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await desktopOtaShellFingerprint());
}
