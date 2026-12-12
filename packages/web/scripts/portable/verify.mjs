import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'portable.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'lib/package.json'), 'utf8'));
if (manifest.format !== 1 || manifest.version !== pkg.version
  || manifest.platform !== process.platform || manifest.arch !== process.arch
  || manifest.nodeVersion !== process.versions.node || manifest.nodeAbi !== process.versions.modules
  || (process.argv[2] && manifest.version !== process.argv[2])) {
  throw new Error('Portable package version, platform or Node ABI mismatch');
}
if (process.platform === 'linux') {
  const [major, minor] = String(process.report.getReport().header.glibcVersionRuntime || '').split('.').map(Number);
  if (!(major > 2 || (major === 2 && minor >= 36))) throw new Error('This portable package requires glibc 2.36+; musl/Alpine is not supported');
}
const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(':memory:');
if (db.prepare('SELECT 1 AS ok').get().ok !== 1) throw new Error('SQLite probe failed');
db.close();
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-portable-preflight-'));
try {
  const env = { ...process.env, HOME: isolated, YURI_DATA_DIR: path.join(isolated, 'yuri') };
  const cli = spawnSync(path.join(root, 'yuri'), ['--version'], { env, encoding: 'utf8', timeout: 15000 });
  if (cli.status !== 0 || !cli.stdout.includes(manifest.version)) throw new Error(`CLI probe failed: ${cli.stderr}`);
  const binary = path.join(root, 'bin/opencode');
  if (manifest.opencodeVersion === null) {
    if (fs.existsSync(binary)) throw new Error('Unexpected bundled OpenCode in slim archive');
  } else {
    const opencode = spawnSync(binary, ['--version'], { env, encoding: 'utf8', timeout: 15000 });
    if (opencode.status !== 0 || !opencode.stdout.includes(manifest.opencodeVersion)) throw new Error('OpenCode probe failed');
  }
} finally {
  fs.rmSync(isolated, { recursive: true, force: true });
}
for (const file of ['lib/dist-gateway/index.mjs', 'lib/dist-gateway/bridge-plugin.bundle.js']) {
  if (!fs.existsSync(path.join(root, file))) throw new Error(`Missing portable asset: ${file}`);
}
console.log(`Verified Yuri ${manifest.version}, Node ${manifest.nodeVersion}, ${manifest.platform}-${manifest.arch}`);
