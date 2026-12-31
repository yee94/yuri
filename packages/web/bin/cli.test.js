import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createServer } from 'http';
import net from 'net';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';

import { isModuleCliExecution, normalizeCliEntryPath } from './cli-entry.js';
import { requestJson } from './lib/cli-http.js';
import { inspectTunnelAttachability } from './lib/cli-lifecycle.js';
import {
  assertAuthenticatedNetworkExposure,
  commands,
  discoverYuriInstanceOnPort,
  discoverLifecycleInstances,
  discoverRunningInstances,
  discoverUnconfirmedRegistryInstanceOnPort,
  getInstanceFilePath,
  getPidFilePath,
  isYuriCmdline,
  isYuriProcessRunning,
  parseArgs,
  resolveServeHost,
} from './cli.js';

async function withTempYuriDataDir(fn) {
  const previous = process.env.YURI_DATA_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-cli-test-'));
  process.env.YURI_DATA_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (typeof previous === 'string') {
      process.env.YURI_DATA_DIR = previous;
    } else {
      delete process.env.YURI_DATA_DIR;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createMockJsonResponse(body, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

async function captureStdout(fn) {
  const originalWrite = process.stdout.write;
  let output = '';
  process.stdout.write = (chunk, encoding, callback) => {
    output += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (typeof encoding === 'function') encoding();
    if (typeof callback === 'function') callback();
    return true;
  };
  try {
    await fn();
    return output;
  } finally {
    process.stdout.write = originalWrite;
  }
}

async function startMockYuriServer(options = {}) {
  const runtime = options.runtime || 'web';
  const pid = Number.isFinite(options.pid) ? options.pid : null;
  let shutdownRequested = false;
  let closed = false;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/system/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ runtime, pid }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/system/shutdown') {
      shutdownRequested = true;
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ ok: true }));
      try {
        server.close(() => {
          closed = true;
        });
      } catch {
        closed = true;
      }
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    get shutdownRequested() {
      return shutdownRequested;
    },
    close: async () => {
      if (closed || !server.listening) return;
      await new Promise((resolve) => {
        try {
          server.close(() => {
            closed = true;
            resolve();
          });
        } catch {
          closed = true;
          resolve();
        }
      });
    },
  };
}

async function allocateLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForTcpPort(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
      socket.setTimeout(250, () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function spawnYuriLikeIdleProcess() {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'yuri-idle'], { stdio: 'ignore' });
}

function spawnYuriLikeHungServer(port) {
  const script = `
    const net = require('net');
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(${port}, '127.0.0.1');
    setInterval(() => {}, 1000);
  `;
  return spawn(process.execPath, ['-e', script, 'yuri-hung-server'], { stdio: 'ignore' });
}

