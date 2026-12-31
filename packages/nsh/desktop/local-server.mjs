import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const EVENT_PREFIX = '__YURI_LOCAL_SERVER__ ';
const DEFAULT_DESKTOP_PORT = 3456;
const LOOPBACK_HOST = '127.0.0.1';
const IS_BUN = typeof globalThis.Bun !== 'undefined';

function emitEvent(payload) {
  try {
    process.stdout.write(`${EVENT_PREFIX}${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore broken pipe during shutdown.
  }
}

function resolveAppDataDir() {
  const fromEnv = (process.env.YURI_NSH_DESKTOP_APP_DATA || '').trim();
  if (fromEnv) return fromEnv;
  const isDev = ['1', 'true', 'yes'].includes((process.env.YURI_DEV || '').trim().toLowerCase());
  const appId = (process.env.YURI_NSH_APP_ID || '').trim() || (isDev ? 'com.yee94.yuri.nsh.dev' : 'com.yee94.yuri.nsh');
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', appId);
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), appId);
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), appId);
}

function resolveGatewayDataDir(appDataDir) {
  const fromEnv = (process.env.YURI_DATA_DIR || '').trim();
  return fromEnv || appDataDir;
}

function readLocalState(statePath) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalState(statePath, next) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  } catch (err) {
    process.stderr.write(`[local-server] failed to persist local state: ${err?.message || err}\n`);
  }
}

// Runs in a short-lived child so downloading and extracting never block the desktop Gateway.
async function installDesktopOpenCode(onStage, progress) {
  const dist = path.dirname(resolveGatewayEntry());
  const { installPinnedOpenCode2Cli, isOpenCode2VersionAtLeast, openCodeBinaryName, probeOpenCode2BinaryVersion } =
    await import(pathToFileURL(path.join(dist, 'cli-support.mjs')).href);
  const { version } = readJsonSafe(path.join(dist, '../node_modules/@opencode/client/package.json')) ?? {};
  if (!/^2\.\d+\.\d+$/.test(version) || !isOpenCode2VersionAtLeast(version)) throw new Error('Invalid OpenCode version');
  const dir = path.join(resolveGatewayDataDir(resolveAppDataDir()), 'opencode-cli', version);
  const name = openCodeBinaryName();
  const binary = path.join(dir, name);
  const probeTimeoutMs = process.platform === 'win32' ? 30_000 : 8_000;
  const verifiedArchivePath = path.join(dir, `${process.platform}-${process.arch}.tgz`);
  const onProbeRetry = attempt => progress({ stage: 'retry', attempt });
  const probe = async () => {
    onStage('probe');
    return await probeOpenCode2BinaryVersion(binary, { probeTimeoutMs, onProbeRetry }) === version;
  };
  const finish = () => {
    try { fs.rmSync(verifiedArchivePath, { force: true }); } catch { /* Best effort. */ }
    return binary;
  };
  if (fs.existsSync(binary)) {
    try {
      if (await probe()) return finish();
    } catch (error) {
      // A denied launch is not evidence that the existing file needs replacing.
      if (['EPERM', 'EACCES', 'EBUSY', 'ETIMEDOUT'].includes(error?.code)) throw error;
    }
  }
  onStage('write');
  fs.mkdirSync(dir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(dir, '.install-'));
  try {
    const verified = await installPinnedOpenCode2Cli({
      version, dataDir: staging, timeoutMs: 180_000, officialRegistryOnly: true, verifiedArchivePath, probeTimeoutMs, onStage,
      onProbeRetry,
      onDownload: (received, total) => progress({ stage: 'download', received, total }),
      extractDir: path.join(staging, 'unpack'),
      // The packaged runtime can unpack the verified npm tarball without a system tar on PATH.
      extract: IS_BUN ? async (archivePath, destination) => {
        const archive = new Bun.Archive(await Bun.file(archivePath).bytes());
        await archive.extract(destination, { glob: `package/bin/${name}` });
      } : undefined,
    });
    onStage('write');
    fs.renameSync(verified, binary);
    // Windows may check a new path again before allowing the shared service to start.
    if (process.platform === 'win32' && !await probe()) throw new Error('Installed OpenCode version mismatch');
    return finish();
  } finally {
    // A transient Windows file lock during cleanup must not invalidate an installed CLI.
    try { fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Best effort. */ }
  }
}

function hasTerminalBackend(gatewayEntry) {
  if (process.platform !== 'win32') return true;
  const require = createRequire(gatewayEntry);
  if (IS_BUN) {
    try {
      const src = path.dirname(require.resolve('bun-pty'));
      if (fs.existsSync(path.join(src, '../rust-pty/target/release/rust_pty.dll'))) return true;
    } catch { /* Optional in development. */ }
  }
  try { return Boolean(require.resolve('node-pty')); } catch { return false; }
}

function resolveGatewayEntry() {
  for (const key of ['YURI_GATEWAY_ENTRY', 'YURI_WEB_SERVER_ENTRY']) {
    const override = (process.env[key] || '').trim();
    if (override && fs.existsSync(override)) return override;
  }

  const candidates = [
    // Packaged inside YuriNative.app/Contents/Resources/server/ or YuriNative-win/server/
    path.resolve(__dirname, 'dist-gateway/index.mjs'),
    // Workspace monorepo layout (packages/nsh/desktop -> packages/web/dist-gateway/index.mjs)
    path.resolve(__dirname, '../../web/dist-gateway/index.mjs'),
    path.resolve(__dirname, '../web/dist-gateway/index.mjs'),
    path.resolve(__dirname, 'web/dist-gateway/index.mjs'),
  ];
  if (IS_BUN) {
    // Bun can directly execute TypeScript gateway sources if dist-gateway has not been built yet.
    candidates.push(
      path.resolve(__dirname, '../../gateway/src/web-entry.ts'),
      path.resolve(__dirname, '../gateway/src/web-entry.ts'),
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Unable to locate Yuri Gateway entrypoint (dist-gateway/index.mjs) from ${__dirname}. Run "bun run --cwd packages/web build:gateway".`,
  );
}

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function createHostRpcChannel() {
  let seq = 0;
  const pending = new Map();
  const hostChangeListeners = new Set();
  const remoteDesktopStateListeners = new Set();
  let remoteDesktopState = {
    supported: process.platform === 'darwin' || process.platform === 'win32',
    enabled: false,
    ...(process.platform === 'darwin'
      ? { platform: 'macos' }
      : process.platform === 'win32'
        ? { platform: 'windows' }
        : {}),
  };

  const handleMessage = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hostsChanged') {
      for (const listener of hostChangeListeners) {
        try {
          listener();
        } catch {
          // Ignore listener errors.
        }
      }
      return;
    }
    if (msg.type === 'remoteDesktopState') {
      remoteDesktopState = {
        supported: Boolean(msg.supported),
        enabled: Boolean(msg.supported && msg.enabled),
        ...(typeof msg.platform === 'string' && msg.platform ? { platform: msg.platform } : {}),
        ...(typeof msg.protocolVersion === 'number' && Number.isFinite(msg.protocolVersion)
          ? { protocolVersion: msg.protocolVersion }
          : {}),
        ...(Array.isArray(msg.codecs)
          ? { codecs: msg.codecs.filter((c) => typeof c === 'string' && c.length > 0) }
          : {}),
        ...(typeof msg.virtualDisplay === 'boolean' ? { virtualDisplay: msg.virtualDisplay } : {}),
      };
      for (const listener of remoteDesktopStateListeners) {
        try {
          listener(remoteDesktopState);
        } catch {
          // Ignore listener errors.
        }
      }
      return;
    }
    if (msg.type === 'rpcProgress' && typeof msg.id === 'string') {
      pending.get(msg.id)?.onProgress?.(msg.progress);
      return;
    }
    if (msg.type === 'rpcResponse' && typeof msg.id === 'string') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok === true) {
        entry.resolve(msg);
      } else {
        const code = typeof msg.code === 'string' && msg.code ? msg.code : 'host_unavailable';
        const status = typeof msg.status === 'number' && Number.isFinite(msg.status) ? msg.status : 503;
        entry.reject(Object.assign(new Error(code), { code, status }));
      }
    }
  };

  const call = (method, payload, timeoutMs = 30_000, onProgress) =>
    new Promise((resolve, reject) => {
      const id = `rpc-${++seq}-${Date.now()}`;
      const timer = timeoutMs === null ? null : setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 503 }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, onProgress });
      emitEvent({ type: 'rpc', id, method, ...payload });
    });

  const subscribeHostsChanged = (listener) => {
    if (typeof listener !== 'function') return () => {};
    hostChangeListeners.add(listener);
    return () => {
      hostChangeListeners.delete(listener);
    };
  };

  const getRemoteDesktopState = () => remoteDesktopState;

  const subscribeRemoteDesktopState = (listener) => {
    if (typeof listener !== 'function') return () => {};
    remoteDesktopStateListeners.add(listener);
    return () => {
      remoteDesktopStateListeners.delete(listener);
    };
  };

  const cancelAll = () => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 503 }));
    }
  };

  return {
    handleMessage,
    call,
    subscribeHostsChanged,
    getRemoteDesktopState,
    subscribeRemoteDesktopState,
    cancelAll,
  };
}

