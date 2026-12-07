import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(THIS_DIR, '..');
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, '../..');
export const LEGACY_RELAY_ROOT = path.resolve(REPO_ROOT, 'packages/relay-server');

const EXE = process.platform === 'win32' ? '.exe' : '';
const activeChildren = new Set();

const cleanupAllChildren = () => {
  for (const child of activeChildren) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore already exited child
    }
  }
  activeChildren.clear();
};

process.once('exit', cleanupAllChildren);

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const eventually = async (check, { timeoutMs = 5_000, intervalMs = 10, message = 'Condition timed out' } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(intervalMs);
  }
  if (await check()) return;
  throw new Error(message);
};

export const allocateFreePort = (host = '127.0.0.1') => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.unref();
  server.once('error', reject);
  server.listen(0, host, () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    server.close((closeError) => {
      if (closeError) return reject(closeError);
      resolve(port);
    });
  });
});

export const createTempDir = (prefix = 'yuri-relay-native-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

export const resolveNativeBinary = (name) => {
  const envKey = name === 'yuri-push-relay'
    ? 'YURI_PUSH_RELAY_NATIVE_BIN'
    : 'YURI_RELAY_NATIVE_BIN';
  const envOverride = process.env[envKey];
  const candidates = [
    ...(envOverride ? [path.resolve(envOverride)] : []),
    path.join(PACKAGE_ROOT, 'target', 'release', `${name}${EXE}`),
    path.join(PACKAGE_ROOT, 'target', 'debug', `${name}${EXE}`),
    path.join(REPO_ROOT, 'target', 'release', `${name}${EXE}`),
    path.join(REPO_ROOT, 'target', 'debug', `${name}${EXE}`),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
};

export const requireNativeBinary = (name) => {
  const resolved = resolveNativeBinary(name);
  if (!resolved) {
    throw new Error(
      `Native binary "${name}" not found. Build it first with: cargo build --release --manifest-path packages/relay-native/Cargo.toml -p yuri-relay-server`,
    );
  }
  return resolved;
};

export const resolveWasmPath = () => {
  const candidates = [
    path.join(PACKAGE_ROOT, 'worker', 'wasm', 'yuri_relay_wasm.wasm'),
    path.join(PACKAGE_ROOT, 'target', 'wasm32-unknown-unknown', 'release', 'yuri_relay_wasm.wasm'),
    path.join(PACKAGE_ROOT, 'target', 'wasm32-unknown-unknown', 'debug', 'yuri_relay_wasm.wasm'),
    path.join(REPO_ROOT, 'target', 'wasm32-unknown-unknown', 'release', 'yuri_relay_wasm.wasm'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
};

export const requireWasmPath = () => {
  const resolved = resolveWasmPath();
  if (!resolved) {
    throw new Error(
      'WASM binary "yuri_relay_wasm.wasm" not found. Build it first with: bun run --cwd packages/relay-native build:wasm',
    );
  }
  return resolved;
};

export const runCliSync = (binary, args = [], { env = {}, timeoutMs = 10_000 } = {}) => {
  const mergedEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(mergedEnv)) {
    if (value === undefined) delete mergedEnv[key];
  }
  return spawnSync(binary, args, {
    encoding: 'utf8',
    env: mergedEnv,
    timeout: timeoutMs,
  });
};

const stripRelayEnv = (baseEnv) => {
  const clean = { ...baseEnv };
  for (const key of Object.keys(clean)) {
    if (key.startsWith('YURI_RELAY_SERVER_') || key.startsWith('YURI_PUSH_RELAY_')) {
      delete clean[key];
    }
  }
  return clean;
};

export const spawnRelayProcess = async ({
  binary,
  args = [],
  env = {},
  host = '127.0.0.1',
  port = 0,
  useDefaultFlags = true,
  readyTimeoutMs = 10_000,
  inheritRelayEnv = false,
} = {}) => {
  const effectivePort = port === 0 ? await allocateFreePort(host) : port;
  const resolvedArgs = useDefaultFlags
    ? ['--host', host, '--port', String(effectivePort), '--json', ...args]
    : [...args];

  const mergedEnv = {
    ...(inheritRelayEnv ? process.env : stripRelayEnv(process.env)),
    ...env,
  };
  for (const [key, value] of Object.entries(mergedEnv)) {
    if (value === undefined) delete mergedEnv[key];
  }

  const child = spawn(binary, resolvedArgs, {
    env: mergedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeChildren.add(child);

  let stdoutAll = '';
  let stderrAll = '';
  let exited = false;
  let exitCode = null;
  let exitSignal = null;

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      activeChildren.delete(child);
      resolve({ code, signal });
    });
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrAll += chunk;
  });

  const stop = async () => {
    if (exited) return { code: exitCode, signal: exitSignal };
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const graceful = await Promise.race([
      exitPromise.then(() => true),
      wait(3_000).then(() => false),
    ]);
    if (!graceful && !exited) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      await Promise.race([exitPromise, wait(2_000)]);
    }
    return { code: exitCode, signal: exitSignal };
  };

  let startupLine;
  try {
    startupLine = await new Promise((resolve, reject) => {
      let buffer = '';
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.off('error', onError);
        child.off('exit', onEarlyExit);
        fn(value);
      };
      const timer = setTimeout(() => {
        finish(
          reject,
          new Error(
            `Timed out waiting for --json startup line from ${path.basename(binary)} (${readyTimeoutMs}ms).\nstdout: ${stdoutAll}\nstderr: ${stderrAll}`,
          ),
        );
      }, readyTimeoutMs);

      const onData = (chunk) => {
        const text = chunk.toString('utf8');
        stdoutAll += text;
        buffer += text;
        const newline = buffer.indexOf('\n');
        if (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          finish(resolve, line);
        }
      };

      const onError = (error) => finish(reject, error);
      const onEarlyExit = (code, signal) => {
        const trimmed = buffer.trim();
        if (trimmed) {
          finish(resolve, trimmed);
          return;
        }
        finish(
          reject,
          new Error(
            `${path.basename(binary)} exited before startup (code=${code}, signal=${signal}).\nstdout: ${stdoutAll}\nstderr: ${stderrAll}`,
          ),
        );
      };

      child.stdout.on('data', onData);
      child.once('error', onError);
      child.once('exit', onEarlyExit);
    });
  } catch (error) {
    await stop();
    throw error;
  }

  let startupJson;
  try {
    startupJson = JSON.parse(startupLine);
  } catch {
    await stop();
    throw new Error(
      `Expected JSON startup line from ${path.basename(binary)}, got: ${JSON.stringify(startupLine)}\nstderr: ${stderrAll}`,
    );
  }

  if (startupJson.status !== 'ok') {
    await stop();
    throw new Error(
      `${path.basename(binary)} failed to start: ${JSON.stringify(startupJson)}\nstderr: ${stderrAll}`,
    );
  }

  const parsedUrl = startupJson.url ? new URL(startupJson.url) : null;
  const boundPort = Number(startupJson.port || parsedUrl?.port || 0);
  if (!Number.isInteger(boundPort) || boundPort <= 0) {
    await stop();
    throw new Error(`Invalid startup port in JSON output: ${JSON.stringify(startupJson)}`);
  }

  const boundHost = startupJson.host || parsedUrl?.hostname || host;
  const hostForUrl = net.isIP(boundHost) === 6 ? `[${boundHost}]` : boundHost;
  const wsPath = startupJson.path || (parsedUrl?.protocol?.startsWith('ws') ? parsedUrl.pathname : '/ws');
  const httpBaseUrl = `http://${hostForUrl}:${boundPort}`;
  const wsUrl = startupJson.url && startupJson.url.startsWith('ws')
    ? startupJson.url
    : `ws://${hostForUrl}:${boundPort}${wsPath}`;

  return {
    child,
    pid: child.pid,
    port: boundPort,
    host: boundHost,
    path: wsPath,
    url: startupJson.url,
    wsUrl,
    httpBaseUrl,
    startupJson,
    get stdout() {
      return stdoutAll;
    },
    get stderr() {
      return stderrAll;
    },
    get exited() {
      return exited;
    },
    exitPromise,
    stop,
  };
};

