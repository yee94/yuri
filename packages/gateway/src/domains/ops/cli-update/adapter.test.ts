import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  fork: vi.fn(),
  cli: vi.fn(),
  portable: vi.fn(),
  reject: false,
  children: [] as Array<EventEmitter & { send: ReturnType<typeof vi.fn>; connected: boolean; disconnect: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> }>,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  fork: (...args: unknown[]) => fixture.fork(...args),
}));
vi.mock('./releases.ts', () => ({
  discoverCliRelease: (...args: unknown[]) => fixture.cli(...args),
  discoverPortableRelease: (...args: unknown[]) => fixture.portable(...args),
}));

import { createCliHostUpdateAdapter } from './adapter.ts';

let root: string;
const npmRoot = () => path.join(root, 'lib', 'node_modules', '@yuriai', 'web');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-cli-update-'));
  fs.mkdirSync(npmRoot(), { recursive: true });
  fs.writeFileSync(path.join(npmRoot(), 'package.json'), JSON.stringify({ name: '@yuriai/web', version: '2.0.0' }));
  fixture.reject = false;
  fixture.children = [];
  fixture.fork.mockReset();
  fixture.cli.mockReset();
  fixture.portable.mockReset();
  fixture.fork.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      connected: true, unref: vi.fn(), kill: vi.fn(), disconnect: vi.fn(), send: vi.fn(),
    });
    child.send.mockImplementation((message: { mode: string }) => {
      if (message.mode !== 'drain') {
        queueMicrotask(() => child.emit('message', fixture.reject ? { error: 'preflight rejected' } : { ready: true }));
      }
    });
    fixture.children.push(child);
    return child;
  });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const adapter = (overrides: Partial<Parameters<typeof createCliHostUpdateAdapter>[0]> = {}) =>
  createCliHostUpdateAdapter({
    packageRoot: npmRoot(), dataDir: '/data', getPort: () => 3000, currentVersion: '2.0.0',
    shutdown: vi.fn(), env: {}, platform: 'linux', ...overrides,
  });

function portableRoot(layout: 'manual' | 'installer') {
  const release = layout === 'installer' ? path.join(root, 'install', 'versions', '2.0.0-linux-x64') : path.join(root, 'extracted');
  fs.mkdirSync(path.join(release, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(release, 'portable.json'), '{}');
  return path.join(release, 'lib');
}

describe('createCliHostUpdateAdapter support reasons', () => {
  it('reports development installations with a specific reason and never forks', async () => {
    const host = adapter({ packageRoot: null });
    expect(host).toMatchObject({ host: 'cli', supported: false, reason: 'development_installation' });
    await expect(host.assertReady!()).rejects.toThrow('installer');
    expect(fixture.fork).not.toHaveBeenCalled();
  });

  it('reports source-like package paths outside node_modules as development installations', () => {
    expect(adapter({ packageRoot: path.join(root, 'source', 'web') })).toMatchObject({ supported: false, reason: 'development_installation' });
  });

  it('reports Windows npm installations as unsupported with their own reason', () => {
    expect(adapter({ platform: 'win32' })).toMatchObject({ supported: false, reason: 'windows_installation_unsupported' });
  });

  it('distinguishes service-managed installations', () => {
    expect(adapter({ env: { INVOCATION_ID: 'unit' } })).toMatchObject({ supported: false, reason: 'service_managed_installation' });
    expect(adapter({ env: { PM2_HOME: '/pm2' } })).toMatchObject({ supported: false, reason: 'service_managed_installation' });
  });

  it('keeps manually extracted self-contained installs unsupported without probes or shutdown', async () => {
    const shutdown = vi.fn();
    const host = adapter({ packageRoot: portableRoot('manual'), shutdown });
    expect(host).toMatchObject({ supported: false, reason: 'portable_installation_requires_release' });
    await host.refreshSupport!();
    await expect(host.assertReady!()).rejects.toThrow('installer');
    expect(fixture.fork).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('supports installer-managed self-contained releases on Linux only', () => {
    const packageRoot = portableRoot('installer');
    expect(adapter({ packageRoot })).toMatchObject({ supported: true, reason: null });
    expect(adapter({ packageRoot, platform: 'darwin' })).toMatchObject({ supported: false, reason: 'portable_installation_requires_release' });
  });
});

describe('createCliHostUpdateAdapter behavior', () => {
  it('discovers npm releases for the requested channel and portable releases through the archive', async () => {
    await adapter().inspect!('beta');
    expect(fixture.cli).toHaveBeenCalledWith('beta', '2.0.0');
    expect(fixture.portable).not.toHaveBeenCalled();
    await adapter({ packageRoot: portableRoot('installer') }).inspect!('stable');
    expect(fixture.portable).toHaveBeenCalledWith('stable', '2.0.0', fetch, process.arch, {});
  });

  it('defaults the current version to the installed package version', async () => {
    await createCliHostUpdateAdapter({ packageRoot: npmRoot(), dataDir: '/data', getPort: () => 1, shutdown: vi.fn(), env: {}, platform: 'linux' }).inspect!('stable');
    expect(fixture.cli).toHaveBeenCalledWith('stable', '2.0.0');
  });

  it('checks install ownership in a helper process outside the serving process', async () => {
    await adapter().assertReady!();
    const [file, , options] = fixture.fork.mock.calls[0]!;
    expect(file).toBe(path.join(npmRoot(), 'dist-gateway', 'cli-update-worker.mjs'));
    expect(options).toMatchObject({ windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    expect(fixture.children[0]!.send).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'probe', port: 3000, pid: process.pid, installation: 'npm', dataDir: '/data',
    }));
  });

  it('downgrades support to registered_writable_daemon_required when the probe fails and rechecks after a minute', async () => {
    let clock = 1_000_000;
    fixture.reject = true;
    const host = adapter({ now: () => clock });
    await host.refreshSupport!();
    expect(host).toMatchObject({ supported: false, reason: 'registered_writable_daemon_required' });
    fixture.reject = false;
    await host.refreshSupport!();
    expect(fixture.fork).toHaveBeenCalledOnce();
    clock += 61_000;
    await host.refreshSupport!();
    expect(host).toMatchObject({ supported: true, reason: null });
  });

  it('hands the exact accepted task to a detached helper before graceful shutdown', async () => {
    const shutdown = vi.fn(async () => {
      expect(fixture.children[0]!.send).toHaveBeenCalledWith({ mode: 'drain' });
    });
    const release = { version: '2.1.0-beta.3', kind: 'cli-package', integrity: 'sha512-test' };
    const report = vi.fn();
    await adapter({ shutdown }).execute!({ release, stateFile: '/data/task.json', state: { operation: { id: 'op' } }, report });
    expect(fixture.fork.mock.calls[0]![2]).toMatchObject({ detached: true });
    expect(fixture.children[0]!.send.mock.calls[0]![0]).toMatchObject({ mode: 'update', release, stateFile: '/data/task.json' });
    expect(report).toHaveBeenCalledWith({ status: 'installing' });
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it('leaves the current Host running when helper preflight fails', async () => {
    fixture.reject = true;
    const shutdown = vi.fn();
    await expect(adapter({ shutdown }).execute!({ release: { version: '2.0.1' }, state: {}, stateFile: '/data/task.json', report: vi.fn() })).rejects.toThrow('preflight');
    expect(shutdown).not.toHaveBeenCalled();
    expect(fixture.children[0]!.send).not.toHaveBeenCalledWith({ mode: 'drain' });
  });
});