const RD_FRAME_JSON = 0x01;
const RD_FRAME_JPEG = 0x02;
const RD_FRAME_VIDEO = 0x03;
const RD_MAX_JSON_BYTES = 96 * 1024;
const MAX_REMOTE_DESKTOP_FRAME_BYTES = 1024 * 1024;

function encodeRdFrame(kind, payloadBuf) {
  const frame = Buffer.allocUnsafe(5 + payloadBuf.length);
  frame[0] = kind;
  frame.writeUInt32BE(payloadBuf.length, 1);
  payloadBuf.copy(frame, 5);
  return frame;
}

function createNshDesktopRemoteDesktopAdapter({ rpc }) {
  const activeClosers = new Set();
  const stopAll = () => {
    for (const closeFn of [...activeClosers]) {
      try {
        closeFn('disabled');
      } catch {
        // Ignore teardown errors
      }
    }
  };

  rpc.subscribeRemoteDesktopState((next) => {
    if (!next.enabled) {
      stopAll();
    }
  });

  return {
    get supported() {
      return rpc.getRemoteDesktopState().supported;
    },
    get enabled() {
      const s = rpc.getRemoteDesktopState();
      return Boolean(s.supported && s.enabled);
    },
    get platform() {
      return rpc.getRemoteDesktopState().platform;
    },
    get protocolVersion() {
      return rpc.getRemoteDesktopState().protocolVersion;
    },
    get codecs() {
      return rpc.getRemoteDesktopState().codecs;
    },
    get virtualDisplay() {
      return rpc.getRemoteDesktopState().virtualDisplay;
    },
    async start({ send, onEnded, signal }) {
      const state = rpc.getRemoteDesktopState();
      if (!state.supported) throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
      if (!state.enabled) throw Object.assign(new Error('disabled'), { code: 'disabled' });
      if (signal?.aborted) throw Object.assign(new Error('desktop_ended'), { code: 'desktop_ended' });

      const resp = await rpc.call('openRemoteDesktop', {}, 10_000);
      const port = Number(resp?.port);
      const ticketHex = typeof resp?.ticket === 'string' ? resp.ticket.trim() : '';
      if (!Number.isInteger(port) || port <= 0 || ticketHex.length !== 64) {
        throw Object.assign(new Error('desktop_failed'), { code: 'desktop_failed' });
      }
      const ticketBytes = Buffer.from(ticketHex, 'hex');
      if (ticketBytes.length !== 32) {
        throw Object.assign(new Error('desktop_failed'), { code: 'desktop_failed' });
      }

      const socket = await new Promise((resolve, reject) => {
        const sock = net.connect({ host: LOOPBACK_HOST, port });
        const onConnect = () => {
          sock.off('error', onErr);
          sock.setNoDelay(true);
          resolve(sock);
        };
        const onErr = (err) => {
          sock.off('connect', onConnect);
          sock.destroy();
          reject(Object.assign(new Error(err?.message || 'desktop_failed'), { code: 'desktop_failed' }));
        };
        sock.once('connect', onConnect);
        sock.once('error', onErr);
      });

      if (signal?.aborted) {
        socket.destroy();
        throw Object.assign(new Error('desktop_ended'), { code: 'desktop_ended' });
      }

      let disposed = false;
      let endedNotified = false;
      let pendingBuf = Buffer.alloc(0);

      const teardown = (endCode) => {
        if (disposed) return;
        disposed = true;
        activeClosers.delete(teardown);
        signal?.removeEventListener('abort', onAbort);
        pendingBuf = Buffer.alloc(0);
        try {
          socket.destroy();
        } catch {
          // Ignore destroy error
        }
        if (endCode && !endedNotified) {
          endedNotified = true;
          try {
            onEnded?.(endCode);
          } catch {
            // Ignore callback error
          }
        }
      };

      const onAbort = () => teardown();
      signal?.addEventListener('abort', onAbort, { once: true });
      activeClosers.add(teardown);

      // Write the 32-byte one-time authentication ticket immediately.
      socket.write(ticketBytes);

      socket.on('data', (chunk) => {
        if (disposed) return;
        pendingBuf = pendingBuf.length === 0 ? chunk : Buffer.concat([pendingBuf, chunk]);
        let offset = 0;

        while (!disposed && pendingBuf.length - offset >= 5) {
          const kind = pendingBuf[offset];
          const len = pendingBuf.readUInt32BE(offset + 1);
          const isBinaryFrame = kind === RD_FRAME_JPEG || kind === RD_FRAME_VIDEO;
          const max = isBinaryFrame ? MAX_REMOTE_DESKTOP_FRAME_BYTES : RD_MAX_JSON_BYTES;
          if ((kind !== RD_FRAME_JSON && !isBinaryFrame) || len > max) {
            teardown('desktop_failed');
            return;
          }
          if (pendingBuf.length - offset < 5 + len) {
            break;
          }
          const payload = pendingBuf.subarray(offset + 5, offset + 5 + len);
          offset += 5 + len;

          if (isBinaryFrame) {
            // Copy into an isolated Uint8Array slice so remaining pendingBuf can be reclaimed immediately.
            const frameBytes = new Uint8Array(payload.length);
            frameBytes.set(payload);
            const ok = send(frameBytes);
            if (kind === RD_FRAME_JPEG && ok === false && !disposed && !socket.destroyed) {
              // Notify host encoder to recover rather than stalling on a dropped frame.
              socket.write(encodeRdFrame(RD_FRAME_JSON, Buffer.from('{"type":"ack"}', 'utf8')));
            }
          } else {
            let parsed;
            try {
              parsed = JSON.parse(payload.toString('utf8'));
            } catch {
              continue;
            }
            if (parsed && typeof parsed === 'object') {
              if (parsed.type === 'error') {
                teardown(typeof parsed.code === 'string' && parsed.code ? parsed.code : 'desktop_ended');
                return;
              }
              send(parsed);
            }
          }
        }

        if (offset > 0) {
          pendingBuf = offset >= pendingBuf.length ? Buffer.alloc(0) : Buffer.from(pendingBuf.subarray(offset));
        }
      });

      socket.on('error', () => teardown('desktop_ended'));
      socket.on('close', () => teardown('desktop_ended'));

      return {
        handle(message) {
          if (disposed || socket.destroyed) return;
          const jsonBytes = Buffer.from(JSON.stringify(message), 'utf8');
          if (jsonBytes.length > RD_MAX_JSON_BYTES) return;
          socket.write(encodeRdFrame(RD_FRAME_JSON, jsonBytes));
        },
        close() {
          teardown();
        },
      };
    },
    stop: stopAll,
  };
}

