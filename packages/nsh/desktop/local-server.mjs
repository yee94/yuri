import fs from 'node:fs';
import net from 'node:net';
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

function isPortFree(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

function pickUnusedPort(host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.once('listening', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
    server.listen(0, host);
  });
}

function resolveAppDataDir() {
  const fromEnv = (process.env.YURI_NSH_DESKTOP_APP_DATA || '').trim();
  if (fromEnv) return fromEnv;
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'com.yee94.yuri.nsh');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), 'com.yee94.yuri.nsh');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'com.yee94.yuri.nsh');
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

// The host owns these pipes. Once it is gone, an unhandled EPIPE would reach the
// server's uncaughtException logger, which writes again and spins forever.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

async function main() {
  const appDataDir = resolveAppDataDir();
  const gatewayDataDir = resolveGatewayDataDir(appDataDir);
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(gatewayDataDir, { recursive: true });

  const localStatePath = path.join(appDataDir, 'local-server.json');
  const saved = readLocalState(localStatePath);
  const storedPort = Number.isInteger(saved.desktopLocalPort) && saved.desktopLocalPort > 0
    ? saved.desktopLocalPort
    : null;
  const existingToken = typeof saved.desktopLocalClientToken === 'string'
    ? saved.desktopLocalClientToken.trim()
    : '';

  let chosenPort = 0;
  for (const candidate of [storedPort, DEFAULT_DESKTOP_PORT]) {
    if (candidate && await isPortFree(candidate, LOOPBACK_HOST)) {
      chosenPort = candidate;
      break;
    }
  }
  if (chosenPort === 0) {
    chosenPort = await pickUnusedPort(LOOPBACK_HOST);
  }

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

  const handle = await startServer({
    port: chosenPort,
    host: LOOPBACK_HOST,
    dataDir: gatewayDataDir,
    attachSignals: false,
    exitOnShutdown: false,
    apiOnly: true,
    onDesktopNotification: (payload) => {
      emitEvent({ type: 'notification', payload });
    },
    sessionIndexDbPath: path.join(gatewayDataDir, 'session-index.sqlite'),
    messageQueueDbPath: path.join(gatewayDataDir, 'message-queue.sqlite'),
    transcriptCacheDbPath: path.join(gatewayDataDir, 'transcript-cache.sqlite'),
    hostUpdateAdapter: {
      host: 'nsh',
      supported: false,
      reason: 'Updates for Yuri Native are managed by the native desktop shell.',
    },
  });

  const port = handle.getPort();
  const url = `http://${LOOPBACK_HOST}:${port}`;
  const clientToken = typeof handle.ensureDesktopLocalClientToken === 'function'
    ? await handle.ensureDesktopLocalClientToken(existingToken)
    : existingToken;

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
  let openCodeReady = typeof handle.isReady === 'function' ? Boolean(handle.isReady()) : false;
  let openCodeRunning = openCodeReady;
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

  emitEvent({
    type: 'ready',
    url,
    port,
    clientToken: clientToken || '',
    openCodeReady,
    openCodeRunning,
    runtimeKind,
    nativeEngineMode,
    openCodeMode,
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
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

main().catch((err) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  emitEvent({ type: 'error', message });
  process.stderr.write(`[local-server] fatal: ${message}\n`);
  process.exit(1);
});