describe('cli args', () => {
  it('accepts legacy daemon flags as no-ops', () => {
    expect(parseArgs(['serve', '--daemon']).removedFlagErrors).toEqual([]);
    expect(parseArgs(['serve', '-d']).removedFlagErrors).toEqual([]);
  });

  it('removes connect-url command and legacy pairing-only flags', () => {
    expect(commands['connect-url']).toBeUndefined();
    expect(parseArgs(['serve', '--server', 'https://yuri.example.com']).removedFlagErrors)
      .toContain('Unknown option: --server');
    expect(parseArgs(['serve', '--server-url=http://homebridge:3002']).removedFlagErrors)
      .toContain('Unknown option: --server-url');
    expect(parseArgs(['serve', '--relay']).removedFlagErrors)
      .toContain('Unknown option: --relay');
    expect(parseArgs(['serve', '--name', 'My laptop']).removedFlagErrors)
      .toContain('Unknown option: --name');
  });

  it('removed tunnel flag errors no longer reference connect-url or LAN pairing', () => {
    const parsed = parseArgs(['serve', '--tunnel-qr']);
    expect(parsed.removedFlagErrors).toHaveLength(1);
    expect(parsed.removedFlagErrors[0]).not.toMatch(/connect-url|LAN pairing/i);
  });

  it('parses login-invite options and help', () => {
    const parsed = parseArgs(['login-invite', '--port', '3002', '--qr', '--json']);
    expect(parsed.command).toBe('login-invite');
    expect(parsed.options.port).toBe(3002);
    expect(parsed.options.explicitPort).toBe(true);
    expect(parsed.options.qr).toBe(true);
    expect(parsed.options.json).toBe(true);
    expect(parsed.removedFlagErrors).toEqual([]);

    const helpParsed = parseArgs(['login-invite', '--help']);
    expect(helpParsed.command).toBe('login-invite');
    expect(helpParsed.helpRequested).toBe(true);
  });

  it('parses serve --relay-host with optional URL', () => {
    expect(parseArgs(['serve', '--relay-host']).options.relayHost).toBe(true);
    expect(parseArgs(['serve', '--relay-host', 'wss://relay.example/ws']).options.relayHost)
      .toBe('wss://relay.example/ws');
    expect(parseArgs(['serve', '--relay-host=wss://relay.example/ws']).options.relayHost)
      .toBe('wss://relay.example/ws');
  });

  it('preserves ssh-remote serve runtime and writes --relay-host opt-in', async () => {
    const { applyRelayHostOptIn, resolveServeRuntime } = await import('./lib/commands-serve.js');
    expect(resolveServeRuntime({ YURI_RUNTIME: 'ssh-remote' })).toBe('ssh-remote');
    expect(resolveServeRuntime({ YURI_RUNTIME: 'desktop' })).toBe('web');
    expect(resolveServeRuntime({})).toBe('web');

    const { assertServeRelayHostAllowed } = await import('./lib/commands-serve.js');
    expect(() => assertServeRelayHostAllowed('web', { relayHost: true }, {})).not.toThrow();
    expect(() => assertServeRelayHostAllowed('web', { relayHost: true }, { YURI_DEV: '1' })).toThrow(/development/i);
    expect(() => assertServeRelayHostAllowed('web', { relayHost: true }, { NODE_ENV: 'development' })).toThrow(/development/i);
    expect(() => assertServeRelayHostAllowed('ssh-remote', { relayHost: true }, {})).not.toThrow();

    await withTempYuriDataDir(async (dir) => {
      applyRelayHostOptIn({ relayHost: true });
      const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
      expect(settings.privateRelay).toMatchObject({ enabled: true });
    });
  });

  it.each([true, 'wss://pinned.example/ws'])('keeps saved relay endpoints on managed startup with --relay-host=%s', async (relayHost) => {
    const { applyRelayHostOptIn } = await import('./lib/commands-serve.js');
    const previous = process.env.YURI_RELAY_URL;
    try {
      await withTempYuriDataDir(async (dir) => {
        const settingsPath = path.join(dir, 'settings.json');
        const saved = {
          enabled: true,
          relayUrl: 'wss://primary.example/ws',
          extraRelayUrls: ['wss://paired.example/relay/ws', 'wss://backup.example/ws'],
        };
        fs.writeFileSync(settingsPath, JSON.stringify({ privateRelay: saved, theme: 'dark' }));

        applyRelayHostOptIn({ relayHost });
        const expected = { ...saved, relayUrl: relayHost === true ? saved.relayUrl : relayHost };
        expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))).toEqual({ privateRelay: expected, theme: 'dark' });

        delete process.env.YURI_RELAY_URL;
        applyRelayHostOptIn({ relayHost: true });
        expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).privateRelay).toEqual(expected);
      });
    } finally {
      if (previous === undefined) delete process.env.YURI_RELAY_URL;
      else process.env.YURI_RELAY_URL = previous;
    }
  });

  it('does not replace unreadable settings with defaults on managed relay startup', async () => {
    const { applyRelayHostOptIn } = await import('./lib/commands-serve.js');
    await withTempYuriDataDir(async (dir) => {
      const settingsPath = path.join(dir, 'settings.json');
      fs.writeFileSync(settingsPath, '{incomplete');
      expect(() => applyRelayHostOptIn({ relayHost: true })).toThrow(/settings/i);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe('{incomplete');
    });
  });

  it('rejects removed connect-url CLI invocation with usage error and omits it from help', async () => {
    const { spawnSync } = await import('child_process');
    const cliPath = path.join(path.dirname(new URL(import.meta.url).pathname), 'cli.js');
    const removedRes = spawnSync(process.execPath, [cliPath, 'connect-url', '--json'], {
      encoding: 'utf8',
    });
    expect(removedRes.status).toBe(2);
    expect(JSON.parse(removedRes.stdout)).toMatchObject({
      status: 'error',
      error: { message: expect.stringContaining("Unknown command 'connect-url'") },
    });

    const helpRes = spawnSync(process.execPath, [cliPath, '--help'], {
      encoding: 'utf8',
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).not.toContain('connect-url');
    expect(helpRes.stdout).not.toContain('--server <url>');
    expect(helpRes.stdout).toContain('--relay-host');
    expect(helpRes.stdout).toContain('login-invite');

    const inviteHelpRes = spawnSync(process.execPath, [cliPath, 'login-invite', '--help'], {
      encoding: 'utf8',
    });
    expect(inviteHelpRes.status).toBe(0);
    expect(inviteHelpRes.stdout).toContain('yuri login-invite');
    expect(inviteHelpRes.stdout).toContain('yuri://login');
    expect(inviteHelpRes.stdout).not.toContain('connect-url');
    expect(inviteHelpRes.stdout).not.toContain('yuri://connect');
  });

  it('parses startup api-only option', () => {
    const parsed = parseArgs(['startup', 'enable', '--api-only', '--port', '3002']);

    expect(parsed.command).toBe('startup');
    expect(parsed.startupAction).toBe('enable');
    expect(parsed.options.apiOnly).toBe(true);
    expect(parsed.options.port).toBe(3002);
  });

  it('maps --lan to wildcard bind host', () => {
    const parsed = parseArgs(['serve', '--lan', '--port', '3002']);

    expect(parsed.options.host).toBe('0.0.0.0');
    expect(parsed.options.lan).toBe(true);
  });

  it('supports --hostname as top-level bind alias', () => {
    const parsed = parseArgs(['serve', '--hostname', '0.0.0.0']);

    expect(parsed.options.host).toBe('0.0.0.0');
  });
});

