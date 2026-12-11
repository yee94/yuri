/**
 * Detached update helper forked by the CLI host update adapter and built as
 * `dist-gateway/cli-update-worker.mjs`. It runs outside the serving process so the
 * installation can be replaced after the Host has shut down.
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { detectNpmOwner, readPortableInstallation, type PackageManagerName } from './installation.ts';
import { fetchPortableChecksum, releaseParts } from './releases.ts';

interface WorkerConfig {
  readonly mode: 'probe' | 'update';
  readonly packageRoot: string;
  readonly dataDir: string;
  readonly port: number;
  readonly pid: number;
  readonly installation: 'portable' | 'npm';
  readonly release?: { version: string; integrity: string };
  readonly stateFile: string;
  readonly state: { operation: Record<string, unknown> & { id: string; serverId?: string } };
}

interface Instance {
  host?: string;
  apiOnly?: boolean;
  uiPassword?: string;
  launchMode?: string;
}

type Prepared =
  | { kind: 'npm'; instance: Instance; installationPath: string; packageManager: PackageManagerName }
  | { kind: 'portable'; instance: Instance; installationPath: string; root: string; launcher: string };

function run(command: string, args: string[], options: Record<string, unknown> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, ...options });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('Update command failed'))));
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};
const send = (message: unknown) =>
  new Promise<void>((resolve, reject) => process.send!(message, (error: Error | null) => (error ? reject(error) : resolve())));

async function writeState(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function registeredDaemon(config: WorkerConfig): Instance {
  const runDir = path.join(config.dataDir, 'run');
  const instance = JSON.parse(fs.readFileSync(path.join(runDir, `yuri-${config.port}.json`), 'utf8')) as Instance;
  const pid = Number(fs.readFileSync(path.join(runDir, `yuri-${config.port}.pid`), 'utf8'));
  if (pid !== config.pid || instance.launchMode !== 'daemon') throw new Error('Automatic CLI updates require a registered daemon');
  for (const file of fs.readdirSync(runDir)) {
    if (!/^yuri-\d+\.pid$/.test(file) || file === `yuri-${config.port}.pid`) continue;
    const otherPid = Number(fs.readFileSync(path.join(runDir, file), 'utf8'));
    if (Number.isInteger(otherPid) && otherPid > 0 && alive(otherPid)) throw new Error('Stop other CLI instances before updating this installation');
  }
  return instance;
}

function prepareNpm(config: WorkerConfig): Prepared {
  const owner = detectNpmOwner(config.packageRoot);
  if (!owner) throw new Error('Package manager does not own this installation');
  const instance = registeredDaemon(config);
  fs.accessSync(config.packageRoot, fs.constants.W_OK);
  return { kind: 'npm', instance, ...owner };
}

function preparePortable(config: WorkerConfig): Prepared {
  const portable = readPortableInstallation(config.packageRoot);
  if (!portable) throw new Error('Not a self-contained installation');
  const installationPath = path.resolve(portable.root, '../..');
  if (path.basename(path.dirname(portable.root)) !== 'versions'
    || fs.realpathSync(path.join(installationPath, 'current')) !== fs.realpathSync(portable.root)) {
    throw new Error('Self-contained installation is not the active installer-managed release');
  }
  const instance = registeredDaemon(config);
  fs.accessSync(installationPath, fs.constants.W_OK);
  return { kind: 'portable', instance, installationPath, root: portable.root, launcher: path.join(installationPath, 'current', 'yuri') };
}

function prepare(config: WorkerConfig): Prepared {
  if (!Number.isInteger(config.port) || !Number.isInteger(config.pid)
    || (config.mode === 'update' && !releaseParts(config.release?.version))) {
    throw new Error('Invalid update configuration');
  }
  return config.installation === 'portable' ? preparePortable(config) : prepareNpm(config);
}

async function assertReleaseIntegrity(release: { version: string; integrity: string }, prepared: Prepared) {
  if (prepared.kind === 'portable') {
    if (await fetchPortableChecksum(release.version) !== release.integrity) throw new Error('Package integrity changed');
    return;
  }
  const response = await fetch(`https://registry.npmjs.org/@yuriai/web/${release.version}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok || ((await response.json()) as { dist?: { integrity?: string } }).dist?.integrity !== release.integrity) {
    throw new Error('Package integrity changed');
  }
}

async function installRelease(release: { version: string }, prepared: Prepared) {
  const timeout = 10 * 60_000;
  if (prepared.kind === 'portable') {
    // The bundled installer verifies the checksum and preflight, then atomically
    // switches `current`; a failed install leaves the running release intact.
    await run('bash', [path.join(prepared.root, 'install.sh'), '--version', release.version, '--install-dir', prepared.installationPath, '--no-link'], { timeout });
    const installed = JSON.parse(fs.readFileSync(path.join(prepared.installationPath, 'current', 'portable.json'), 'utf8')) as { version?: string };
    if (installed.version !== release.version) throw new Error('Installed version mismatch');
    return;
  }
  const target = `@yuriai/web@${release.version}`;
  const args = prepared.packageManager === 'yarn' ? ['global', 'add', target]
    : prepared.packageManager === 'npm' ? ['install', '-g', target, '--force'] : ['add', '-g', target];
  await run(prepared.packageManager, args, { timeout });
  const installed = JSON.parse(fs.readFileSync(path.join(prepared.installationPath, 'package.json'), 'utf8')) as { version?: string };
  if (installed.version !== release.version) throw new Error('Installed version mismatch');
}

function acquireLock(installationPath: string): () => void {
  const key = createHash('sha256').update(path.resolve(installationPath)).digest('hex').slice(0, 24);
  const directory = path.join(os.homedir(), '.cache', 'yuri', 'update-locks');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${key}.lock`);
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Never race another worker by unlinking a presumed stale lock. A helper
    // killed outside normal cleanup requires explicit operator recovery.
    throw new Error('Installation update lock exists; check the updater before retrying');
  }
  return () => {
    if (fs.readFileSync(file, 'utf8') === String(process.pid)) fs.unlinkSync(file);
  };
}

let drain!: () => void;
let cancel!: () => void;
const drained = new Promise<void>((resolve, reject) => {
  drain = resolve;
  cancel = () => reject(new Error('Update handoff cancelled'));
});
let started = false;

process.on('message', (message: WorkerConfig | { mode: 'drain' | 'cancel' }) => {
  if (message?.mode === 'drain') { drain(); return; }
  if (message?.mode === 'cancel') { cancel(); return; }
  if (started) return;
  started = true;
  void (async () => {
    let releaseLock: (() => void) | undefined;
    let accepted = false;
    try {
      const config = message as WorkerConfig;
      const prepared = prepare(config);
      const { instance, installationPath } = prepared;
      if (config.mode === 'probe') { await send({ ready: true }); return; }
      const release = config.release!;
      releaseLock = acquireLock(installationPath);
      await assertReleaseIntegrity(release, prepared);
      const state = config.state;
      const report = async (patch: Record<string, unknown>) => {
        const persisted = JSON.parse(fs.readFileSync(config.stateFile, 'utf8')) as { operation?: { id?: string } };
        if (persisted.operation?.id !== state.operation.id) throw new Error('Update task was superseded');
        Object.assign(state.operation, patch, { updatedAt: Date.now() });
        await writeState(config.stateFile, state);
      };
      await send({ ready: true });
      accepted = true;
      await Promise.race([drained, delay(30_000).then(() => { throw new Error('Host did not hand off the update'); })]);
      const deadline = Date.now() + 30_000;
      while (alive(config.pid)) {
        if (Date.now() >= deadline) throw new Error('Host did not shut down');
        await delay(100);
      }
      await report({ status: 'installing' });
      let installFailed = false;
      try { await installRelease(release, prepared); } catch { installFailed = true; }
      await report({ status: installFailed ? 'failed' : 'restarting', error: installFailed ? 'cli_install_failed' : null });
      // Password stays in the inherited environment, never argv or task state.
      const serveArgs = ['serve', '--port', String(config.port), '--json'];
      if (instance.host) serveArgs.push('--host', instance.host);
      if (instance.apiOnly) serveArgs.push('--api-only');
      const [restartCommand, restartArgs] = prepared.kind === 'portable'
        ? [prepared.launcher, serveArgs]
        : [process.execPath, [path.join(installationPath, 'bin', 'cli.js'), ...serveArgs]];
      await run(restartCommand, restartArgs, {
        env: { ...process.env, ...(instance.uiPassword ? { YURI_UI_PASSWORD: instance.uiPassword } : {}) },
        timeout: 60_000,
      });
      if (!installFailed) {
        const host = instance.host && !['0.0.0.0', '::'].includes(instance.host) ? instance.host : '127.0.0.1';
        const response = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${config.port}/health`, { signal: AbortSignal.timeout(10_000) });
        const health = (await response.json()) as { yuriVersion?: string; serverId?: string };
        if (!response.ok || health.yuriVersion !== release.version || (health.serverId && health.serverId !== state.operation.serverId)) {
          throw new Error('Restart version verification failed');
        }
        await report({ status: 'succeeded', progress: 100 });
      }
    } catch {
      const config = message as WorkerConfig;
      if (!accepted) {
        if (process.connected) await send({ error: 'CLI update preflight failed: use a writable global installation with one registered daemon' });
      } else {
        try {
          const persisted = JSON.parse(fs.readFileSync(config.stateFile, 'utf8')) as { operation?: { id?: string } };
          if (persisted.operation?.id === config.state.operation.id) {
            Object.assign(config.state.operation, { status: 'failed', error: 'cli_update_failed', updatedAt: Date.now() });
            await writeState(config.stateFile, config.state);
          }
        } catch {
          // A failed durable write must not overwrite another task or prevent lock cleanup.
        }
      }
    } finally {
      releaseLock?.();
      process.exit(0);
    }
  })();
});
