import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const WINDOWS = process.platform === 'win32';
const SETUP_TIMEOUT = 30_000;

export class AcpError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const rpcError = (code) => new AcpError({
  [-32000]: 'authentication_required',
  [-32002]: 'native_session_unavailable',
}[code] ?? 'agent_failed');

const systemPath = () => (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute);

export function findAntigravityBinary() {
  const configured = process.env.YURI_ANTIGRAVITY_BINARY;
  const name = WINDOWS ? 'agy.exe' : 'agy';
  const platformDefault = WINDOWS
    ? process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin', name)
    : path.join(homedir(), '.local', 'bin', name);
  const candidates = configured ? [configured] : [...systemPath().map((dir) => path.join(dir, name)), platformDefault];
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate) || (WINDOWS && !/\.exe$/i.test(candidate))) continue;
    try {
      const resolved = realpathSync(candidate);
      if (!statSync(resolved).isFile()) continue;
      accessSync(resolved, constants.X_OK);
      return resolved;
    } catch {
      // An absent or non-executable candidate does not advertise capability.
    }
  }
  return null;
}

function agentEnvironment() {
  const env = { PATH: systemPath().join(path.delimiter) };
  for (const key of [
    'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function openAcpConnection({ binary, cwd, onUpdate, onPermission, onPermissionCancelled, onDisconnect, spawnAgent = spawn, setupTimeout = SETUP_TIMEOUT }) {
  let child;
  try {
    child = spawnAgent(binary, ['acp', '--sandbox'], {
      cwd,
      env: agentEnvironment(),
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: !WINDOWS,
      windowsHide: true,
    });
  } catch {
    throw new AcpError('agent_start_failed');
  }
  const pending = new Map();
  const peerRequests = new Set();
  let id = 0;
  let closed = false;
  let killTimer;
  const exited = new Promise((resolve) => child.once('close', () => {
    clearTimeout(killTimer);
    resolve();
  }));

  function signal(signalName) {
    try {
      if (child.pid && !WINDOWS) process.kill(-child.pid, signalName);
      else child.kill(signalName);
    } catch {
      // The agent may already have exited.
    }
  }

  function close(error = new AcpError('agent_disconnected')) {
    if (closed) return exited;
    closed = true;
    child.stdin.destroy();
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    peerRequests.clear();
    signal('SIGTERM');
    killTimer = setTimeout(() => signal('SIGKILL'), 1000);
    killTimer.unref();
    onDisconnect();
    return exited;
  }

  child.on('error', () => close(new AcpError('agent_start_failed')));
  child.stdin.on('error', () => close());

  function send(message) {
    if (closed) throw new AcpError('agent_disconnected');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    if (child.stdin.writableLength > MAX_FRAME_BYTES) {
      const error = new AcpError('agent_protocol_error');
      close(error);
      throw error;
    }
  }

  function request(method, params, timeout = setupTimeout) {
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = timeout > 0 ? setTimeout(() => close(new AcpError('agent_timeout')), timeout) : undefined;
      timer?.unref();
      pending.set(requestId, { resolve, reject, timer });
      try {
        send({ id: requestId, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(error);
      }
    });
  }

  function receive(frame) {
    const message = JSON.parse(frame);
    if (!message || message.jsonrpc !== '2.0') throw new AcpError('agent_protocol_error');
    const requestId = message.id;
    if (typeof message.method !== 'string') {
      const request = pending.get(requestId);
      if (!request) return false;
      const hasResult = Object.hasOwn(message, 'result');
      const hasError = Object.hasOwn(message, 'error');
      if (hasResult === hasError || (hasError && !Number.isSafeInteger(message.error?.code))) {
        throw new AcpError('agent_protocol_error');
      }
      pending.delete(requestId);
      clearTimeout(request.timer);
      if (hasError) request.reject(rpcError(message.error.code));
      else request.resolve(message.result);
      return true;
    }
    if (!Object.hasOwn(message, 'id')) {
      if (message.method === 'session/update') onUpdate(message.params);
      if (message.method === '$/cancel_request') {
        const cancelledId = message.params?.requestId;
        if (peerRequests.delete(cancelledId)) onPermissionCancelled(cancelledId);
      }
      return false;
    }
    if (typeof requestId !== 'string' && !Number.isSafeInteger(requestId)) throw new AcpError('agent_protocol_error');
    if (peerRequests.has(requestId)) throw new AcpError('agent_protocol_error');
    if (message.method === 'session/request_permission') {
      peerRequests.add(requestId);
      onPermission(message.params, (result) => {
        if (!peerRequests.delete(requestId)) return false;
        send({ id: requestId, result });
        return true;
      }, requestId);
    } else {
      send({ id: requestId, error: { code: -32601, message: 'Method not supported' } });
    }
    return false;
  }

  void (async () => {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let fragments = [];
    let size = 0;
    try {
      for await (const chunk of child.stdout) {
        let offset = 0;
        while (!closed && offset < chunk.length) {
          const newline = chunk.indexOf(10, offset);
          const part = chunk.subarray(offset, newline === -1 ? chunk.length : newline);
          size += part.length;
          if (size > MAX_FRAME_BYTES) throw new AcpError('agent_protocol_error');
          if (newline === -1) {
            fragments.push(part);
            break;
          }
          const frame = decoder.decode(fragments.length ? Buffer.concat([...fragments, part], size) : part).trim();
          fragments = [];
          size = 0;
          offset = newline + 1;
          // Let a request's completion update session ownership before processing later frames.
          if (frame && receive(frame)) await Promise.resolve();
        }
        if (closed) break;
      }
      close(size ? new AcpError('agent_protocol_error') : undefined);
    } catch (error) {
      close(error instanceof AcpError ? error : new AcpError('agent_protocol_error'));
    }
  })();

  return {
    request,
    notify: (method, params) => send({ method, params }),
    close,
    get closed() { return closed; },
  };
}