export function createNshDesktopRemoteHostsAdapter({ rpc }) {
  return {
    subscribe: rpc.subscribeHostsChanged,
    async listHosts() {
      return [];
    },
    async prepareHost() {
      throw Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 404 });
    },
  };
}

function createDesktopHostUpdateAdapter(rpc) {
  const unsupported = { host: 'nsh', supported: false, reason: 'desktop_updater_unconfigured' };
  let updater;
  try {
    updater = JSON.parse(process.env.YURI_NSH_DESKTOP_UPDATER || 'null');
  } catch {
    return unsupported;
  }
  if (!updater?.shellVersion || !updater.runningVersion) return unsupported;

  const startup = Date.now();
  const statOptions = { throwIfNoEntry: false, bigint: true };
  const trial = updater.trialPath ? fs.statSync(updater.trialPath, statOptions) : null;
  const call = (method, payload, timeout, onProgress) =>
    rpc.call(method, { ...payload, dispatchBy: Date.now() + Math.min(timeout ?? 30_000, 30_000) }, timeout, onProgress);
  return {
    host: 'nsh',
    supported: true,
    currentVersion: kind => kind === 'ota' ? updater.runningVersion : updater.shellVersion,
    verifyRestart(operation) {
      if (operation.kind !== 'ota') return 'succeeded';
      if (String(operation.build) !== updater.runningBuild) return 'failed';
      if (!updater.trialPath) return 'succeeded';
      const accepted = fs.statSync(updater.currentPath, statOptions);
      // NSH accepts the trial by renaming its archive into the current slot.
      if (accepted && (!trial || accepted.dev === trial.dev && accepted.ino === trial.ino)) return 'succeeded';
      return Date.now() - startup < 30_000 && fs.existsSync(updater.trialPath) ? 'pending' : 'failed';
    },
    async inspect(channel) {
      const { release } = await call('desktopUpdateInspect', { channel }, 7_000);
      return release;
    },
    async execute({ release, channel, state, report, progress }) {
      const operationId = state.operation.id;
      try {
        await report({ status: 'downloading' });
        await call('desktopUpdateDownload', { release, channel, operationId }, null, progress);
        await report({ status: 'restarting', progress: 100 });
        await call('desktopUpdateRestart', { operationId }, 120_000);
        throw new Error('desktop_update_did_not_restart');
      } catch (error) {
        void call('desktopUpdateCancel', { operationId }, 5_000).catch(() => {});
        throw error;
      }
    },
  };
}