export const createIdentity = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
  const pk = Buffer.from(canonical, 'utf8').toString('base64url');
  const serverId = crypto.createHash('sha256').update(canonical, 'utf8').digest('base64url');
  let lastTimestamp = 0;

  const nextTs = () => {
    const ts = Math.max(Date.now(), lastTimestamp + 1);
    lastTimestamp = ts;
    return ts;
  };

  const sign = (message) => crypto
    .sign('SHA256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');

  const auth = (role, connectionId, overrides = {}) => {
    const ts = overrides.ts ?? nextTs();
    const effectiveRole = overrides.signRole ?? role;
    const effectiveConnId = overrides.signConnectionId ?? connectionId ?? '';
    const effectiveServerId = overrides.signServerId ?? serverId;
    const sig = overrides.sig ?? sign(`${ts}.${effectiveServerId}.${effectiveRole}.${effectiveConnId}`);
    return {
      ts: String(ts),
      sig,
      pk: overrides.pk ?? pk,
    };
  };

  const params = (role, connectionId, overrides = {}) => {
    const base = {
      v: overrides.v ?? '1',
      role,
      serverId: overrides.serverId ?? serverId,
    };
    if (connectionId) base.connectionId = connectionId;
    if (role !== 'client') {
      Object.assign(base, auth(role, connectionId, overrides));
    } else if (overrides.grant !== undefined) {
      base.grant = overrides.grant;
    }
    return base;
  };

  return {
    privateKey,
    publicKey,
    jwk,
    publicJwk,
    canonical,
    pk,
    serverId,
    nextTs,
    sign,
    auth,
    params,
  };
};