describe('network-exposed auth validation', () => {
  it('allows loopback without a UI password', () => {
    expect(() => assertAuthenticatedNetworkExposure({ host: '127.0.0.1' })).not.toThrow();
    expect(() => assertAuthenticatedNetworkExposure({ host: 'localhost' })).not.toThrow();
    expect(() => assertAuthenticatedNetworkExposure({ host: '::1' })).not.toThrow();
  });

  it('requires a UI password for LAN and wildcard bind hosts', () => {
    expect(() => assertAuthenticatedNetworkExposure({ host: '0.0.0.0' })).toThrow(/refuses to bind/);
    expect(() => assertAuthenticatedNetworkExposure({ host: '192.168.1.10' })).toThrow(/refuses to bind/);
  });

  it('allows network-exposed bind hosts with a UI password', () => {
    expect(() => assertAuthenticatedNetworkExposure({ host: '0.0.0.0', uiPassword: 'secret' })).not.toThrow();
  });

  it('allows explicit unsafe LAN override from process env only', () => {
    const previous = process.env.YURI_ALLOW_UNAUTHENTICATED_LAN;
    process.env.YURI_ALLOW_UNAUTHENTICATED_LAN = 'true';
    try {
      expect(() => assertAuthenticatedNetworkExposure({ host: '0.0.0.0' })).not.toThrow();
    } finally {
      if (typeof previous === 'string') {
        process.env.YURI_ALLOW_UNAUTHENTICATED_LAN = previous;
      } else {
        delete process.env.YURI_ALLOW_UNAUTHENTICATED_LAN;
      }
    }
  });
});

describe('serve host resolution', () => {
  it('uses YURI_HOST when --host is not provided', () => {
    const previous = process.env.YURI_HOST;
    process.env.YURI_HOST = '192.0.2.20';
    try {
      expect(resolveServeHost(undefined)).toBe('192.0.2.20');
    } finally {
      if (typeof previous === 'string') {
        process.env.YURI_HOST = previous;
      } else {
        delete process.env.YURI_HOST;
      }
    }
  });

  it('prefers explicit --host over YURI_HOST', () => {
    const previous = process.env.YURI_HOST;
    process.env.YURI_HOST = '192.0.2.20';
    try {
      expect(resolveServeHost('192.0.2.21')).toBe('192.0.2.21');
    } finally {
      if (typeof previous === 'string') {
        process.env.YURI_HOST = previous;
      } else {
        delete process.env.YURI_HOST;
      }
    }
  });
});

describe('CLI HTTP helpers', () => {
  it('retries UI-authenticated API requests with the stored instance password', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45678;
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, uiPassword: 'secret' }, null, 2));
      const originalFetch = globalThis.fetch;
      const calls = [];
      globalThis.fetch = async (url, options = {}) => {
        calls.push({ url: String(url), options });
        if (String(url).endsWith('/auth/session')) {
          expect(JSON.parse(options.body)).toEqual({ password: 'secret' });
          return {
            ok: true,
            headers: { get: (name) => name.toLowerCase() === 'set-cookie' ? 'yuri_ui_session=session-token; Path=/; HttpOnly' : null },
            json: async () => ({ authenticated: true }),
          };
        }
        if (options.headers?.Cookie === 'yuri_ui_session=session-token') {
          return createMockJsonResponse({ ok: true });
        }
        return {
          ok: false,
          status: 401,
          json: async () => ({ error: 'UI authentication required', locked: true }),
        };
      };

      try {
        const { response, body } = await requestJson(port, '/api/yuri/relay/status', {
          method: 'GET',
        });

        expect(response.ok).toBe(true);
        expect(body).toEqual({ ok: true });
        expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
          '/api/yuri/relay/status',
          '/auth/session',
          '/api/yuri/relay/status',
        ]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });
});

describe('cli entry detection', () => {
  const modulePath = '/tmp/yuri/bin/cli.js';
  const moduleUrl = pathToFileURL(modulePath).href;

  it('resolves symlinked entry paths before comparing', () => {
    const symlinkPath = '/usr/local/bin/yuri';
    const realpath = (filePath) => {
      if (filePath === path.resolve(symlinkPath)) {
        return modulePath;
      }
      return filePath;
    };

    expect(isModuleCliExecution(symlinkPath, moduleUrl, realpath)).toBe(true);
  });

  it('falls back to resolved paths when realpath fails', () => {
    const realpath = () => {
      throw new Error('realpath unavailable');
    };

    expect(isModuleCliExecution(modulePath, moduleUrl, realpath)).toBe(true);
  });

  it('returns false for non-matching entry path', () => {
    expect(isModuleCliExecution('/tmp/other-cli.js', moduleUrl)).toBe(false);
  });

  it('returns false for empty entry path', () => {
    expect(isModuleCliExecution('', moduleUrl)).toBe(false);
  });

  it('returns false when module url is not provided', () => {
    expect(isModuleCliExecution(modulePath)).toBe(false);
  });

  it('accepts wrapper binary name fallback when requested', () => {
    const wrapperPath = '/home/user/.local/bin/yuri';
    expect(isModuleCliExecution(wrapperPath, moduleUrl, undefined, 'yuri')).toBe(true);
  });

  it('normalizes direct paths when realpath fails', () => {
    const unresolvedPath = './packages/web/bin/cli.js';
    const realpath = () => {
      throw new Error('no symlink resolution');
    };

    expect(normalizeCliEntryPath(unresolvedPath, realpath)).toBe(path.resolve(unresolvedPath));
  });
});