async function main() {
  // The host owns these pipes. Once it is gone, an unhandled EPIPE would reach the
  // server's uncaughtException logger, which writes again and spins forever.
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});

  const rpc = createHostRpcChannel();
  const hostUpdateAdapter = createDesktopHostUpdateAdapter(rpc);
  let boundPort = 0;

  let stdinBuffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuffer += chunk;
    let newlineIndex = stdinBuffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = stdinBuffer.slice(0, newlineIndex).trim();
      stdinBuffer = stdinBuffer.slice(newlineIndex + 1);
      if (line) {
        try {
          rpc.handleMessage(JSON.parse(line));
        } catch {
          // Ignore malformed control frames.
        }
      }
      newlineIndex = stdinBuffer.indexOf('\n');
    }
  });

  const appDataDir = resolveAppDataDir();
  const gatewayDataDir = resolveGatewayDataDir(appDataDir);
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(gatewayDataDir, { recursive: true });

  const localStatePath = path.join(appDataDir, 'local-server.json');
  const saved = readLocalState(localStatePath);
  const storedPort = Number.isInteger(saved.desktopLocalPort) && saved.desktopLocalPort > 0 && saved.desktopLocalPort <= 65535
    ? saved.desktopLocalPort
    : null;
  const existingToken = typeof saved.desktopLocalClientToken === 'string'
    ? saved.desktopLocalClientToken.trim()
    : '';

  // Match Yuri desktop runtime env contract before loading the Effect v4 Gateway.
  process.env.YURI_HOST = LOOPBACK_HOST;
  process.env.YURI_RUNTIME = process.env.YURI_RUNTIME || 'desktop';
  process.env.YURI_API_ONLY = 'true';
  process.env.YURI_DATA_DIR = gatewayDataDir;
  process.env.YURI_OPENCODE_CWD = process.env.YURI_OPENCODE_CWD || os.homedir();
  process.env.YURI_DESKTOP_NOTIFY = 'true';
  process.env.YURI_SKIP_API_COMPRESSION = process.env.YURI_SKIP_API_COMPRESSION || 'true';
  process.env.NO_PROXY = process.env.NO_PROXY || 'localhost,127.0.0.1';
  process.env.no_proxy = process.env.no_proxy || 'localhost,127.0.0.1';

  const gatewayEntry = resolveGatewayEntry();
  const mod = await import(pathToFileURL(gatewayEntry).href);
  const startServer = typeof mod.startWebUiServer === 'function'
    ? mod.startWebUiServer
    : mod.startGatewayServer;
  if (typeof startServer !== 'function') {
    throw new Error(`Gateway entrypoint ${gatewayEntry} does not export startWebUiServer/startGatewayServer`);
  }

  const remoteHostsAdapter = createNshDesktopRemoteHostsAdapter({
    appDataDir,
    getSelfPort: () => boundPort,
    rpc,
  });

  let localClientToken = existingToken;
  const remoteDesktopAdapter = createNshDesktopRemoteDesktopAdapter({ rpc });

  const devMode =
    ['1', 'true', 'yes'].includes((process.env.YURI_DEV || '').trim().toLowerCase()) ||
    process.env.NODE_ENV === 'development';

  const handle = await startServer({
    port: storedPort ?? DEFAULT_DESKTOP_PORT,
    fallbackPorts: [DEFAULT_DESKTOP_PORT, 0],
    host: LOOPBACK_HOST,
    dataDir: gatewayDataDir,
    devMode,
    attachSignals: false,
    exitOnShutdown: false,
    apiOnly: true,
    remoteHostsAdapter,
    remoteDesktopAdapter,
    onDesktopNotification: (payload) => {
      emitEvent({ type: 'notification', payload });
    },
    sessionIndexDbPath: path.join(gatewayDataDir, 'session-index.sqlite'),
    messageQueueDbPath: path.join(gatewayDataDir, 'message-queue.sqlite'),
    transcriptCacheDbPath: path.join(gatewayDataDir, 'transcript-cache.sqlite'),
    hostUpdateAdapter,
  });

  const port = handle.getPort();
  boundPort = port;
  const url = `http://${LOOPBACK_HOST}:${port}`;
  const clientToken = typeof handle.ensureDesktopLocalClientToken === 'function'
    ? await handle.ensureDesktopLocalClientToken(existingToken)
    : existingToken;
  localClientToken = clientToken || '';

  writeLocalState(localStatePath, {
    ...saved,
    desktopLocalPort: port,
    desktopLocalClientToken: clientToken,
  });

  const runtimeKind = IS_BUN ? 'bun' : 'node';
  const nativeEngineMode = typeof handle.nativeEngineMode === 'function'
    ? String(handle.nativeEngineMode())
    : 'ts-fallback';
  let openCodeMode = typeof handle.config?.opencodeMode === 'string' && handle.config.opencodeMode
    ? handle.config.opencodeMode
    : typeof handle.isBuiltinOpenCode === 'function' && handle.isBuiltinOpenCode()
      ? 'builtin'
      : 'shared-service';
  let openCodeReady = typeof handle.supervisor?.isDefaultConnected === 'function'
    ? Boolean(handle.supervisor.isDefaultConnected())
    : typeof handle.isReady === 'function'
      ? Boolean(handle.isReady())
      : false;
  let openCodeRunning = openCodeReady;
  if (!handle.supervisor && typeof handle.isReady !== 'function') {
    try {
      const res = await fetch(`${url}/health`, {
        headers: clientToken ? { Authorization: `Bearer ${clientToken}` } : undefined,
      });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        if (body && typeof body === 'object') {
          if (typeof body.isOpenCodeReady === 'boolean' || typeof body.openCodeRunning === 'boolean') {
            openCodeReady = body.isOpenCodeReady === true || body.openCodeRunning === true;
            openCodeRunning = body.openCodeRunning === true;
          }
          if (typeof body.openCodeMode === 'string' && body.openCodeMode) {
            openCodeMode = body.openCodeMode;
          }
        }
      }
    } catch {
      // Best-effort initial health snapshot; UI/Rust can poll /health directly.
    }
  }

  emitEvent({
    type: 'ready',
    terminalAvailable: hasTerminalBackend(gatewayEntry),
    url,
    port,
    clientToken: clientToken || '',
    openCodeReady,
    openCodeRunning,
    runtimeKind,
    nativeEngineMode,
    openCodeMode,
  });

  // Gentle periodic GC hint on Bun so transient startup/burst allocations release promptly when idle.
  let gcTimer = null;
  if (IS_BUN && typeof globalThis.Bun?.gc === 'function') {
    const GC_HEAP_THRESHOLD_BYTES = 36 * 1024 * 1024;
    gcTimer = setInterval(() => {
      try {
        if (process.memoryUsage().heapUsed > GC_HEAP_THRESHOLD_BYTES) {
          globalThis.Bun.gc(false);
        }
      } catch {
        // Ignore GC hint failures.
      }
    }, 10_000);
    gcTimer.unref?.();
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (gcTimer !== null) {
      clearInterval(gcTimer);
      gcTimer = null;
    }
    remoteDesktopAdapter.stop();
    rpc.cancelAll();
    try {
      await handle.stop({ exitProcess: false, forceCloseConnections: true });
    } catch (err) {
      process.stderr.write(`[local-server] shutdown error: ${err?.message || err}\n`);
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => { void shutdown(); });
  process.on('SIGINT', () => { void shutdown(); });

  // Parent-death lifeline: Rust host keeps stdin open while alive; EOF triggers clean shutdown.
  process.stdin.resume();
  process.stdin.on('end', () => { void shutdown(); });
  process.stdin.on('close', () => { void shutdown(); });
}