export const buildWsRoute = (baseWsUrl, params) => {
  const search = params instanceof URLSearchParams ? params : new URLSearchParams(params);
  return `${baseWsUrl}?${search.toString()}`;
};

export const createWsTracker = () => {
  const sockets = [];

  const attachListeners = (socket) => {
    socket.messages = [];
    socket.closeEvent = null;
    socket.pongs = [];
    socket.unexpectedStatus = null;
    socket.on('message', (data, isBinary) => {
      socket.messages.push([Buffer.from(data), Boolean(isBinary)]);
    });
    socket.on('close', (code, reasonBuffer) => {
      socket.closeEvent = {
        code,
        reason: Buffer.isBuffer(reasonBuffer) ? reasonBuffer.toString('utf8') : String(reasonBuffer ?? ''),
      };
    });
    socket.on('pong', (data) => {
      socket.pongs.push(Buffer.from(data));
    });
    socket.on('unexpected-response', (_req, res) => {
      socket.unexpectedStatus = res.statusCode;
    });
    socket.on('error', () => {});
  };

  const open = async (url, { headers, timeoutMs = 5_000 } = {}) => {
    const socket = new WebSocket(url, { headers });
    attachListeners(socket);
    sockets.push(socket);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error(`Timed out opening WebSocket to ${url}`));
      }, timeoutMs);
      const done = (fn, value) => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('close', onClose);
        fn(value);
      };
      const onOpen = () => done(resolve);
      const onError = (error) => done(reject, error);
      const onClose = (code, reason) => done(
        reject,
        new Error(`WebSocket closed before open (code=${code}, reason=${reason?.toString?.() ?? ''})`),
      );
      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
    return socket;
  };

  const waitClose = async (socket, timeoutMs = 5_000) => {
    if (socket.closeEvent) return socket.closeEvent.code;
    await eventually(
      () => socket.closeEvent !== null || socket.unexpectedStatus !== null,
      { timeoutMs, intervalMs: 5, message: 'Timed out waiting for WebSocket close' },
    );
    if (socket.closeEvent) return socket.closeEvent.code;
    throw new Error(`Expected WebSocket close frame, got HTTP ${socket.unexpectedStatus}`);
  };

  const openExpectClose = async (url, { headers, timeoutMs = 5_000 } = {}) => {
    const socket = new WebSocket(url, { headers });
    attachListeners(socket);
    sockets.push(socket);
    return waitClose(socket, timeoutMs);
  };

  const nextMessage = async (socket, timeoutMs = 5_000) => {
    if (socket.messages.length > 0) return socket.messages.shift();
    await eventually(
      () => socket.messages.length > 0 || socket.closeEvent !== null,
      { timeoutMs, intervalMs: 5, message: 'Timed out waiting for WebSocket message' },
    );
    if (socket.messages.length > 0) return socket.messages.shift();
    throw new Error(`WebSocket closed (code=${socket.closeEvent?.code}) before expected message arrived`);
  };

  const nextJson = async (socket, timeoutMs = 5_000) => {
    const [payload] = await nextMessage(socket, timeoutMs);
    return JSON.parse(payload.toString('utf8'));
  };

  const waitPong = async (socket, timeoutMs = 5_000) => {
    if (socket.pongs.length > 0) return socket.pongs.shift();
    await eventually(
      () => socket.pongs.length > 0,
      { timeoutMs, intervalMs: 5, message: 'Timed out waiting for WebSocket pong' },
    );
    return socket.pongs.shift();
  };

  const closeAll = async () => {
    for (const socket of sockets.splice(0)) {
      try {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.terminate();
        }
      } catch {
        // ignore
      }
    }
  };

  return {
    sockets,
    open,
    openExpectClose,
    nextMessage,
    nextJson,
    waitClose,
    waitPong,
    closeAll,
  };
};

