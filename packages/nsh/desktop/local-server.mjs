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

function isSelfLoopbackUrl(rawUrl, selfPort) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || !selfPort) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
      return false;
    }
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    return port === selfPort;
  } catch {
    return false;
  }
}

function createHostRpcChannel() {
  let seq = 0;
  const pending = new Map();
  const activeStreams = new Map();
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
    if (msg.type === 'relayStreamChunk' && typeof msg.id === 'string') {
      const stream = activeStreams.get(msg.id);
      if (stream && typeof msg.chunk === 'string' && msg.chunk.length > 0) {
        try {
          stream.onChunk(Buffer.from(msg.chunk, 'base64'));
        } catch {
          // Ignore enqueue after close.
        }
      }
      return;
    }
    if (msg.type === 'relayStreamEnd' && typeof msg.id === 'string') {
      const stream = activeStreams.get(msg.id);
      if (stream) {
        activeStreams.delete(msg.id);
        stream.onEnd();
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

  const openStream = async (method, payload, signal, timeoutMs = 15_000) => {
    const id = `rstream-${++seq}-${Date.now()}`;
    let closed = false;
    let streamController = null;
    const buffered = [];
    let ended = false;

    const closeRemote = () => {
      if (closed) return;
      closed = true;
      activeStreams.delete(id);
      emitEvent({ type: 'rpc', id, streamId: id, method: 'relayStreamClose' });
    };

    const onAbort = () => {
      closeRemote();
      if (streamController) {
        try {
          streamController.close();
        } catch {
          // Ignore already closed controller.
        }
        streamController = null;
      }
    };

    activeStreams.set(id, {
      onChunk(bytes) {
        if (closed) return;
        if (streamController) {
          streamController.enqueue(new Uint8Array(bytes));
        } else {
          buffered.push(new Uint8Array(bytes));
        }
      },
      onEnd() {
        ended = true;
        if (streamController) {
          try {
            streamController.close();
          } catch {
            // Ignore already closed controller.
          }
          streamController = null;
        }
      },
    });

    if (signal?.aborted) {
      closeRemote();
      signal.throwIfAborted();
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 503 }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        emitEvent({ type: 'rpc', id, method, ...payload });
      });

      const status = typeof result.status === 'number' ? result.status : 503;
      const contentType = typeof result.contentType === 'string' && result.contentType ? result.contentType : 'text/event-stream';
      if (status < 200 || status >= 300) {
        closeRemote();
        signal?.removeEventListener('abort', onAbort);
        return new Response(null, { status, headers: { 'content-type': contentType } });
      }

      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          for (const chunk of buffered.splice(0)) {
            controller.enqueue(chunk);
          }
          if (ended || closed) {
            try {
              controller.close();
            } catch {
              // Ignore already closed controller.
            }
            streamController = null;
          }
        },
        cancel() {
          signal?.removeEventListener('abort', onAbort);
          closeRemote();
        },
      });
      return new Response(body, {
        status,
        headers: {
          'content-type': contentType,
          'cache-control': 'no-store',
        },
      });
    } catch (err) {
      signal?.removeEventListener('abort', onAbort);
      closeRemote();
      throw err;
    }
  };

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
    for (const [id, stream] of activeStreams) {
      activeStreams.delete(id);
      stream.onEnd();
    }
  };

  return {
    handleMessage,
    call,
    openStream,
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

export function createNshDesktopRemoteHostsAdapter({ appDataDir, getSelfPort, rpc }) {
  const sshHostsPath = path.join(appDataDir, 'ssh-hosts.json');
  const connectionsPath = path.join(appDataDir, 'connections.json');
  const jsonFileCache = new Map();

  const readJsonCached = (filePath) => {
    try {
      const stat = fs.statSync(filePath);
      const cached = jsonFileCache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.data;
      }
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      jsonFileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
      return data;
    } catch {
      jsonFileCache.delete(filePath);
      return null;
    }
  };

  const readSshHosts = () => {
    const data = readJsonCached(sshHostsPath);
    return Array.isArray(data?.hosts) ? data.hosts.filter((h) => h && typeof h === 'object' && typeof h.id === 'string' && h.id.trim()) : [];
  };

  const readConnections = () => {
    const data = readJsonCached(connectionsPath);
    const list = Array.isArray(data?.connections) ? data.connections : [];
    const selfPort = getSelfPort();
    return list.filter((conn) => {
      if (!conn || typeof conn !== 'object') return false;
      const id = typeof conn.id === 'string' ? conn.id.trim() : '';
      if (!id || id === 'local') return false;
      if (typeof conn.sshHostId === 'string' && conn.sshHostId.trim()) return false;
      if (conn.relay != null) return typeof conn.relay === 'object';
      const url = typeof conn.url === 'string' ? conn.url.trim() : '';
      if (!/^https?:\/\//i.test(url)) return false;
      if (isSelfLoopbackUrl(url, selfPort)) return false;
      return true;
    });
  };

  return {
    subscribe: rpc.subscribeHostsChanged,
    async listHosts() {
      const hosts = [];
      const seen = new Set();
      for (const ssh of readSshHosts()) {
        const id = ssh.id.trim();
        if (seen.has(id)) continue;
        seen.add(id);
        hosts.push({
          id,
          name: (typeof ssh.label === 'string' && ssh.label.trim()) || (typeof ssh.host === 'string' && ssh.host.trim()) || id,
          source: 'ssh',
          host: typeof ssh.host === 'string' ? ssh.host : '',
          ...(typeof ssh.user === 'string' && ssh.user ? { user: ssh.user } : {}),
          ...(typeof ssh.port === 'number' ? { port: ssh.port } : {}),
          ...(typeof ssh.remotePort === 'number' ? { remotePort: ssh.remotePort } : {}),
          ...(typeof ssh.identityFile === 'string' && ssh.identityFile ? { identityFile: ssh.identityFile } : {}),
          ...(typeof ssh.proxyJump === 'string' && ssh.proxyJump ? { proxyJump: ssh.proxyJump } : {}),
        });
      }
      for (const conn of readConnections()) {
        const id = conn.id.trim();
        if (seen.has(id)) continue;
        seen.add(id);
        if (conn.relay) {
          hosts.push({ id, name: (typeof conn.label === 'string' && conn.label.trim()) || id, source: 'relay',
            revision: JSON.stringify([conn.relay.serverId, conn.transportId, conn.authorizationId]) });
          continue;
        }
        hosts.push({
          id,
          name: (typeof conn.label === 'string' && conn.label.trim()) || conn.url.trim(),
          source: 'direct',
          baseUrl: conn.url.trim(),
          ...(typeof conn.token === 'string' && conn.token.trim() ? { token: conn.token.trim() } : {}),
        });
      }
      return hosts;
    },
    async prepareHost(hostId) {
      const id = typeof hostId === 'string' ? hostId.trim() : '';
      if (!id) throw Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 404 });
      const sshHost = readSshHosts().find((entry) => entry.id.trim() === id);
      if (sshHost) {
        const result = await rpc.call('prepareSshHost', { hostId: id }, 30_000);
        const baseUrl = typeof result?.baseUrl === 'string' ? result.baseUrl.trim() : '';
        if (!baseUrl) {
          throw Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 503 });
        }
        const token = typeof result?.token === 'string' ? result.token.trim() : '';
        return { baseUrl, ...(token ? { token } : {}) };
      }
      const direct = readConnections().find((entry) => entry.id.trim() === id);
      if (direct?.relay) {
        // The virtual origin is never dialled. Rust resolves the saved pairing on every request.
        const baseUrl = 'https://relay.invalid';
        const { transportId, authorizationId, relay: { serverId } } = direct;
        return { baseUrl, dial() { throw new Error('relay_task_http_only'); }, async fetch(target, init) {
          const request = new Request(target, init);
          const url = new URL(request.url);
          if (url.origin !== baseUrl || !url.pathname.startsWith('/api/') || !serverId) throw new Error('invalid_relay_target');
          if (request.method === 'GET' && (url.pathname === '/api/event' || url.pathname === '/api/yuri/events') && typeof rpc.openStream === 'function') {
            return rpc.openStream('relayStreamOpen', {
              hostId: id, serverId, transportId, authorizationId, path: url.pathname + url.search, verb: 'GET',
            }, request.signal, 15_000);
          }
          const body = request.body ? Buffer.from(await request.arrayBuffer()).toString('base64') : null;
          const headers = {};
          for (const name of ['x-yuri-mime', 'x-yuri-content-length', 'x-yuri-sha256', 'x-yuri-filename', 'x-yuri-message-projection']) {
            const value = request.headers.get(name);
            if (value) headers[name] = value;
          }
          request.signal.throwIfAborted();
          const generating = request.method === 'POST' && /^\/api\/session\/[^/]+\/generate$/.test(url.pathname);
          const result = await rpc.call('relayRequest', {
            hostId: id, serverId, transportId, authorizationId, path: url.pathname + url.search,
            verb: request.method, contentType: request.headers.get('content-type'), body,
            ...(Object.keys(headers).length ? { headers } : {}),
          }, generating ? null : request.method === 'GET' ? 15_000 : 300_000);
          request.signal.throwIfAborted();
          return new Response(result.body ? Buffer.from(result.body, 'base64') : null, {
            status: result.status, headers: { 'content-type': result.contentType || 'application/json' },
          });
        } };
      }
      if (direct) {
        const token = typeof direct.token === 'string' ? direct.token.trim() : '';
        return { baseUrl: direct.url.trim(), ...(token ? { token } : {}) };
      }
      throw Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 404 });
    },
  };
}

