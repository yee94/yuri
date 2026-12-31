import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GatewayConfigData } from '../../core/config.ts';
import { isRecord } from '../../core/values.ts';
import { compareVersions } from './host-update.ts';

type Channel = 'beta' | 'stable';
const versionPattern = /^\d+\.\d+\.\d+(?:-beta\.\d+)?$/;

export function chooseHostRelease(rows: unknown, channel: Channel, current: string, arch: string) {
  if (!Array.isArray(rows)) throw new Error('invalid_release_index');
  let best = current;
  for (const row of rows) {
    if (!isRecord(row) || row.draft || typeof row.tag_name !== 'string' || !row.tag_name.startsWith('v') || !Array.isArray(row.assets)) continue;
    const version = row.tag_name.slice(1);
    if (!versionPattern.test(version) || (channel === 'stable' && (row.prerelease || version.includes('-')))) continue;
    const archive = `yuri-${version}-linux-${arch}.tar.gz`;
    const names = new Set(row.assets.map(asset => asset?.name));
    if (names.has(archive) && names.has(`${archive}.sha256`) && compareVersions(version,best) > 0) best = version;
  }
  return best === current ? null : best;
}

async function readIndex(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(9000), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error('release_index_unavailable');
  return response.json();
}

function run(command: string, args: string[], detached = false) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached, stdio: 'ignore', windowsHide: true,
      ...(detached && { env: { ...process.env, YURI_UPDATING_PID: String(process.pid) } }),
    });
    child.once('error',reject);
    child.once('spawn', () => { if (detached) child.unref(); });
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('host_update_failed')));
  });
}

// A daemon owns one port. Do not restart a foreground process or a different install on PATH.
export function cliUpdateAdapter(entry: string, port: number): GatewayConfigData['hostUpdateAdapter'] {
  const data = process.env.YURI_DATA_DIR;
  if (!data || !port || process.env.YURI_PORT !== String(port) || process.platform === 'win32') return;
  const pkg = path.resolve(path.dirname(fileURLToPath(entry)), '..');
  const root = path.dirname(pkg);
  const portable = path.basename(pkg) === 'lib' && path.basename(path.dirname(root)) === 'versions';
  const installDir = path.resolve(root,'../..');
  const global = path.resolve(pkg,'../../..');
  const bun = path.basename(global) === 'global' && path.basename(path.dirname(global)) === 'install';
  const launcher = portable ? path.join(installDir,'current/yuri') : path.resolve(global,bun ? '../../bin/yuri' : '../bin/yuri');
  const ownsPort = () => {
    const runFile = path.join(data,'run',`yuri-${port}`);
    if (Number(readFileSync(`${runFile}.pid`,'utf8')) !== process.pid || JSON.parse(readFileSync(`${runFile}.json`,'utf8')).launchMode !== 'daemon') throw new Error('daemon_changed');
  };
  let current: string;
  try {
    const manifest = JSON.parse(readFileSync(path.join(pkg,'package.json'),'utf8'));
    if (manifest.name !== '@yuriai/web' || !versionPattern.test(manifest.version)) return;
    current = manifest.version;
    if (realpathSync(launcher) !== realpathSync(portable ? path.join(root,'yuri') : path.join(pkg,'bin/cli.js'))) return;
  } catch { return; }
  return {
    host: 'cli', supported: true, currentVersion: () => current, assertReady: ownsPort,
    async inspect(channel) {
      let version: unknown;
      if (portable) {
        version = chooseHostRelease(await readIndex('https://api.github.com/repos/yee94/yuri/releases?per_page=100'),channel,current,process.arch);
      } else {
        const tags = await readIndex('https://registry.npmjs.org/-/package/@yuriai%2fweb/dist-tags');
        if (!isRecord(tags)) throw new Error('invalid_registry');
        version = channel === 'beta' ? tags.beta ?? tags.latest : tags.latest;
        if (typeof version !== 'string' || !versionPattern.test(version)) throw new Error('invalid_release');
      }
      return typeof version === 'string' && compareVersions(version,current) > 0 ? {version,kind:portable ? 'portable' : bun ? 'bun' : 'npm'} : null;
    },
    async execute(context) {
      const {release:{version},report} = context as {release:{version:string};report(patch:{status:string}):Promise<void>};
      ownsPort();
      await report({status:'installing'});
      if (portable) await run('bash',[path.join(root,'install.sh'),'--version',version,'--install-dir',installDir,'--no-link']);
      else if (bun) await run(process.execPath,['add','-g',`@yuriai/web@${version}`]);
      else await run('npm',['install','--prefix',path.dirname(global),'-g',`@yuriai/web@${version}`]);
      ownsPort();
      const installed = portable ? path.join(installDir,'current/lib') : pkg;
      if (JSON.parse(readFileSync(path.join(installed,'package.json'),'utf8')).version !== version) throw new Error('unexpected_version');
      await report({status:'restarting'});
      await run(launcher,['restart','--port',String(port),'--quiet'],true);
      throw new Error('daemon_still_running');
    },
  };
}