function stripWindowsVerbatimPrefix(value) {
  if (/^\\\\\?\\unc\\/i.test(value)) {
    return `\\\\${value.slice(8)}`;
  }
  if (value.startsWith('\\\\?\\')) {
    return value.slice(4);
  }
  return value;
}

export function comparableEntryPath(value, platform = process.platform, resolvePath = path.resolve) {
  // Windows canonicalized paths carry a verbatim prefix (`\\?\F:\...`); Node 26 keeps
  // it in argv while `__filename` is plain, so strip it before comparing.
  const plain = stripWindowsVerbatimPrefix(resolvePath(stripWindowsVerbatimPrefix(value)));
  return platform === 'win32' ? plain.toLowerCase() : plain;
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return comparableEntryPath(fs.realpathSync(process.argv[1])) === comparableEntryPath(fs.realpathSync(__filename));
  } catch {
    return comparableEntryPath(process.argv[1]) === comparableEntryPath(__filename);
  }
}

if (isMainEntry() && process.argv[2] === '--install-opencode') {
  let stage = 'prepare';
  const progress = payload => {
    if (process.argv[3] === '--progress') process.stderr.write(`${EVENT_PREFIX}${JSON.stringify(payload)}\n`);
  };
  const onStage = next => {
    // Directory preparation and opening the partial download aren't installation steps.
    const visible = next !== 'write' || stage === 'extract' || stage === 'probe';
    if (next !== stage && visible) progress({ stage: next });
    stage = next;
  };
  installDesktopOpenCode(onStage, progress).then(binary => process.stdout.write(JSON.stringify(binary))).catch(error => {
    const code = error?.name === 'TimeoutError' ? 'ETIMEDOUT' : error?.code;
    const safeCode = ['EPERM', 'EACCES', 'EBUSY', 'ETIMEDOUT', 'ENOENT', 'ENOSPC'].includes(code) ? code : undefined;
    process.stdout.write(JSON.stringify({ stage, code: safeCode, attempts: error?.attempts }));
    process.exitCode = 1;
  });
} else if (isMainEntry()) {
  main().catch((err) => {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    emitEvent({ type: 'error', message });
    process.stderr.write(`[local-server] fatal: ${message}\n`);
    process.exit(1);
  });
}
