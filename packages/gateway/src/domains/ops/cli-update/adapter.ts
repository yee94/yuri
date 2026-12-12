import { fork } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { GatewayConfigData } from '../../../core/config.ts';
import { isInstallerManagedPortable, resolvePackageRoot } from './installation.ts';
import { discoverCliRelease, discoverPortableRelease } from './releases.ts';

type HostUpdateAdapter = NonNullable<GatewayConfigData['hostUpdateAdapter']>;

export interface CliHostUpdateAdapterOptions {
  /** Published `@yuriai/web` package directory; null for source checkouts. Defaults to the bundled package. */
  readonly packageRoot?: string | null;
  /** CLI data directory that owns `run/yuri-<port>.{pid,json}`. */
  readonly dataDir: string;
  readonly getPort: () => number;
  readonly shutdown: () => Promise<void> | void;
  /** Defaults to the installed package version. */
  readonly currentVersion?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

interface WorkerHandle {
  readonly child: ReturnType<typeof fork>;
  readonly ready: Promise<unknown>;
}

const SUPPORT_RECHECK_MS = 60_000;

function startWorker(workerFile: string, message: Record<string, unknown>, detached = false): WorkerHandle {
  const forkOptions = { detached, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] as ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] };
  const child = fork(workerFile, [], forkOptions);
  const ready = new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('Update helper timed out')); }, 30_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Update helper exited before handoff')); });
    child.once('message', (result: { error?: string }) => {
      clearTimeout(timer);
      if (result.error) reject(new Error(result.error));
      else resolve(result);
    });
  });
  child.send(message);
  return { child, ready };
}

function readInstalledVersion(packageRoot: string | null): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(packageRoot!, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Host update adapter for CLI/daemon Hosts (`yuri start`, SSH-managed `ssh-remote` runtimes).
 * Ownership and installer checks run in a separate helper so the serving process never
 * mutates its own installation; the helper installs after this Host has shut down.
 */
export function createCliHostUpdateAdapter(options: CliHostUpdateAdapterOptions): HostUpdateAdapter {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const packageRoot = options.packageRoot === undefined ? resolvePackageRoot() : options.packageRoot;
  const currentVersion = options.currentVersion ?? readInstalledVersion(packageRoot);
  const workerFile = packageRoot ? path.join(packageRoot, 'dist-gateway', 'cli-update-worker.mjs') : '';

  const portable = packageRoot ? existsSync(path.join(packageRoot, '..', 'portable.json')) : false;
  const serviceManaged = Boolean(env.INVOCATION_ID || env.PM2_HOME);
  const unsupportedReason = (() => {
    if (!packageRoot) return 'development_installation';
    if (portable) {
      if (platform !== 'linux' || !isInstallerManagedPortable(packageRoot)) return 'portable_installation_requires_release';
    } else {
      if (platform === 'win32') return 'windows_installation_unsupported';
      if (!packageRoot.replaceAll('\\', '/').includes('/node_modules/')) return 'development_installation';
    }
    return serviceManaged ? 'service_managed_installation' : null;
  })();

  const configuration = () => ({
    packageRoot,
    dataDir: options.dataDir,
    port: options.getPort(),
    pid: process.pid,
    installation: portable ? 'portable' : 'npm',
  });
  let checkedAt = 0;
  const adapter: { -readonly [K in keyof HostUpdateAdapter]: HostUpdateAdapter[K] } = {
    host: 'cli',
    supported: unsupportedReason === null,
    reason: unsupportedReason,
    inspect: (channel) => (portable
      ? discoverPortableRelease(channel, currentVersion, fetch, process.arch, env)
      : discoverCliRelease(channel, currentVersion)),
    async refreshSupport() {
      if (unsupportedReason || now() - checkedAt < SUPPORT_RECHECK_MS) return;
      try {
        await adapter.assertReady!();
        adapter.supported = true;
        adapter.reason = null;
      } catch {
        adapter.supported = false;
        adapter.reason = 'registered_writable_daemon_required';
      }
      checkedAt = now();
    },
    async assertReady() {
      if (unsupportedReason) throw new Error('This installation must be updated through its installer or service manager');
      const { child, ready } = startWorker(workerFile, { mode: 'probe', ...configuration() });
      try {
        await ready;
      } finally {
        if (child.connected) child.disconnect();
        child.unref();
      }
    },
    async execute(context) {
      const { release, stateFile, state, report } = context as {
        release: unknown;
        stateFile: string;
        state: unknown;
        report: (patch: Record<string, unknown>) => Promise<void>;
      };
      const { child, ready } = startWorker(workerFile, { mode: 'update', ...configuration(), release, stateFile, state }, true);
      let prepared = false;
      let handedOff = false;
      try {
        await ready;
        prepared = true;
        await report({ status: 'installing' });
        child.send({ mode: 'drain' });
        handedOff = true;
      } finally {
        if (prepared && !handedOff && child.connected) child.send({ mode: 'cancel' });
        if (child.connected) child.disconnect();
        child.unref();
      }
      await options.shutdown();
    },
  };
  return adapter;
}