describe('isYuriCmdline', () => {
  it('accepts Yuri CLI and daemon cmdlines', () => {
    expect(isYuriCmdline('node /x/@yuriai/web/bin/cli.js serve')).toBe(true);
    expect(isYuriCmdline('node /x/@yuriai/web/server/index.js --port 9090')).toBe(true);
    expect(isYuriCmdline('node /x/@yuriai/web/bin/cli.js serve')).toBe(true);
    expect(isYuriCmdline('bun /home/u/projects/yuri/packages/web/server/index.js --port 3001')).toBe(true);
  });

  it('rejects recycled and unrelated processes (issue #1721)', () => {
    expect(isYuriCmdline('node /home/herjarsa/npm-global/bin/agentmemory')).toBe(false);
    expect(isYuriCmdline('node /usr/lib/node_modules/npm/bin/npm-cli.js install')).toBe(false);
    expect(isYuriCmdline('')).toBe(false);
    expect(isYuriCmdline(null)).toBe(false);
  });
});

describe('isYuriProcessRunning', () => {
  it('returns false for a dead PID', () => {
    expect(isYuriProcessRunning(2147483646)).toBe(false);
  });

  // Identity verification is available on Linux (/proc) and macOS (ps); on those
  // platforms a live but unrelated process (a recycled stale PID) must read as
  // not-running so it can't trip the "already running" guard (issue #1721).
  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'returns false for a live non-Yuri PID',
    async () => {
      const child = spawn('sleep', ['30'], { stdio: 'ignore' });
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(isYuriProcessRunning(child.pid)).toBe(false);
      } finally {
        child.kill('SIGKILL');
      }
    }
  );
});