function formatSshDestination(ssh) {
  const host = typeof ssh?.host === 'string' ? ssh.host.trim() : '';
  if (!host) return undefined;
  const user = typeof ssh?.user === 'string' ? ssh.user.trim() : '';
  return user ? `${user}@${host}` : host;
}

export function createNshDesktopRemoteConnectionsAdapter({
  appDataDir,
  getLocalHost,
  rpc,
  fetchImpl = fetch,
}) {
  const sshHostsPath = path.join(appDataDir, 'ssh-hosts.json');
  const work = new Map();

  const readSshHosts = () => {
    const data = readJsonSafe(sshHostsPath);
    return Array.isArray(data?.hosts)
      ? data.hosts.filter((h) => h && typeof h === 'object' && typeof h.id === 'string' && h.id.trim())
      : [];
  };

  const snapshot = (ssh) => {
    const id = ssh.id.trim();
    const job = work.get(id);
    const nickname = typeof ssh.label === 'string' && ssh.label.trim() ? ssh.label.trim() : undefined;
    const destination = formatSshDestination(ssh);
    return {
      id,
      phase: job?.phase ?? 'idle',
      running: job?.running === true,
      ...(nickname ? { nickname } : {}),
      ...(destination ? { destination } : {}),
      ...(job?.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job?.sync ? { sync: job.sync } : {}),
      warnings: job?.warnings ? [...job.warnings] : [],
      ...(job?.error ? { error: job.error } : {}),
    };
  };

  const requestHost = async (host, route, body) => {
    const response = await fetchImpl(new URL(route, host.apiUrl), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${host.clientToken}`,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw Object.assign(new Error('host_operation_failed'), {
        code: 'host_operation_failed',
        status: response.status,
      });
    }
    return response.json();
  };

  const resolveRemoteSshHost = async (id) => {
    const ssh = readSshHosts().find((entry) => entry.id.trim() === id);
    if (!ssh) {
      throw Object.assign(new Error('instance_not_found'), {
        code: 'instance_not_found',
        status: 404,
      });
    }
    const result = await rpc.call('prepareSshHost', { hostId: id }, 30_000);
    const apiUrl = typeof result?.baseUrl === 'string' ? result.baseUrl.trim() : '';
    const clientToken = typeof result?.token === 'string' ? result.token.trim() : '';
    if (!apiUrl || !clientToken) {
      throw Object.assign(new Error('instance_not_ready'), {
        code: 'instance_not_ready',
        status: 503,
      });
    }
    return { apiUrl, clientToken };
  };

  return {
    async list() {
      const seen = new Set();
      const instances = [];
      for (const ssh of readSshHosts()) {
        const id = ssh.id.trim();
        if (seen.has(id)) continue;
        seen.add(id);
        instances.push(snapshot(ssh));
      }
      return { instances };
    },
    async setup(input = {}) {
      const id = typeof input?.id === 'string' ? input.id.trim() : '';
      if (!id) {
        throw Object.assign(new Error('ssh_provisioning_unsupported'), {
          code: 'unsupported',
          status: 501,
          reason: 'NSH desktop does not support automated SSH host creation or provisioning via local RPC; add the SSH host in Settings -> Remote Instances first.',
        });
      }
      const ssh = readSshHosts().find((entry) => entry.id.trim() === id);
      if (!ssh) {
        throw Object.assign(new Error('instance_not_found'), {
          code: 'instance_not_found',
          status: 404,
        });
      }
      if (work.get(id)?.running) return snapshot(ssh);
      const job = { running: true, phase: 'connecting', warnings: [] };
      work.set(id, job);
      void (async () => {
        try {
          const result = await rpc.call('prepareSshHost', { hostId: id }, 30_000);
          const baseUrl = typeof result?.baseUrl === 'string' ? result.baseUrl.trim() : '';
          if (!baseUrl) {
            throw Object.assign(new Error('host_unavailable'), { code: 'host_unavailable', status: 503 });
          }
          job.phase = 'ready';
          const localHost = typeof getLocalHost === 'function' ? getLocalHost() : null;
          if (!localHost?.apiUrl || !localHost?.clientToken) {
            job.sync = 'not_started';
            job.warnings.push('config_sync_local_unavailable');
            return;
          }
          try {
            const inspected = await requestHost(
              localHost,
              `/api/yuri/config-sync/remote/${encodeURIComponent(id)}/inspect`,
              { direction: 'push', instanceId: `ssh:${id}` },
            );
            const inv = inspected?.sourceInventory && typeof inspected.sourceInventory === 'object'
              ? inspected.sourceInventory
              : {};
            const files = Array.isArray(inv.files)
              ? inv.files.map((item) => (typeof item?.path === 'string' ? item.path : '')).filter(Boolean)
              : [];
            const directories = Array.isArray(inv.directories)
              ? inv.directories.map((item) => (typeof item?.path === 'string' ? item.path : '')).filter(Boolean)
              : [];
            const agentsRoot = Boolean(inv.agentsRoot);
            const hasMagpie = Boolean(inv.magpie);
            const hasCreds = Boolean(inv.providerCredentials);
            if (files.length === 0 && directories.length === 0 && !agentsRoot && !hasMagpie && !hasCreds) {
              job.sync = 'skipped';
            } else {
              await requestHost(
                localHost,
                `/api/yuri/config-sync/remote/${encodeURIComponent(id)}/apply`,
                {
                  direction: 'push',
                  instanceId: `ssh:${id}`,
                  selections: {
                    files,
                    directories,
                    agentsRoot,
                    providerCredentials: !hasMagpie && hasCreds,
                    magpie: hasMagpie,
                  },
                },
              );
              job.sync = 'complete';
            }
          } catch (syncErr) {
            job.sync = 'failed';
            const syncCode = typeof syncErr?.code === 'string' && syncErr.code ? syncErr.code : 'config_sync_failed';
            job.warnings.push(syncCode);
          }
        } catch (err) {
          job.phase = 'error';
          job.error = 'ssh_connection_failed';
          if (typeof err?.code === 'string' && err.code) {
            job.errorCode = err.code;
          }
        } finally {
          job.running = false;
        }
      })();
      return snapshot(ssh);
    },
    async pair(input = {}) {
      const id = typeof input?.id === 'string' ? input.id.trim() : '';
      let host;
      if (id) {
        host = await resolveRemoteSshHost(id);
      } else {
        host = typeof getLocalHost === 'function' ? getLocalHost() : null;
        if (!host?.apiUrl || !host?.clientToken) {
          throw Object.assign(new Error('host_unavailable'), {
            code: 'host_unavailable',
            status: 503,
          });
        }
      }
      const relayUrl = typeof input?.relayUrl === 'string' && input.relayUrl.trim() ? input.relayUrl.trim() : undefined;
      const label = typeof input?.label === 'string' && input.label.trim() ? input.label.trim() : undefined;
      const result = await requestHost(host, '/api/client-auth/pairing/sessions', {
        includeRelay: true,
        includeDirect: false,
        ...(relayUrl ? { relayUrl } : {}),
        ...(label ? { label } : {}),
      });
      const pairing = result?.pairing;
      const server = result?.server;
      if (
        !pairing?.id ||
        !pairing.secret ||
        !pairing.expiresAt ||
        !Array.isArray(server?.candidates) ||
        !server.candidates.some((row) => row?.type === 'relay')
      ) {
        throw Object.assign(new Error('pairing_unavailable'), {
          code: 'pairing_unavailable',
          status: 503,
        });
      }
      const payload = {
        v: 2,
        pairingId: pairing.id,
        secret: pairing.secret,
        label: server.label,
        fingerprint: pairing.fingerprint,
        expiresAt: pairing.expiresAt,
        candidates: server.candidates,
      };
      return {
        url: `yuri://connect?v=2&p=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`,
        expiresAt: pairing.expiresAt,
        fingerprint: pairing.fingerprint,
      };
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
  const remoteConnectionsAdapter = createNshDesktopRemoteConnectionsAdapter({
    appDataDir,
    getLocalHost: () => {
      const port = boundPort;
      if (!port || !localClientToken) return null;
      return {
        apiUrl: `http://${LOOPBACK_HOST}:${port}`,
        clientToken: localClientToken,
      };
    },
    rpc,
  });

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
    remoteConnectionsAdapter,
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
