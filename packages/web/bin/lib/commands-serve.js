import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { spawn } from 'child_process';
import { randomUUID } from 'node:crypto';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { buildLocalUrl, resolveServeHost, assertSafeBrowserPort, hasUiPasswordConfigured, assertAuthenticatedNetworkExposure } from './cli-network.js';
import { fetchSystemInfoFromPort } from './cli-http.js';
import { isPortAvailable, resolveAvailablePort } from './cli-ports.js';
import { ensureLogsDir, getDataDir, getLogFilePath } from './cli-paths.js';
import { resolveExplicitBinary, searchPathFor } from './cli-executables.js';
import { rotateLogFile } from './cli-log-files.js';
import { discoverYuriInstanceOnPort, isDesktopRuntimeForPort } from './cli-lifecycle.js';
import { getPidFilePath, getInstanceFilePath, writePidFile, writeInstanceOptions, removePidFile, removeInstanceFile, isProcessRunning, terminateProcessTree } from './cli-process.js';
import {
  isNetworkExposedBindHost,
  canonicalizeRelayUrl,
  resolveEffectiveRelayUrl,
} from '../../dist-gateway/cli-support.mjs';
import {
  intro as clackIntro,
  outro as clackOutro,
  isJsonMode,
  isQuietMode,
  shouldRenderHumanOutput,
  createSpinner,
  printJson,
  logStatus,
} from '../cli-output.js';

const DAEMON_READY_TIMEOUT_MS = 30000;
const SETTINGS_FILE_NAME = 'settings.json';

// Ordinary CLI serve must not inherit a leftover desktop env.
// SSH-manager remotes set YURI_RUNTIME=ssh-remote; ordinary CLI runs as `web`.
function resolveServeRuntime(env = process.env) {
  return env?.YURI_RUNTIME === 'ssh-remote' ? 'ssh-remote' : 'web';
}

function isDevModeEnv(env = process.env) {
  return env?.NODE_ENV === 'development' || env?.YURI_DEV === '1' || env?.YURI_DEV === 'true';
}

function assertServeRelayHostAllowed(serveRuntime, options, env = process.env) {
  if (!options?.relayHost) return;
  if (serveRuntime === 'ssh-remote') return;
  if (serveRuntime === 'web' && !isDevModeEnv(env)) return;
  throw new TunnelCliError(
    '--relay-host is unavailable in development or unsupported runtimes.',
    EXIT_CODE.USAGE_ERROR,
  );
}