describe('lifecycle instance discovery', () => {
  it('does not attribute a desktop runtime response to a different explicit port', async () => {
    await withTempYuriDataDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ desktopLocalPort: 57123 }, null, 2));

      const instance = await discoverYuriInstanceOnPort(3003, {
        fetchImpl: async () => createMockJsonResponse({ runtime: 'desktop', pid: 934 }),
      });

      expect(instance).toBeNull();
    });
  });

  it('attributes a desktop runtime response to its configured desktop port', async () => {
    await withTempYuriDataDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ desktopLocalPort: 57123 }, null, 2));

      const instance = await discoverYuriInstanceOnPort(57123, {
        fetchImpl: async () => createMockJsonResponse({ runtime: 'desktop', pid: 934 }),
      });

      expect(instance).toEqual(expect.objectContaining({
        port: 57123,
        pid: 934,
        runtime: 'desktop',
      }));
    });
  });

  it('does not mark tunnel attachability as desktop for a different explicit port', async () => {
    await withTempYuriDataDir(async (dir) => {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ desktopLocalPort: 57123 }, null, 2));
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => createMockJsonResponse({ runtime: 'desktop', pid: 934 });
      try {
        const attachability = await inspectTunnelAttachability(3004, { requireHealthy: false });

        expect(attachability.reason).not.toBe('desktop');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  it('keeps pid and instance files when live port probe confirms a cmdline mismatch', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45123;
      const pid = 12345;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon', startedAt: 123 }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse({ runtime: 'web', pid }),
        getYuriProcessState: () => 'mismatched',
      });

      expect(instances).toEqual([
        expect.objectContaining({ port, pid, runtime: 'web', source: 'registry+probe' }),
      ]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('removes stale pid and instance files when a cmdline mismatch is not confirmed by live probe', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45124;
      const pid = 12346;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse(null, false),
        getYuriProcessState: () => 'mismatched',
      });

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(false);
      expect(fs.existsSync(instanceFile)).toBe(false);
    });
  });

  it('preserves matched pid and instance files when the recorded port probe is inconclusive', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45126;
      const pid = 12347;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse(null, false),
        getYuriProcessState: () => 'matched',
      });

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('preserves unknown-identity pid and instance files when the recorded port probe is inconclusive', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45129;
      const pid = 12350;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse(null, false),
        getYuriProcessState: () => 'unknown',
      });

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('uses the live system-info pid instead of a stale Yuri-looking pid-file pid', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45127;
      const stalePid = 12348;
      const livePid = 54321;
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(stalePid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverRunningInstances({
        fetchImpl: async () => createMockJsonResponse({ runtime: 'web', pid: livePid }),
        getYuriProcessState: () => 'matched',
      });

      expect(instances).toEqual([
        expect.objectContaining({ port, pid: livePid, runtime: 'web', source: 'registry+probe' }),
      ]);
    });
  });

  it('uses the explicit host when probing a pid-file entry without a stored host', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45128;
      const pid = 12349;
      const host = '192.0.2.10';
      const urls = [];
      fs.writeFileSync(await getPidFilePath(port), String(pid));
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port, host },
        {
          fetchImpl: async (url) => {
            urls.push(String(url));
            return createMockJsonResponse({ runtime: 'web', pid });
          },
          getYuriProcessState: () => 'matched',
        },
      );

      expect(instances).toEqual([
        expect.objectContaining({ port, pid, runtime: 'web', source: 'registry+probe' }),
      ]);
      expect(new URL(urls[0]).hostname).toBe(host);
    });
  });

  it('tries loopback before treating an explicit-host pid-file probe as inconclusive', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45130;
      const pid = 12351;
      const host = '192.0.2.11';
      const urls = [];
      fs.writeFileSync(await getPidFilePath(port), String(pid));
      fs.writeFileSync(await getInstanceFilePath(port), JSON.stringify({ port, launchMode: 'daemon' }, null, 2));

      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port, host },
        {
          fetchImpl: async (url) => {
            urls.push(String(url));
            return new URL(String(url)).hostname === '127.0.0.1'
              ? createMockJsonResponse({ runtime: 'web', pid })
              : createMockJsonResponse(null, false);
          },
          getYuriProcessState: () => 'matched',
        },
      );

      expect(urls.map((url) => new URL(url).hostname)).toContain(host);
      expect(urls.map((url) => new URL(url).hostname)).toContain('127.0.0.1');
      expect(instances).toEqual([
        expect.objectContaining({ port, pid, runtime: 'web', source: 'registry+probe' }),
      ]);
    });
  });

  it('does not accept a fallback loopback probe with a different pid for a concrete host registry', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45131;
      const pid = 12352;
      const otherPid = 54322;
      const host = '192.0.2.12';
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      fs.writeFileSync(pidFile, String(pid));
      fs.writeFileSync(instanceFile, JSON.stringify({ port, host, launchMode: 'daemon' }, null, 2));

      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port, host },
        {
          fetchImpl: async (url) => {
            return new URL(String(url)).hostname === '127.0.0.1'
              ? createMockJsonResponse({ runtime: 'web', pid: otherPid })
              : createMockJsonResponse(null, false);
          },
          getYuriProcessState: () => 'matched',
        },
      );

      expect(instances).toEqual([]);
      expect(fs.existsSync(pidFile)).toBe(true);
      expect(fs.existsSync(instanceFile)).toBe(true);
    });
  });

  it('discovers an explicit live Yuri port without a pid-file registry entry', async () => {
    await withTempYuriDataDir(async () => {
      const port = 45125;
      const instances = await discoverLifecycleInstances(
        { explicitPort: true, port },
        { fetchImpl: async () => createMockJsonResponse({ runtime: 'web', pid: null }) },
      );

      expect(instances).toEqual([
        expect.objectContaining({ port, pid: null, runtime: 'web', source: 'probe' }),
      ]);
    });
  });

  it('cleans a matched pid-file entry without stopping it when the recorded port is free', async () => {
    await withTempYuriDataDir(async () => {
      const port = await allocateLoopbackPort();
      const child = spawnYuriLikeIdleProcess();
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        fs.writeFileSync(pidFile, String(child.pid));
        fs.writeFileSync(instanceFile, JSON.stringify({ port, host: '127.0.0.1', launchMode: 'daemon' }, null, 2));

        const instance = await discoverUnconfirmedRegistryInstanceOnPort(port, { host: '127.0.0.1' });

        expect(instance).toBeNull();
        expect(fs.existsSync(pidFile)).toBe(false);
        expect(fs.existsSync(instanceFile)).toBe(false);
        expect(child.exitCode).toBeNull();
      } finally {
        child.kill('SIGKILL');
      }
    });
  });
});