export const httpRequest = (baseUrl, pathname, { method = 'GET', body, headers = {}, timeoutMs = 5_000 } = {}) => new Promise((resolve, reject) => {
  const target = new URL(pathname, baseUrl);
  const payload = body === undefined
    ? undefined
    : Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

  const req = http.request({
    hostname: target.hostname,
    port: target.port,
    path: `${target.pathname}${target.search}`,
    method,
    headers: {
      ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      ...headers,
    },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // non-JSON response
      }
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: text,
        json,
      });
    });
  });

  req.setTimeout(timeoutMs, () => {
    req.destroy(new Error(`HTTP request timed out: ${method} ${target.href}`));
  });
  req.on('error', reject);
  req.end(payload);
});

export const hexToken = (seed) => crypto.createHash('sha256').update(String(seed)).digest('hex');

export const createApnsKeyPair = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const p8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { privateKey, publicKey, p8 };
};

export const verifyApnsJwt = (authHeader, publicKey) => {
  if (typeof authHeader !== 'string') {
    return { valid: false, reason: 'missing authorization header' };
  }
  const match = /^bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(authHeader.trim());
  if (!match) {
    return { valid: false, reason: `malformed bearer jwt: ${authHeader}` };
  }
  const [, headerB64, claimsB64, sigB64] = match;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(claimsB64, 'base64url').toString('utf8'));
  const valid = crypto.verify(
    'sha256',
    Buffer.from(`${headerB64}.${claimsB64}`, 'utf8'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(sigB64, 'base64url'),
  );
  return { valid, header, claims };
};

export const buildRegisterBody = (id, token, extra = {}) => {
  const ts = extra.ts ?? id.nextTs();
  const platform = extra.platform ?? 'ios';
  const publicKeyJwk = extra.publicKeyJwk ?? id.publicJwk;
  const bundleId = extra.bundleId;
  let message = `${ts}.${token}.${platform}`;
  if (bundleId !== undefined) message += `.${bundleId}`;
  const sig = extra.sig ?? id.sign(message);
  return {
    token,
    platform,
    publicKeyJwk,
    ts,
    sig,
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...extra.rest,
  };
};

export const buildLiveRegisterBody = (id, token, extra = {}) => {
  const ts = extra.ts ?? id.nextTs();
  const platform = extra.platform ?? 'ios';
  const kind = extra.kind ?? 'liveactivity';
  const publicKeyJwk = extra.publicKeyJwk ?? id.publicJwk;
  const bundleId = extra.bundleId;
  let message = `${ts}.${token}.${platform}.${kind}`;
  if (bundleId !== undefined) message += `.${bundleId}`;
  const sig = extra.sig ?? id.sign(message);
  return {
    token,
    platform,
    kind,
    publicKeyJwk,
    ts,
    sig,
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...extra.rest,
  };
};