// Persist privateRelay.enabled before the server starts so reconcile /
// startIfEnabled sees the opt-in. An explicit URL updates the saved primary.
function applyRelayHostOptIn(options) {
  if (!options?.relayHost) return;

  let pinnedUrl = null;
  if (typeof options.relayHost === 'string') {
    pinnedUrl = canonicalizeRelayUrl(options.relayHost);
    if (!pinnedUrl) {
      throw new TunnelCliError(
        'Invalid --relay-host URL. Use a ws:// or wss:// URL without credentials.',
        EXIT_CODE.USAGE_ERROR,
      );
    }
  }

  const settingsPath = path.join(getDataDir(), SETTINGS_FILE_NAME);
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('Expected a settings object');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error('Cannot read Yuri settings; existing Relay configuration was not changed.', { cause: error });
    }
  }

  const stored = settings.privateRelay;
  const relayUrl = pinnedUrl ?? resolveEffectiveRelayUrl({ settings });
  if (stored?.enabled !== true || stored.relayUrl !== relayUrl) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const tempPath = `${settingsPath}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify({
        ...settings,
        privateRelay: { ...stored, enabled: true, relayUrl },
      }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(tempPath, settingsPath);
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  }
}

// Prefer Bun so the Effect v4 gateway runs with Bun.serve, bun:sqlite, bun:ffi
// (Rust gateway-native), and native Bun.Terminal PTY instead of Node fallback.
function resolvePreferredServerRuntime(env = process.env) {
  if (typeof globalThis.Bun !== 'undefined') {
    return { bin: process.execPath, isBun: true };
  }
  const bunName = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const home = env?.HOME || env?.USERPROFILE || os.homedir();
  const explicitCandidates = [
    env?.YURI_BUN_BINARY,
    home ? path.join(home, '.local', 'share', 'yuri', 'current', 'runtime', bunName) : null,
    home ? path.join(home, '.bun', 'bin', bunName) : null,
  ];
  for (const candidate of explicitCandidates) {
    const resolved = resolveExplicitBinary(candidate);
    if (resolved) {
      return { bin: resolved, isBun: true };
    }
  }
  const onPath = searchPathFor('bun');
  if (onPath) {
    return { bin: onPath, isBun: true };
  }
  return { bin: process.execPath, isBun: false };
}

function createServeCommand({
  serverPath,
  checkOpenCodeCLI,
  setForegroundServerActive,
  setForegroundShutdown,
}) {
async function serveCommand(options) {
    const showOutput = shouldRenderHumanOutput(options);
    const jsonMessages = [];
    const emitNotice = (notice) => {
      if (!notice || typeof notice !== 'object' || typeof notice.message !== 'string') return;
      const level = notice.level === 'error' ? 'error' : (notice.level === 'warning' ? 'warning' : 'info');

      if (isJsonMode(options)) {
        jsonMessages.push({
          level,
          code: notice.code,
          message: notice.message,
        });
        return;
      }

      if (showOutput) {
        logStatus(level, notice.message);
        return;
      }

      if (!isQuietMode(options)) {
        const prefix = level === 'warning' ? 'Warning' : level === 'error' ? 'Error' : 'Info';
        const line = `${prefix}: ${notice.message}`;
        if (level === 'error') {
          console.error(line);
        } else {
          console.warn(line);
        }
      }
    };
    const explicitPort = options.explicitPort === true;
    const effectiveHost = resolveServeHost(options.host);
    const targetPort = await resolveAvailablePort(options.port, explicitPort, emitNotice);

    if (targetPort !== 0 && !options.suppressUnsafePortWarning) {
      assertSafeBrowserPort(targetPort, { context: 'Yuri serve' });
    }

    if (targetPort !== 0) {
      const existingInstance = await discoverYuriInstanceOnPort(targetPort, { host: effectiveHost });
      if (existingInstance?.runtime === 'desktop') {
        throw new Error(
          `Port ${targetPort} is used by Yuri Desktop app. Choose another port or stop the desktop app.`
        );
      }
      if (existingInstance) {
        const pidSuffix = Number.isFinite(existingInstance.pid) ? ` (PID: ${existingInstance.pid})` : '';
        if (existingInstance.source === 'probe') {
          throw new Error(`Yuri is already running on port ${targetPort}. Use \`yuri status\` or \`yuri stop --port ${targetPort}\`.`);
        }
        throw new Error(`Yuri is already running on port ${targetPort}${pidSuffix}`);
      }

      if (explicitPort && !(await isPortAvailable(targetPort, effectiveHost))) {
        const systemInfo = await fetchSystemInfoFromPort(targetPort, globalThis.fetch, effectiveHost);
        if (isDesktopRuntimeForPort(systemInfo, targetPort)) {
          throw new Error(
            `Port ${targetPort} is used by Yuri Desktop app. Choose another port or stop the desktop app.`
          );
        }
        const systemInfoRuntimeMatchesPort = systemInfo?.runtime !== 'desktop' || isDesktopRuntimeForPort(systemInfo, targetPort);
        if (systemInfo?.runtime && systemInfoRuntimeMatchesPort) {
          throw new Error(`Yuri is already running on port ${targetPort}. Use \`yuri status\` or \`yuri stop --port ${targetPort}\`.`);
        }
        throw new Error(`Port ${targetPort} is already in use by another process.`);
      }
    }

    const opencodeBinary = await checkOpenCodeCLI(emitNotice);
    const preferredRuntime = resolvePreferredServerRuntime();
    const runtimeBin = preferredRuntime.bin;
    const serveRuntime = options.restartRuntime === undefined
      ? resolveServeRuntime()
      : resolveServeRuntime({ YURI_RUNTIME: options.restartRuntime });
    assertServeRelayHostAllowed(serveRuntime, options);
    applyRelayHostOptIn(options);

    ensureLogsDir();
    const initialLogPort = targetPort === 0 ? 'auto' : String(targetPort);
    const initialLogPath = getLogFilePath(initialLogPort);
    rotateLogFile(initialLogPath);
    const logFd = fs.openSync(initialLogPath, 'a');

    const effectiveUiPassword = hasUiPasswordConfigured(options.uiPassword) ? options.uiPassword : undefined;
    assertAuthenticatedNetworkExposure({
      host: effectiveHost,
      uiPassword: effectiveUiPassword,
    });
    if (!effectiveUiPassword && !options.suppressUiPasswordWarning) {
      const bindHost = effectiveHost;
      const networkExposed = isNetworkExposedBindHost(bindHost);
      const warningLine = 'YURI_UI_PASSWORD is not set';
      const warningDetail = networkExposed
        ? `server is bound to ${bindHost} and reachable on your network with no UI auth. `
          + 'Set --ui-password or YURI_UI_PASSWORD before exposing it over LAN.'
        : 'browser UI is unsecured. Use --ui-password or YURI_UI_PASSWORD.';
      if (showOutput) {
        logStatus('warning', warningLine, warningDetail);
      } else if (isJsonMode(options)) {
        emitNotice({
          level: 'warning',
          code: 'UI_PASSWORD_MISSING',
          message: `${warningLine}; ${warningDetail}`,
        });
      } else if (!isQuietMode(options)) {
        console.warn(`Warning: ${warningLine}; ${warningDetail}`);
      }
    }
    // Foreground mode: run server inline so the CLI process is the server process.
    // Required for process managers like systemd (Type=simple) that track the
    // direct child rather than a detached grandchild.
    // IMPORTANT: foreground MUST remain inline (in-process). Do not convert to
    // child-process orchestration — that causes shell job-control suspension.
    if (options.foreground) {
      if (isJsonMode(options)) {
        throw new TunnelCliError(
          '--json is not supported with --foreground. Use --json with background (daemon) mode instead.',
          EXIT_CODE.USAGE_ERROR
        );
      }

      // Propagate resolved values into env before importing the server module.
      const resolvedDataDir = getDataDir();
      process.env.YURI_DATA_DIR = resolvedDataDir;
      if (opencodeBinary) {
        process.env.OPENCODE_BINARY = opencodeBinary;
      }
      if (effectiveUiPassword) {
        process.env.YURI_UI_PASSWORD = effectiveUiPassword;
      }
      process.env.YURI_HOST = effectiveHost;
      process.env.YURI_RUNTIME = serveRuntime;

      // In --quiet mode, redirect stdout/stderr to the log file so that
      // server runtime output (console.log calls) does not pollute the
      // deterministic CLI output contract.  In plain human mode, close the
      // log fd and let output go to the inherited terminal as before.
      const suppressServerOutput = isQuietMode(options);
      // Keep a reference to the real stdout.write so CLI output (port, JSON)
      // can bypass the log-file redirect.
      const realStdoutWrite = process.stdout.write.bind(process.stdout);
      if (suppressServerOutput) {
        const logStream = fs.createWriteStream(null, { fd: logFd });
        process.stdout.write = (chunk, encoding, callback) => {
          return logStream.write(chunk, encoding, callback);
        };
        process.stderr.write = (chunk, encoding, callback) => {
          return logStream.write(chunk, encoding, callback);
        };
      } else {
        // Close the log fd – in foreground human mode stdout/stderr are
        // inherited from the parent (e.g. journald/terminal).
        try {
          fs.closeSync(logFd);
        } catch {
        }
      }

      if (!isQuietMode(options)) {
        console.log(`Starting Yuri on port ${targetPort === 0 ? 'auto' : targetPort} (foreground)`);
      }

      const { startWebUiServer } = await import(pathToFileURL(serverPath).href);
      const controller = await startWebUiServer({
        port: targetPort,
        host: effectiveHost,
        dataDir: resolvedDataDir,
        uiPassword: effectiveUiPassword,
        apiOnly: options.apiOnly === true,
        attachSignals: false,
        exitOnShutdown: false,
      });

      const resolvedPort = controller.getPort();

      // Write PID / instance files so status, stop, and restart can discover
      // this foreground instance the same way they discover daemon instances.
      const fgPidFilePath = await getPidFilePath(resolvedPort);
      const fgInstanceFilePath = await getInstanceFilePath(resolvedPort);
      writePidFile(fgPidFilePath, process.pid, emitNotice);
      writeInstanceOptions(fgInstanceFilePath, {
        port: resolvedPort,
        host: effectiveHost,
        launchMode: 'foreground',
        uiPassword: effectiveUiPassword,
        apiOnly: options.apiOnly === true,
      }, emitNotice);

      if (isQuietMode(options)) {
        if (!options.suppressQuietOutput) {
          realStdoutWrite(`${resolvedPort}\n`);
        }
      }

      // Clean up PID / instance files.
      const cleanupFiles = () => {
        removePidFile(fgPidFilePath);
        removeInstanceFile(fgInstanceFilePath);
      };

      process.on('exit', cleanupFiles);

      // Idempotent graceful shutdown with deterministic exit codes.
      let shutdownInProgress = false;
      const shutdownForegroundServer = async (signal = 'SIGTERM') => {
        if (shutdownInProgress) return;
        shutdownInProgress = true;
        try {
          await controller.stop({ exitProcess: false });
        } catch {
        }
        cleanupFiles();
        setForegroundServerActive(false);
        setForegroundShutdown(null);
        const exitCode = signal === 'SIGINT' ? 130 : signal === 'SIGQUIT' ? 131 : 143;
        process.exit(exitCode);
      };

      // Expose shutdown to the global SIGINT handler.
      setForegroundShutdown(shutdownForegroundServer);
      setForegroundServerActive(true);

      // Register signal handlers (additive, no removeAllListeners).
      process.on('SIGINT', () => { void shutdownForegroundServer('SIGINT'); });
      process.on('SIGTERM', () => { void shutdownForegroundServer('SIGTERM'); });
      process.on('SIGQUIT', () => { void shutdownForegroundServer('SIGQUIT'); });

      // Block forever – the process stays alive until signalled.
      await new Promise(() => {});
    }

    const serverArgs = [
      ...(!preferredRuntime.isBun && process.execArgv.includes('--title=yuri') ? ['--title=yuri'] : []),
      serverPath, '--port', String(targetPort),
    ];
    serverArgs.push('--host', effectiveHost);
    if (options.apiOnly === true) {
      serverArgs.push('--api-only');
    }

    const serveSpin = showOutput ? createSpinner(options) : null;

    const child = spawn(runtimeBin, serverArgs, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd, 'ipc'],
      env: {
        ...process.env,
        YURI_DATA_DIR: getDataDir(),
        YURI_PORT: String(targetPort),
        YURI_RUNTIME: serveRuntime,
        OPENCODE_BINARY: opencodeBinary,
        YURI_HOST: effectiveHost,
        ...(effectiveUiPassword ? { YURI_UI_PASSWORD: effectiveUiPassword } : {}),
        ...(options.apiOnly === true ? { YURI_API_ONLY: 'true' } : {}),
        ...(process.env.OPENCODE_SKIP_START ? { YURI_SKIP_OPENCODE_START: process.env.OPENCODE_SKIP_START } : {}),
      },
    });

    child.unref();
    serveSpin?.start(`Starting Yuri on port ${targetPort === 0 ? 'auto' : targetPort}...`);

    let resolvedPort;
    try {
      resolvedPort = await new Promise((resolve, reject) => {
        let settled = false;
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`Yuri daemon did not report ready within ${DAEMON_READY_TIMEOUT_MS / 1000}s`));
        }, DAEMON_READY_TIMEOUT_MS);

        child.on('message', (msg) => {
          if (settled) return;
          if (msg && msg.type === 'yuri:ready' && typeof msg.port === 'number') {
            settled = true;
            clearTimeout(timeout);
            resolve(msg.port);
          }
        });

        child.on('error', (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(error);
        });

        child.on('exit', (code, signal) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`Yuri daemon exited before reporting ready${signal ? ` (${signal})` : ` (code ${code ?? 'unknown'})`}`));
        });
      });
    } catch (error) {
      await terminateProcessTree(child.pid, { gracefulTimeoutMs: 1500, forceTimeoutMs: 1500 });
      throw error;
    }

    try {
      if (typeof child.disconnect === 'function' && child.connected) {
        child.disconnect();
      }
    } catch {
    }

    try {
      fs.closeSync(logFd);
    } catch {
    }

    const resolvedLogPath = getLogFilePath(resolvedPort);
    if (initialLogPath !== resolvedLogPath && !fs.existsSync(resolvedLogPath)) {
      try {
        fs.renameSync(initialLogPath, resolvedLogPath);
      } catch {
      }
    }

    if (!isProcessRunning(child.pid)) {
      serveSpin?.error('Failed to start Yuri');
      throw new Error('Failed to start server in daemon mode');
    }

    const pidFilePath = await getPidFilePath(resolvedPort);
    const instanceFilePath = await getInstanceFilePath(resolvedPort);
    writePidFile(pidFilePath, child.pid, emitNotice);
    writeInstanceOptions(instanceFilePath, {
      port: resolvedPort,
      host: effectiveHost,
      launchMode: 'daemon',
      uiPassword: effectiveUiPassword,
      apiOnly: options.apiOnly === true,
    }, emitNotice);

    const serveResult = {
      port: resolvedPort,
      pid: child.pid,
      url: buildLocalUrl(resolvedPort, '/'),
      logs: `yuri logs -p ${resolvedPort}`,
      launchMode: 'daemon',
    };

    if (isJsonMode(options)) {
      printJson({ ...serveResult, messages: jsonMessages });
      return resolvedPort;
    }

    if (isQuietMode(options)) {
      if (options.suppressQuietOutput) {
        return resolvedPort;
      }
      process.stdout.write(`${resolvedPort}\n`);
      return resolvedPort;
    }

    serveSpin?.clear();

    if (!options.suppressStartupSummary && showOutput) {
      clackIntro('Yuri Started');
      logStatus('success', `port ${serveResult.port} (PID: ${serveResult.pid})`);
      logStatus('info', `visit: ${serveResult.url}`);
      logStatus('info', `logs: ${serveResult.logs}`);
      clackOutro('daemon running');
    }

    return resolvedPort;
}

  return serveCommand;
}

export { createServeCommand, resolveServeRuntime, resolvePreferredServerRuntime, applyRelayHostOptIn, assertServeRelayHostAllowed };
