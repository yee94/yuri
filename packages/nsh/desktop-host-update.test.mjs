import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';

const resources = process.env.YURI_TEST_DESKTOP_RESOURCES;
test.runIf(resources)('packaged desktop installs external OpenCode on demand and reuses it after Gateway restart', async () => {
  const root = path.resolve(resources);
  const windows = process.platform === 'win32';
  const bun = path.join(root, windows ? 'bun/bun.exe' : 'bun/bin/bun');
  const server = path.join(root, 'server');
  await expect(access(path.join(server, 'opencode-cli'))).rejects.toMatchObject({ code: 'ENOENT' });
  const home = await mkdtemp(path.join(tmpdir(), 'yuri 安装-'));
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ...(windows ? { SystemRoot: process.env.SystemRoot, APPDATA: home, LOCALAPPDATA: home } : {}),
    PATH: windows ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin:/usr/sbin',
    XDG_CONFIG_HOME: path.join(home, 'config'), XDG_STATE_HOME: path.join(home, 'state'),
    XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache'),
    YURI_NSH_DESKTOP_APP_DATA: path.join(home, 'yuri'), YURI_DEV: '1',
    YURI_CHANNELS_ENABLED: '0', YURI_SCHEDULER_ENABLED: '0', YURI_WEIXIN_ENABLED: '0',
  };
  const registration = path.join(env.XDG_STATE_HOME, 'opencode/service.json');
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = String(listener.address().port);
  const localState = path.join(env.YURI_NSH_DESKTOP_APP_DATA, 'local-server.json');
  const { version } = JSON.parse(await readFile(path.join(server, 'node_modules/@opencode/client/package.json'), 'utf8'));
  const cli = path.join(env.YURI_NSH_DESKTOP_APP_DATA, 'opencode-cli', version, windows ? 'opencode.exe' : 'opencode');
  const run = args => execFileSync(cli, args, { env, cwd: home, encoding: 'utf8', timeout: 15000 });
  const install = () => {
    const result = spawnSync(bun, [path.join(server, 'local-server.mjs'), '--install-opencode', '--progress'], {
      env: { ...env, PATH: home }, cwd: server, encoding: 'utf8', timeout: 200000,
    });
    expect(result.status).toBe(0);
    const prefix = '__YURI_LOCAL_SERVER__ ';
    const events = result.stderr.split('\n').filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
    expect(events.some(event => event.stage === 'download' && event.received > 0)).toBe(true);
    expect(events.map(event => event.stage).join(' ')).toMatch(/download.*integrity.*extract.*write.*probe/);
    return JSON.parse(result.stdout);
  };
  const launch = async (firstRun = false) => {
    const child = spawn(bun, ['--smol', path.join(server, 'local-server.mjs')], {
      cwd: server, env, stdio: ['pipe', 'pipe', 'ignore'], timeout: 275000,
    });
    const exited = once(child, 'exit');
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        const prefix = '__YURI_LOCAL_SERVER__ ';
        if (!line.startsWith(prefix)) continue;
        const frame = JSON.parse(line.slice(prefix.length));
        if (frame.type !== 'ready') continue;
        expect(frame.terminalAvailable).toBe(true);
        expect(frame.port).not.toBe(Number(port));
        expect(new URL(frame.url).port).toBe(String(frame.port));
        expect(JSON.parse(await readFile(localState, 'utf8')).desktopLocalPort).toBe(frame.port);
        expect(frame.openCodeReady).toBe(!firstRun);
        expect(frame.openCodeMode).toBe('shared-service');
        if (firstRun) {
          await expect(access(cli)).rejects.toMatchObject({ code: 'ENOENT' });
          expect(install()).toBe(cli);
          // Keep the same port occupied for OpenCode as well as the desktop Gateway.
          run(['service', 'set', 'port', port]);
          const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${frame.clientToken}` };
          const settings = await fetch(`${frame.url}/api/config/settings`, {
            method: 'PUT', headers, body: JSON.stringify({ opencodeBinary: cli }),
          });
          expect(settings.ok).toBe(true);
          expect((await fetch(`${frame.url}/api/opencode/retry`, { method: 'POST', headers })).ok).toBe(true);
          expect((await (await fetch(`${frame.url}/health`, { headers })).json()).isOpenCodeReady).toBe(true);
          const terminal = await fetch(`${frame.url}/api/terminal/create`, {
            method: 'POST', headers, body: JSON.stringify({ cwd: home }),
          });
          expect(terminal.status).toBe(200);
          const { sessionId } = await terminal.json();
          expect((await fetch(`${frame.url}/api/terminal/${sessionId}`, { method: 'DELETE', headers })).ok).toBe(true);
        }
        const { pid, url, version } = JSON.parse(await readFile(registration, 'utf8'));
        expect(new URL(url).port).not.toBe(port);
        expect(new URL(url).port).not.toBe(String(frame.port));
        return { pid, version, url };
      }
      throw new Error('Packaged Gateway exited before ready');
    } finally {
      child.stdin.end();
      await exited;
    }
  };
  try {
    await mkdir(env.YURI_NSH_DESKTOP_APP_DATA, { recursive: true });
    await writeFile(localState, JSON.stringify({ desktopLocalPort: Number(port) }));
    const first = await launch(true);
    expect(run(['--version']).trim()).toContain(first.version);
    expect(await launch()).toEqual(first);
  } finally {
    if (listener.listening) listener.close();
    const record = await readFile(registration, 'utf8').then(JSON.parse).catch(() => null);
    if (record && new URL(record.url).hostname === '127.0.0.1') run(['service', 'stop']);
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 340000);

test.each(['installer', 'ota'])('the desktop Gateway applies and verifies an exact %s plan across a restart', async kind => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'yuri-desktop-update-'));
  const currentVersion = '0.4.0-beta.61';
  const targetVersion = '0.4.0-beta.64';
  const release = {
    version: targetVersion, kind, rollback: false, restartRequired: true,
    ...(kind === 'ota' ? { build: 2 } : { artifact: 'https://release.example.invalid/desktop.tar.gz' }),
  };
  const trialPath = path.join(dataDir, 'trying.nshpkg');
  const currentPath = path.join(dataDir, 'current.nshpkg');
  const methods = [];
  const processes = [];
  const reply = (child, args) => child.stdin.write(`${JSON.stringify(args)}\n`);
  const start = async (runningVersion) => {
    const updated = runningVersion === targetVersion;
    const shellVersion = kind === 'ota' ? currentVersion : runningVersion;
    const child = spawn('bun', [fileURLToPath(new URL('./desktop/local-server.mjs', import.meta.url))], {
      env: {
        ...process.env,
        YURI_GATEWAY_ENTRY: fileURLToPath(new URL('../gateway/src/web-entry.ts', import.meta.url)),
        YURI_NSH_DESKTOP_APP_DATA: dataDir,
        YURI_DATA_DIR: dataDir,
        YURI_RUNTIME: 'test',
        YURI_DEV: '1',
        YURI_OPENCODE_MODE: 'shared-service',
        YURI_OPENCODE_URL: 'http://127.0.0.1:1',
        YURI_NSH_DESKTOP_UPDATER: JSON.stringify({
          shellVersion, runningVersion, runningBuild: updated ? '2' : '1',
          ...(kind === 'ota' && updated ? { trialPath, currentPath } : {}),
        }),
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const exited = once(child, 'exit');
    processes.push({ child, exited });
    const ready = Promise.withResolvers();
    void exited.then(() => ready.reject(new Error('desktop Gateway exited before ready')));
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      const prefix = '__YURI_LOCAL_SERVER__ ';
      if (!line.startsWith(prefix)) return;
      const frame = JSON.parse(line.slice(prefix.length));
      if (frame.type === 'ready') ready.resolve(frame);
      if (frame.type !== 'rpc') return;
      methods.push(frame);
      const result = payload => reply(child, { type: 'rpcResponse', id: frame.id, ok: true, ...payload });
      if (frame.method === 'desktopUpdateInspect') result({ release: updated ? null : release });
      if (frame.method === 'desktopUpdateDownload') {
        reply(child, { type: 'rpcProgress', id: frame.id, progress: 42 });
        result({});
      }
      if (frame.method === 'desktopUpdateRestart') {
        child.stdin.end();
      }
    });
    const { url, clientToken } = await ready.promise;
    return {
      exited,
      request: (options = {}, authenticated = true) => fetch(`${url}/api/system/update?channel=beta`, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: `Bearer ${clientToken}` } : {}) },
      }),
    };
  };
  try {
    const desktop = await start(currentVersion);
    expect((await desktop.request({}, false)).status).toBe(401);
    const snapshot = await (await desktop.request()).json();
    expect(snapshot).toMatchObject({ host: 'nsh', currentVersion, supported: true, update: { version: targetVersion, kind } });
    expect(snapshot.update).not.toHaveProperty('artifact');
    const post = body => desktop.request({ method: 'POST', body: JSON.stringify(body) });
    expect((await post({ version: targetVersion, channel: 'beta', planId: 'invalid' })).status).toBe(409);
    const started = await post({ version: targetVersion, channel: 'beta', planId: snapshot.update.planId });
    expect(started.status).toBe(202);
    const { operation } = await started.json();
    await vi.waitFor(async () => {
      const state = JSON.parse(await readFile(path.join(dataDir, 'host-update-state.json'), 'utf8'));
      expect(state.operation).toMatchObject({ id: operation.id, status: 'restarting' });
    });
    await desktop.exited;
    expect(methods.find(frame => frame.method === 'desktopUpdateDownload')).toMatchObject({ channel: 'beta', release, operationId: operation.id });
    expect(methods.find(frame => frame.method === 'desktopUpdateRestart')).toMatchObject({ operationId: operation.id });
    if (kind === 'ota') {
      await writeFile(trialPath, 'trial');
      await writeFile(currentPath, 'previous');
    }
    const restarted = await start(targetVersion);
    if (kind === 'ota') {
      expect(await (await restarted.request()).json()).toMatchObject({ operation: { id: operation.id, status: 'restarting' } });
      await rename(trialPath, currentPath);
    }
    expect(await (await restarted.request()).json()).toMatchObject({
      serverId: snapshot.serverId, currentVersion: targetVersion, operation: { id: operation.id, status: 'succeeded' },
    });
  } finally {
    for (const { child } of processes) child.stdin.end();
    await Promise.all(processes.map(({ exited }) => exited));
    await rm(dataDir, { recursive: true, force: true });
  }
}, 20_000);

test('comparableEntryPath normalizes Windows verbatim prefixes and case while preserving POSIX case', async () => {
  const { comparableEntryPath } = await import('./desktop/local-server.mjs');
  expect(comparableEntryPath('\\\\?\\F:\\Yuri\\server\\local-server.mjs', 'win32', path.win32.resolve))
    .toBe(comparableEntryPath('f:/yuri/server/local-server.mjs', 'win32', path.win32.resolve));
  expect(comparableEntryPath('\\\\?\\F:/Yuri/server/local-server.mjs', 'win32', path.win32.resolve))
    .toBe('f:\\yuri\\server\\local-server.mjs');
  expect(comparableEntryPath('\\\\?\\UNC\\Files\\Share\\local-server.mjs', 'win32', path.win32.resolve))
    .toBe('\\\\files\\share\\local-server.mjs');
  expect(comparableEntryPath('/Users/Dev/Local-Server.mjs', 'darwin', path.posix.resolve))
    .toBe('/Users/Dev/Local-Server.mjs');
  expect(comparableEntryPath('/Users/Dev/Local-Server.mjs', 'darwin', path.posix.resolve))
    .not.toBe(comparableEntryPath('/users/dev/local-server.mjs', 'darwin', path.posix.resolve));
});