describe('lifecycle commands with unmanaged explicit ports', () => {
  it('serve refuses to start on a live Yuri port without requiring pid files', async () => {
    await withTempYuriDataDir(async () => {
      const server = await startMockYuriServer();
      try {
        await expect(commands.serve({ explicitPort: true, port: server.port, quiet: true })).rejects.toThrow(
          /already running on port/
        );
      } finally {
        await server.close();
      }
    });
  });

  it('status --port reports a live unmanaged server when the registry is empty', async () => {
    await withTempYuriDataDir(async () => {
      const server = await startMockYuriServer();
      try {
        const output = await captureStdout(() => commands.status({ explicitPort: true, port: server.port, json: true }));
        const payload = JSON.parse(output);
        expect(payload.state).toBe('running');
        expect(payload.runningCount).toBe(1);
        expect(payload.instances).toEqual([
          expect.objectContaining({ runtime: 'unmanaged', port: server.port, pid: null }),
        ]);
      } finally {
        await server.close();
      }
    });
  });

  it('stop --port reaches unmanaged shutdown when the registry is empty', async () => {
    await withTempYuriDataDir(async () => {
      const server = await startMockYuriServer();
      try {
        await commands.stop({ explicitPort: true, port: server.port, quiet: true, suppressQuietOutput: true });
        expect(server.shutdownRequested).toBe(true);
      } finally {
        await server.close();
      }
    });
  });

  it('stop --port can recover a matched pid-file instance whose HTTP endpoint is unresponsive', async () => {
    await withTempYuriDataDir(async () => {
      const port = await allocateLoopbackPort();
      const child = spawnYuriLikeHungServer(port);
      const pidFile = await getPidFilePath(port);
      const instanceFile = await getInstanceFilePath(port);
      try {
        expect(await waitForTcpPort(port)).toBe(true);
        fs.writeFileSync(pidFile, String(child.pid));
        fs.writeFileSync(instanceFile, JSON.stringify({ port, host: '127.0.0.1', launchMode: 'daemon' }, null, 2));

        await commands.stop({ explicitPort: true, port, host: '127.0.0.1', quiet: true, suppressQuietOutput: true });

        expect(fs.existsSync(pidFile)).toBe(false);
        expect(fs.existsSync(instanceFile)).toBe(false);
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      } finally {
        child.kill('SIGKILL');
      }
    });
  });

  it('plain stop ignores a stale CLI registry entry that resolves to desktop runtime', async () => {
    await withTempYuriDataDir(async () => {
      const server = await startMockYuriServer({ runtime: 'desktop' });
      const child = spawn('sleep', ['30'], { stdio: 'ignore' });
      const pidFile = await getPidFilePath(server.port);
      const instanceFile = await getInstanceFilePath(server.port);
      try {
        await new Promise((resolve) => setTimeout(resolve, 150));
        fs.writeFileSync(pidFile, String(child.pid));
        fs.writeFileSync(instanceFile, JSON.stringify({ port: server.port, launchMode: 'daemon' }, null, 2));

        await commands.stop({ quiet: true, suppressQuietOutput: true });

        expect(server.shutdownRequested).toBe(false);
        expect(fs.existsSync(pidFile)).toBe(false);
        expect(fs.existsSync(instanceFile)).toBe(false);
      } finally {
        child.kill('SIGKILL');
        await server.close();
      }
    });
  });

  it.each(['web', 'ssh-remote'])('restart --port preserves the discovered %s runtime', async (runtime) => {
    await withTempYuriDataDir(async () => {
      const server = await startMockYuriServer({ runtime });
      const calls = [];
      const host = '127.0.0.1';
      try {
        const output = await captureStdout(() => commands.restart.call({
          stop: async (options) => {
            calls.push(['stop', options.port, options.host]);
          },
          serve: async (options) => {
            calls.push(['serve', options.port, options.host, options.restartRuntime]);
            return options.port;
          },
        }, { explicitPort: true, port: server.port, host, json: true }));

        const payload = JSON.parse(output);
        expect(calls).toEqual([
          ['stop', server.port, host],
          ['serve', server.port, host, runtime],
        ]);
        expect(payload.restartedCount).toBe(1);
        expect(payload.results).toEqual([
          expect.objectContaining({ fromPort: server.port, toPort: server.port, ok: true }),
        ]);
      } finally {
        await server.close();
      }
    });
  });

  it('prefers explicit or portable Bun runtime over Node when launching the gateway daemon', async () => {
    const { resolvePreferredServerRuntime } = await import('./lib/commands-serve.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-bun-resolve-'));
    try {
      const bunBin = path.join(root, 'bun');
      fs.writeFileSync(bunBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const resolved = resolvePreferredServerRuntime({ YURI_BUN_BINARY: bunBin, HOME: root });
      expect(resolved).toEqual({ bin: bunBin, isBun: true });

      const portableBun = path.join(root, '.local/share/yuri/current/runtime/bun');
      fs.mkdirSync(path.dirname(portableBun), { recursive: true });
      fs.writeFileSync(portableBun, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const resolvedPortable = resolvePreferredServerRuntime({ HOME: root });
      expect(resolvedPortable).toEqual({ bin: portableBun, isBun: true });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('login-invite command', () => {
  const FAKE_ISSUER = '1'.repeat(64);
  const FAKE_TICKET = 'a'.repeat(64);
  const EXPECTED_URL = `yuri://login?issuer=${FAKE_ISSUER}&ticket=${FAKE_TICKET}`;

  async function startMockLoginTicketServer(handler) {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        handler(req, res, rawBody);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      port,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  it('calls POST /api/yuri/swarm/account/createLoginTicket on a running local instance without persisting tickets or legacy pairing files', async () => {
    await withTempYuriDataDir(async (dir) => {
      const requests = [];
      const expiresAt = Date.now() + 120_000;
      const server = await startMockLoginTicketServer((req, res, rawBody) => {
        if (req.method === 'GET' && req.url === '/api/system/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runtime: 'web', pid: process.pid }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/yuri/swarm/account/createLoginTicket') {
          requests.push({
            headers: req.headers,
            body: rawBody ? JSON.parse(rawBody) : null,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            issuerId: FAKE_ISSUER,
            ticket: FAKE_TICKET,
            expiresAt,
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      fs.writeFileSync(await getPidFilePath(server.port), String(process.pid));
      fs.writeFileSync(await getInstanceFilePath(server.port), JSON.stringify({ port: server.port, host: '127.0.0.1' }, null, 2));

      try {
        const jsonOutput = await captureStdout(() => commands['login-invite']({
          port: server.port,
          explicitPort: true,
          host: '127.0.0.1',
          qr: true,
          json: true,
        }));
        const payload = JSON.parse(jsonOutput);
        expect(payload).toEqual({
          status: 'ok',
          port: server.port,
          loginUrl: EXPECTED_URL,
          expiresAt,
        });
        expect(requests).toHaveLength(1);
        expect(requests[0].body).toEqual({});
        expect(requests[0].headers.authorization).toBeUndefined();
        expect(requests[0].headers['x-yuri-relay-connection']).toBeUndefined();

        const quietOutput = await captureStdout(() => commands['login-invite']({
          port: server.port,
          explicitPort: true,
          host: '127.0.0.1',
          qr: true,
          quiet: true,
        }));
        expect(quietOutput).toBe(`${EXPECTED_URL}\n`);

        expect(fs.existsSync(path.join(dir, 'settings.json'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'client-pairing-sessions.json'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'remote-clients.json'))).toBe(false);
      } finally {
        await server.close();
      }
    });
  });

  it('uses existing local UI password cookie authentication for password-protected instances', async () => {
    await withTempYuriDataDir(async () => {
      const expiresAt = Date.now() + 120_000;
      const calls = [];
      const server = await startMockLoginTicketServer((req, res, rawBody) => {
        if (req.method === 'GET' && req.url === '/api/system/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runtime: 'web', pid: process.pid }));
          return;
        }
        if (req.method === 'POST' && req.url === '/auth/session') {
          calls.push('auth');
          const body = JSON.parse(rawBody);
          if (body.password === 'owner-secret') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Set-Cookie': 'yuri_ui_session=valid-owner-cookie; Path=/; HttpOnly',
            });
            res.end(JSON.stringify({ authenticated: true }));
            return;
          }
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid credentials' }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/yuri/swarm/account/createLoginTicket') {
          calls.push(req.headers.cookie ? 'ticket:cookie' : 'ticket:unauth');
          if (req.headers.cookie !== 'yuri_ui_session=valid-owner-cookie') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'UI authentication required', locked: true }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ issuerId: FAKE_ISSUER, ticket: FAKE_TICKET, expiresAt }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      fs.writeFileSync(await getPidFilePath(server.port), String(process.pid));
      fs.writeFileSync(await getInstanceFilePath(server.port), JSON.stringify({ port: server.port, host: '0.0.0.0' }, null, 2));

      try {
        const output = await captureStdout(() => commands['login-invite']({
          port: server.port,
          explicitPort: true,
          uiPassword: 'owner-secret',
          json: true,
        }));
        expect(JSON.parse(output)).toEqual({
          status: 'ok',
          port: server.port,
          loginUrl: EXPECTED_URL,
          expiresAt,
        });
        expect(calls).toEqual(['ticket:unauth', 'auth', 'ticket:cookie']);
      } finally {
        await server.close();
      }
    });
  });

  it('auto-selects the latest running local CLI instance when --port is omitted and renders QR only in human mode', async () => {
    await withTempYuriDataDir(async () => {
      const { createLoginInviteCommand } = await import('./lib/commands-login-invite.js');
      const expiresAt = Date.now() + 120_000;
      const server = await startMockLoginTicketServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/system/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runtime: 'web', pid: process.pid }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/yuri/swarm/account/createLoginTicket') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ issuerId: FAKE_ISSUER, ticket: FAKE_TICKET, expiresAt }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      fs.writeFileSync(await getPidFilePath(server.port), String(process.pid));
      fs.writeFileSync(await getInstanceFilePath(server.port), JSON.stringify({ port: server.port, host: '127.0.0.1', startedAt: Date.now() }, null, 2));

      const renderedQrUrls = [];
      const loginInvite = createLoginInviteCommand({
        renderQrCode: async (url) => {
          renderedQrUrls.push(url);
        },
      });

      try {
        const output = await captureStdout(() => loginInvite({
          port: 3000,
          explicitPort: false,
          qr: true,
        }));
        expect(renderedQrUrls).toEqual([EXPECTED_URL]);
        expect(output).toContain(EXPECTED_URL);
        expect(output).not.toContain('yuri://connect');
      } finally {
        await server.close();
      }
    });
  });

  it('renders QR output with qrcode-terminal in human mode when --qr is set', async () => {
    await withTempYuriDataDir(async () => {
      const expiresAt = Date.now() + 120_000;
      const server = await startMockLoginTicketServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/system/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runtime: 'web', pid: process.pid }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/yuri/swarm/account/createLoginTicket') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ issuerId: FAKE_ISSUER, ticket: FAKE_TICKET, expiresAt }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        const output = await captureStdout(() => commands['login-invite']({
          port: server.port,
          explicitPort: true,
          host: '127.0.0.1',
          qr: true,
        }));
        expect(output).toContain(EXPECTED_URL);
        expect(output).toContain('Scan this QR code with another Yuri device:');
        expect(output).toMatch(/[\u2580\u2584\u2588]/);
        expect(output).not.toContain('access the tunnel');
      } finally {
        await server.close();
      }
    });
  });

  it('fails clearly when no local Yuri instance is running instead of auto-starting one', async () => {
    await withTempYuriDataDir(async () => {
      await expect(commands['login-invite']({ port: 3000, explicitPort: false, json: true }))
        .rejects.toMatchObject({
          exitCode: 5,
          message: expect.stringMatching(/No running Yuri instance found/i),
        });

      const freePort = await allocateLoopbackPort();
      await expect(commands['login-invite']({ port: freePort, explicitPort: true, host: '127.0.0.1', json: true }))
        .rejects.toMatchObject({
          exitCode: 5,
          message: expect.stringContaining(String(freePort)),
        });
    });
  });

  it('refuses desktop-managed ports without bypassing desktop owner authentication', async () => {
    await withTempYuriDataDir(async (dir) => {
      let ticketRequested = false;
      const server = await startMockLoginTicketServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/system/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runtime: 'desktop', pid: process.pid }));
          return;
        }
        if (req.url === '/api/yuri/swarm/account/createLoginTicket') {
          ticketRequested = true;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'UI authentication required', locked: true }));
      });
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ desktopLocalPort: server.port }, null, 2));

      try {
        await expect(commands['login-invite']({
          port: server.port,
          explicitPort: true,
          host: '127.0.0.1',
          json: true,
        })).rejects.toMatchObject({
          exitCode: 4,
          message: expect.stringMatching(/Yuri Desktop/i),
        });
        expect(ticketRequested).toBe(false);
      } finally {
        await server.close();
      }
    });
  });

  it('surfaces owner auth and not-signed-in failures from Gateway deterministically', async () => {
    await withTempYuriDataDir(async () => {
      let mode = 'unauth';
      const server = await startMockLoginTicketServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/system/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runtime: 'web', pid: process.pid }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/yuri/swarm/account/createLoginTicket') {
          if (mode === 'unauth') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'UI authentication required', locked: true }));
            return;
          }
          if (mode === 'forbidden') {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Owner access required', code: 'OWNER_REQUIRED' }));
            return;
          }
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Swarm network is not active (not_signed_in)', code: 'not_signed_in' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        await expect(commands['login-invite']({
          port: server.port,
          explicitPort: true,
          host: '127.0.0.1',
          json: true,
        })).rejects.toMatchObject({
          exitCode: 4,
          message: expect.stringMatching(/UI authentication required/i),
        });

        mode = 'forbidden';
        await expect(commands['login-invite']({
          port: server.port,
          explicitPort: true,
          host: '127.0.0.1',
          json: true,
        })).rejects.toMatchObject({
          exitCode: 4,
          message: 'Owner access required',
        });

        mode = 'not_signed_in';
        await expect(commands['login-invite']({
          port: server.port,
          explicitPort: true,
          host: '127.0.0.1',
          json: true,
        })).rejects.toMatchObject({
          exitCode: 1,
          message: 'Swarm network is not active (not_signed_in)',
        });
      } finally {
        await server.close();
      }
    });
  });

  it('rejects malformed issuerId, ticket, or expiresAt payloads without emitting a link', async () => {
    await withTempYuriDataDir(async () => {
      let responseBody = { issuerId: 'A'.repeat(64), ticket: FAKE_TICKET, expiresAt: Date.now() + 60_000 };
      const server = await startMockLoginTicketServer((req, res) => {
        if (req.method === 'GET' && req.url === '/api/system/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ runtime: 'web', pid: process.pid }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/yuri/swarm/account/createLoginTicket') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(responseBody));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        for (const badBody of [
          { issuerId: 'A'.repeat(64), ticket: FAKE_TICKET, expiresAt: Date.now() + 60_000 },
          { issuerId: FAKE_ISSUER, ticket: 'short', expiresAt: Date.now() + 60_000 },
          { issuerId: FAKE_ISSUER, ticket: FAKE_TICKET, expiresAt: 0 },
        ]) {
          responseBody = badBody;
          let stdout = '';
          await expect(captureStdout(async () => {
            await commands['login-invite']({
              port: server.port,
              explicitPort: true,
              host: '127.0.0.1',
              json: true,
            });
          }).then((out) => { stdout = out; })).rejects.toMatchObject({ exitCode: 1 });
          expect(stdout).toBe('');
        }
      } finally {
        await server.close();
      }
    });
  });
});