export const buildUnregisterLiveBody = (id, token, extra = {}) => {
  const ts = extra.ts ?? id.nextTs();
  const platform = extra.platform ?? 'ios';
  const kind = extra.kind ?? 'liveactivity';
  const publicKeyJwk = extra.publicKeyJwk ?? id.publicJwk;
  const sig = extra.sig ?? id.sign(`${ts}.${token}.${platform}.${kind}`);
  return {
    token,
    platform,
    kind,
    publicKeyJwk,
    ts,
    sig,
    ...extra.rest,
  };
};

export const buildSendBody = (id, tokens, extra = {}) => {
  const title = extra.title ?? 'Agent response is ready';
  const ts = extra.ts ?? id.nextTs();
  const sig = extra.sig ?? id.sign(`${ts}.${[...tokens].sort().join(',')}.${title}`);
  return {
    tokens,
    title,
    body: extra.body ?? 'session',
    ...(extra.badge !== undefined ? { badge: extra.badge } : {}),
    ...(extra.collapseId !== undefined ? { collapseId: extra.collapseId } : {}),
    ...(extra.env !== undefined ? { env: extra.env } : {}),
    ...(extra.data !== undefined ? { data: extra.data } : {}),
    publicKeyJwk: extra.publicKeyJwk ?? id.publicJwk,
    ts,
    sig,
    ...extra.rest,
  };
};

export const buildLiveActivityBody = (id, tokens, extra = {}) => {
  const event = extra.event ?? 'update';
  const contentState = extra.contentState ?? {
    status: extra.status ?? 'working',
    eventVersion: extra.eventVersion ?? 1,
    updatedAt: extra.updatedAt ?? 1_700_000_000_000,
    ...(extra.endedAt !== undefined || event === 'end' ? { endedAt: extra.endedAt ?? 1_700_000_000_001 } : {}),
    ...(extra.title !== undefined ? { title: extra.title } : {}),
    ...(extra.workingCount !== undefined ? { workingCount: extra.workingCount } : {}),
    ...(extra.items !== undefined ? { items: extra.items } : {}),
  };
  const ts = extra.ts ?? id.nextTs();
  const dismissalDate = extra.dismissalDate;
  const staleDate = extra.staleDate;
  let message = `${ts}.${[...tokens].sort().join(',')}.${event}.${contentState.status}.${contentState.eventVersion}.${contentState.updatedAt}.${contentState.endedAt ?? ''}.${dismissalDate ?? ''}.${staleDate ?? ''}`;
  if (contentState.title !== undefined || contentState.workingCount !== undefined || contentState.items !== undefined) {
    message += `.${contentState.title ?? ''}.${contentState.workingCount ?? ''}.${JSON.stringify(contentState.items ?? [])}`;
  }
  const sig = extra.sig ?? id.sign(message);
  return {
    tokens,
    event,
    contentState,
    ...(dismissalDate !== undefined ? { dismissalDate } : {}),
    ...(staleDate !== undefined ? { staleDate } : {}),
    ...(extra.env !== undefined ? { env: extra.env } : {}),
    publicKeyJwk: extra.publicKeyJwk ?? id.publicJwk,
    ts,
    sig,
    ...extra.rest,
  };
};

export const startMockApnsServer = async (responder) => {
  const requests = [];
  let handler = responder ?? (() => ({ status: 200, body: {} }));

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(rawBody);
      } catch {
        // non-JSON
      }
      const url = req.url ?? '/';
      const match = /^\/3\/device\/([^/?#]+)/.exec(url);
      const record = {
        method: req.method,
        url,
        token: match ? match[1] : null,
        headers: { ...req.headers },
        rawBody,
        json,
      };
      requests.push(record);
      const outcome = handler(record) ?? { status: 200, body: {} };
      const status = outcome.status ?? 200;
      const bodyStr = outcome.body === undefined
        ? ''
        : typeof outcome.body === 'string'
          ? outcome.body
          : JSON.stringify(outcome.body);
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(outcome.headers ?? {}),
      });
      res.end(bodyStr);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const endpoint = `http://127.0.0.1:${port}`;

  return {
    server,
    port,
    endpoint,
    requests,
    setHandler(nextHandler) {
      handler = nextHandler;
    },
    clear() {
      requests.length = 0;
    },
    async stop() {
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
};
