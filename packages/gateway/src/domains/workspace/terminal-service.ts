import { guard } from 'radashi';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { GatewayConfigData } from '../../core/config.ts';
import type { GatewayRouter, GatewayWebSocket, RouteContext } from '../../core/router.ts';
import { canonicalize, expandPath, isWithin } from './fs-service.ts';
import { body, fail, json, route } from './http.ts';
import { inspectTerminalAgent } from './terminal-agent.ts';

export const TERMINAL_WS_PATH = '/api/terminal/ws';
export const TERMINAL_WS_CONTROL_TAG_JSON = 0x01;
export const TERMINAL_WS_MAX_PAYLOAD_BYTES = 64 * 1024;
export const TERMINAL_OUTPUT_REPLAY_MAX_BYTES = 64 * 1024;

const MAX_TERMINAL_SESSIONS = 20;
const TERMINAL_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const TERMINAL_IDLE_SWEEP_MS = 5 * 60 * 1000;
const REBIND_WINDOW_MS = 10_000;
const MAX_REBINDS_PER_WINDOW = 30;
const MAX_INVALID_FRAMES = 10;
const OUTPUT_COALESCE_WINDOW_MS = 4;
const OUTPUT_COALESCE_MAX_CHARS = 32 * 1024;

const MIN_COLS = 10;
const MAX_COLS = 500;
const MIN_ROWS = 4;
const MAX_ROWS = 200;

export const TERMINAL_TRANSPORT_CAPABILITIES = {
  input: {
    preferred: 'ws',
    transports: ['http', 'ws'],
    ws: {
      path: TERMINAL_WS_PATH,
      v: 2,
      enc: 'text+json-bin-control',
    },
  },
  stream: {
    preferred: 'ws',
    transports: ['sse', 'ws'],
    ws: {
      path: TERMINAL_WS_PATH,
      v: 2,
      enc: 'text+json-bin-control',
    },
  },
} as const;

export interface PtyHandle {
  readonly pid: number;
  readonly backend: string;
  readonly write: (data: string) => void;
  readonly resize: (cols: number, rows: number) => void;
  readonly kill: (mode?: 'term' | 'kill') => void;
}

export interface PtySpawnOptions {
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly env: Record<string, string>;
  readonly onData: (chunk: string) => void;
  readonly onExit: (info: { exitCode: number | null; signal: string | number | null }) => void;
}

export type PtySpawner = (options: PtySpawnOptions) => Promise<PtyHandle>;

interface ReplayChunk {
  readonly id: number;
  readonly data: string;
  readonly bytes: number;
}

interface ReplayBufferState {
  readonly chunks: ReplayChunk[];
  totalBytes: number;
  nextId: number;
}

interface SseSubscriber {
  readonly send: (event: Record<string, unknown>) => void;
  readonly close: () => void;
}

interface WsConnectionState {
  readonly ws: GatewayWebSocket;
  boundSessionId: string | null;
  invalidFrames: number;
  rebindTimestamps: number[];
  readonly replayCursorBySession: Map<string, number>;
  lastActivityAt: number;
  closed: boolean;
}

interface TerminalSession {
  readonly id: string;
  readonly pty: PtyHandle;
  readonly cwd: string;
  cols: number;
  rows: number;
  lastActivity: number;
  readonly wsClients: Set<WsConnectionState>;
  readonly sseClients: Set<SseSubscriber>;
  readonly replay: ReplayBufferState;
  pendingOutput: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  inCooldown: boolean;
  exited: boolean;
}

export interface TerminalServiceDeps {
  readonly config: GatewayConfigData;
  readonly spawner?: PtySpawner;
  readonly resolveProcessCwd?: (pid: number) => Promise<string | null>;
  readonly inspectAgent?: typeof inspectTerminalAgent;
  readonly maxSessions?: number;
  readonly idleTimeoutMs?: number;
  readonly now?: () => number;
}

function createReplayBuffer(): ReplayBufferState {
  return { chunks: [], totalBytes: 0, nextId: 1 };
}

function trimToMaxUtf8Bytes(data: string, maxBytes: number): string {
  if (!data) return '';
  if (Buffer.byteLength(data, 'utf8') <= maxBytes) return data;
  // Keep the tail within maxBytes on a clean UTF-8 boundary
  const buf = Buffer.from(data, 'utf8');
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

function appendReplayChunk(
  state: ReplayBufferState,
  data: string,
  maxBytes = TERMINAL_OUTPUT_REPLAY_MAX_BYTES,
): ReplayChunk | null {
  const normalized = trimToMaxUtf8Bytes(data, maxBytes);
  if (!normalized) return null;
  const bytes = Buffer.byteLength(normalized, 'utf8');
  const chunk: ReplayChunk = { id: state.nextId++, data: normalized, bytes };
  state.chunks.push(chunk);
  state.totalBytes += bytes;
  while (state.totalBytes > maxBytes && state.chunks.length > 1) {
    const removed = state.chunks.shift();
    state.totalBytes -= removed?.bytes ?? 0;
  }
  return chunk;
}

function listReplayChunksSince(state: ReplayBufferState, lastSeenId: number): ReplayChunk[] {
  if (state.chunks.length === 0) return [];
  if (lastSeenId <= 0) return state.chunks.slice();
  // Binary search or tail scan; chunks are strictly increasing by id
  const firstIdx = state.chunks.findIndex((c) => c.id > lastSeenId);
  return firstIdx === -1 ? [] : state.chunks.slice(firstIdx);
}

export function encodeTerminalControlFrame(payload: Record<string, unknown>): Uint8Array<ArrayBuffer> {
  const jsonBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const frame = Buffer.allocUnsafe(1 + jsonBytes.length);
  frame[0] = TERMINAL_WS_CONTROL_TAG_JSON;
  jsonBytes.copy(frame, 1);
  return frame;
}

export function decodeTerminalControlFrame(raw: Uint8Array): Record<string, unknown> | null {
  if (raw.byteLength < 2 || raw[0] !== TERMINAL_WS_CONTROL_TAG_JSON) return null;
  try {
    const text = Buffer.from(raw.buffer, raw.byteOffset + 1, raw.byteLength - 1).toString('utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function buildAugmentedPath(): string {
  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = (process.env.PATH ?? '').split(sep).filter(Boolean);
  const home = os.homedir();
  const extras =
    process.platform === 'win32'
      ? [path.join(home, '.bun', 'bin'), path.join(home, '.cargo', 'bin')]
      : [
          '/opt/homebrew/bin',
          '/opt/homebrew/sbin',
          '/usr/local/bin',
          '/usr/local/sbin',
          path.join(home, '.bun', 'bin'),
          path.join(home, '.local', 'bin'),
          path.join(home, '.cargo', 'bin'),
          '/usr/bin',
          '/bin',
          '/usr/sbin',
          '/sbin',
        ];
  const seen = new Set(existing);
  const merged = [...existing];
  for (const dir of extras) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return merged.join(sep);
}

function searchPathFor(command: string, pathEnv: string): string | null {
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function resolveShellCandidates(pathEnv: string): string[] {
  const rawList =
    process.platform === 'win32'
      ? [
          process.env.YURI_TERMINAL_SHELL,
          process.env.SHELL,
          process.env.ComSpec,
          path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          'pwsh.exe',
          'powershell.exe',
          'cmd.exe',
        ]
      : [
          process.env.YURI_TERMINAL_SHELL,
          process.env.SHELL,
          '/bin/zsh',
          '/bin/bash',
          '/bin/sh',
          'zsh',
          'bash',
          'sh',
        ];

  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    const candidate = typeof entry === 'string' ? entry.trim() : '';
    if (!candidate) continue;
    const isPathLike = candidate.includes('/') || (process.platform === 'win32' && candidate.includes('\\'));
    const found = isPathLike
      ? (isExecutableFile(candidate) ? candidate : null)
      : searchPathFor(candidate, pathEnv);
    if (found && !seen.has(found)) {
      seen.add(found);
      resolved.push(found);
    }
  }
  return resolved;
}

function buildTerminalEnv(pathEnv: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === 'BASH_XTRACEFD' || k === 'BASH_ENV' || k === 'ENV') continue;
    env[k] = v;
  }
  const utf8Locale = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  const lcCtype = process.platform === 'darwin' ? 'UTF-8' : 'C.UTF-8';
  env.PATH = pathEnv;
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'yuri';
  env.LANG = env.LANG || utf8Locale;
  env.LC_CTYPE = env.LC_CTYPE || lcCtype;
  return env;
}

interface BunTerminalInstance {
  write: (data: string | Uint8Array) => number | void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
  readonly closed?: boolean;
}

interface BunSpawnedProc {
  readonly pid: number;
  readonly terminal?: BunTerminalInstance;
  readonly exited: Promise<number>;
  readonly kill: (signal?: number | string) => void;
}

function hasBunNativeTerminal(): boolean {
  const bunGlobal = (globalThis as Record<string, unknown>).Bun as
    | { spawn?: unknown; Terminal?: unknown }
    | undefined;
  return Boolean(
    bunGlobal &&
      typeof bunGlobal.spawn === 'function' &&
      typeof bunGlobal.Terminal === 'function',
  );
}

function spawnWithBunTerminal(shell: string, options: PtySpawnOptions): PtyHandle {
  const bunGlobal = (globalThis as Record<string, unknown>).Bun as {
    spawn: (cmd: string[], opts: Record<string, unknown>) => BunSpawnedProc;
  };
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let exitReported = false;
  const emitExit = (exitCode: number | null, signal: string | number | null) => {
    if (exitReported) return;
    exitReported = true;
    const trailing = decoder.decode();
    if (trailing) options.onData(trailing);
    options.onExit({ exitCode, signal });
  };

  // On macOS GUI launches, spawning a login shell ensures ~/.zprofile / ~/.bash_profile PATH is loaded.
  const baseName = path.basename(shell).toLowerCase();
  const args =
    process.platform === 'darwin' && (baseName === 'zsh' || baseName === 'bash' || baseName === 'fish')
      ? ['-l']
      : [];

  const proc = bunGlobal.spawn([shell, ...args], {
    cwd: options.cwd,
    env: options.env,
    terminal: {
      cols: options.cols,
      rows: options.rows,
      name: 'xterm-256color',
      data(_term: BunTerminalInstance, bytes: Uint8Array) {
        if (!bytes || bytes.byteLength === 0) return;
        const text = decoder.decode(bytes, { stream: true });
        if (text) options.onData(text);
      },
      exit(_term: BunTerminalInstance, exitCode: number, signal: string | number | null) {
        emitExit(typeof exitCode === 'number' ? exitCode : null, signal ?? null);
      },
    },
  });

  const term = proc.terminal;
  if (!term) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    throw new Error('Bun.spawn did not attach a native terminal handle');
  }

  // Fallback exit observer in case process exits without terminal exit callback firing.
  void proc.exited
    .then((code) => emitExit(typeof code === 'number' ? code : null, null))
    .catch(() => emitExit(null, null));

  return {
    pid: proc.pid,
    backend: 'bun-terminal',
    write: (data: string) => {
      if (!term.closed) {
        term.write(data);
      }
    },
    resize: (cols: number, rows: number) => {
      if (!term.closed) {
        term.resize(cols, rows);
      }
    },
    kill: (mode: 'term' | 'kill' = 'term') => {
      const sig = mode === 'kill' ? 'SIGKILL' : 'SIGTERM';
      if (process.platform !== 'win32' && Number.isFinite(proc.pid) && proc.pid > 0) {
        try {
          process.kill(-proc.pid, sig);
        } catch {
          // Process group may already be gone
        }
      }
      try {
        proc.kill(sig);
      } catch {
        // ignore
      }
      try {
        if (!term.closed) term.close();
      } catch {
        // ignore
      }
    },
  };
}

interface LegacyPtyModule {
  spawn: (
    file: string,
    args: string[],
    opts: Record<string, unknown>,
  ) => {
    pid?: number;
    write: (data: string) => void;
    resize: (cols: number, rows: number) => void;
    kill: (signal?: string) => void;
    onData: (cb: (data: string) => void) => unknown;
    onExit: (cb: (ev: { exitCode: number; signal?: number }) => void) => unknown;
  };
}

let cachedLegacyPty: Promise<{ mod: LegacyPtyModule; backend: string } | null> | null = null;

async function loadOptionalLegacyPty(): Promise<{ mod: LegacyPtyModule; backend: string } | null> {
  if (cachedLegacyPty) return cachedLegacyPty;
  cachedLegacyPty = (async () => {
    const candidates = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined'
      ? ['bun-pty', 'node-pty']
      : ['node-pty'];
    for (const pkgName of candidates) {
      try {
        const mod = (await import(/* @vite-ignore */ pkgName)) as LegacyPtyModule & { default?: LegacyPtyModule };
        const resolved = typeof mod.spawn === 'function' ? mod : mod.default;
        if (resolved && typeof resolved.spawn === 'function') {
          return { mod: resolved, backend: pkgName };
        }
      } catch {
        // Optional fallback not installed
      }
    }
    return null;
  })();
  return cachedLegacyPty;
}

async function defaultSpawnPty(options: PtySpawnOptions): Promise<PtyHandle> {
  const pathEnv = options.env.PATH || buildAugmentedPath();
  const shells = resolveShellCandidates(pathEnv);
  if (shells.length === 0) {
    throw fail(500, 'terminal_shell_not_found', 'No executable shell found for terminal session');
  }

  let lastError: unknown = null;
  if (hasBunNativeTerminal()) {
    for (const shell of shells) {
      try {
        return spawnWithBunTerminal(shell, options);
      } catch (err) {
        lastError = err;
      }
    }
  }

  const legacy = await loadOptionalLegacyPty();
  if (legacy) {
    for (const shell of shells) {
      try {
        const proc = legacy.mod.spawn(shell, [], {
          name: 'xterm-256color',
          cols: options.cols,
          rows: options.rows,
          cwd: options.cwd,
          env: options.env,
          ...(process.platform === 'win32' ? { useConpty: true } : {}),
        });
        proc.onData((chunk) => {
          if (chunk) options.onData(chunk);
        });
        proc.onExit(({ exitCode, signal }) => {
          options.onExit({
            exitCode: typeof exitCode === 'number' ? exitCode : null,
            signal: signal ?? null,
          });
        });
        const pid = typeof proc.pid === 'number' ? proc.pid : 0;
        return {
          pid,
          backend: legacy.backend,
          write: (data: string) => proc.write(data),
          resize: (cols: number, rows: number) => proc.resize(cols, rows),
          kill: (mode: 'term' | 'kill' = 'term') => {
            if (process.platform !== 'win32' && pid > 0) {
              try {
                process.kill(-pid, mode === 'kill' ? 'SIGKILL' : 'SIGTERM');
              } catch {
                // ignore
              }
            }
            try {
              proc.kill(mode === 'kill' ? 'SIGKILL' : undefined);
            } catch {
              // ignore
            }
          },
        };
      } catch (err) {
        lastError = err;
      }
    }
  }

  const msg = lastError instanceof Error ? lastError.message : String(lastError || 'No PTY backend available');
  throw fail(501, 'TERMINAL_PTY_UNAVAILABLE', `Failed to start terminal PTY: ${msg}`);
}

const PROCESS_CWD_CACHE_TTL_MS = 600;
const MAX_RESOLVE_CANDIDATES = 12;
const MAX_RESOLVE_RAW_LEN = 512;

async function defaultResolveProcessCwd(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const target = await fsp.readlink(`/proc/${pid}/cwd`);
      return target && path.isAbsolute(target) ? target : null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const lsofBin = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
    return await new Promise<string | null>((resolve) => {
      execFile(
        lsofBin,
        ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
        { timeout: 1500, maxBuffer: 64 * 1024 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          for (const line of stdout.split(/\r?\n/)) {
            if (line.startsWith('n') && line.length > 1) {
              const candidate = line.slice(1).trim();
              if (candidate && path.isAbsolute(candidate)) {
                resolve(candidate);
                return;
              }
            }
          }
          resolve(null);
        },
      );
    });
  }
  return null;
}

export function createTerminalService(deps: TerminalServiceDeps) {
  const {
    config,
    spawner = defaultSpawnPty,
    resolveProcessCwd = defaultResolveProcessCwd,
    inspectAgent = inspectTerminalAgent,
    maxSessions = MAX_TERMINAL_SESSIONS,
    idleTimeoutMs = TERMINAL_IDLE_TIMEOUT_MS,
    now = Date.now,
  } = deps;

  const runtimeName = typeof (globalThis as Record<string, unknown>).Bun === 'undefined' ? 'node' : 'bun';
  const sessions = new Map<string, TerminalSession>();
  const inspections = new WeakMap<TerminalSession, ReturnType<typeof inspectTerminalAgent>>();
  const wsConnections = new Set<WsConnectionState>();
  const processCwdCache = new Map<number, { cwd: string | null; expiresAt: number }>();

  const sendControl = (conn: WsConnectionState, payload: Record<string, unknown>): boolean => {
    if (conn.closed) return false;
    return guard(() => {
      conn.ws.send(encodeTerminalControlFrame(payload));
      return true;
    }) ?? false;
  };

  const sendDataChunk = (conn: WsConnectionState, sessionId: string, chunk: ReplayChunk): boolean => {
    if (conn.closed) return false;
    return guard(() => {
      conn.ws.send(encodeTerminalControlFrame({ t: 'd', s: sessionId, i: chunk.id, d: chunk.data }));
      conn.replayCursorBySession.set(sessionId, chunk.id);
      return true;
    }) ?? false;
  };

  const unbindConnection = (conn: WsConnectionState) => {
    if (!conn.boundSessionId) return;
    const prev = sessions.get(conn.boundSessionId);
    prev?.wsClients.delete(conn);
    conn.boundSessionId = null;
  };

  const emitChunkNow = (session: TerminalSession, data: string) => {
    if (!data) return;
    session.lastActivity = now();
    const chunk = appendReplayChunk(session.replay, data, TERMINAL_OUTPUT_REPLAY_MAX_BYTES);
    if (!chunk) return;

    for (const conn of session.wsClients) {
      if (conn.boundSessionId !== session.id) continue;
      sendDataChunk(conn, session.id, chunk);
    }

    if (session.sseClients.size > 0) {
      const event = { type: 'data', data: chunk.data };
      for (const sse of session.sseClients) {
        sse.send(event);
      }
    }
  };

  const flushSessionOutput = (session: TerminalSession) => {
    if (session.flushTimer !== null) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    const buffered = session.pendingOutput;
    session.pendingOutput = '';
    if (buffered) {
      emitChunkNow(session, buffered);
      // Stay in burst cooldown briefly in case more output arrives immediately
      session.inCooldown = true;
      session.flushTimer = setTimeout(() => {
        session.flushTimer = null;
        if (session.pendingOutput) {
          flushSessionOutput(session);
        } else {
          session.inCooldown = false;
        }
      }, OUTPUT_COALESCE_WINDOW_MS);
      session.flushTimer.unref?.();
    } else {
      session.inCooldown = false;
    }
  };

  const enqueueSessionOutput = (session: TerminalSession, data: string) => {
    if (!data || session.exited) return;
    // Zero-latency path: when idle (not in burst cooldown), emit the very first chunk immediately.
    if (!session.inCooldown && session.pendingOutput.length === 0) {
      emitChunkNow(session, data);
      session.inCooldown = true;
      session.flushTimer = setTimeout(() => {
        session.flushTimer = null;
        if (session.pendingOutput) {
          flushSessionOutput(session);
        } else {
          session.inCooldown = false;
        }
      }, OUTPUT_COALESCE_WINDOW_MS);
      session.flushTimer.unref?.();
      return;
    }

    session.pendingOutput += data;
    if (session.pendingOutput.length >= OUTPUT_COALESCE_MAX_CHARS) {
      flushSessionOutput(session);
      return;
    }

    if (session.flushTimer === null) {
      session.flushTimer = setTimeout(() => {
        session.flushTimer = null;
        flushSessionOutput(session);
      }, OUTPUT_COALESCE_WINDOW_MS);
      session.flushTimer.unref?.();
    }
  };

  const handleSessionExit = (
    session: TerminalSession,
    info: { exitCode: number | null; signal: string | number | null },
  ) => {
    if (session.exited) return;
    if (session.flushTimer !== null) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    if (session.pendingOutput) {
      const rest = session.pendingOutput;
      session.pendingOutput = '';
      emitChunkNow(session, rest);
    }
    session.exited = true;

    for (const conn of [...session.wsClients]) {
      if (conn.boundSessionId === session.id) {
        conn.boundSessionId = null;
        conn.replayCursorBySession.delete(session.id);
        sendControl(conn, {
          t: 'x',
          v: 2,
          s: session.id,
          exitCode: info.exitCode,
          signal: info.signal,
        });
      }
    }
    session.wsClients.clear();

    for (const sse of [...session.sseClients]) {
      sse.send({ type: 'exit', exitCode: info.exitCode, signal: info.signal });
      sse.close();
    }
    session.sseClients.clear();
    sessions.delete(session.id);
  };

  const destroySession = (session: TerminalSession, mode: 'term' | 'kill' = 'term') => {
    if (session.flushTimer !== null) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    session.pendingOutput = '';
    session.exited = true;
    sessions.delete(session.id);
    for (const conn of [...session.wsClients]) {
      if (conn.boundSessionId === session.id) {
        conn.boundSessionId = null;
        conn.replayCursorBySession.delete(session.id);
      }
    }
    session.wsClients.clear();
    for (const sse of [...session.sseClients]) {
      sse.close();
    }
    session.sseClients.clear();
    try {
      session.pty.kill(mode);
    } catch {
      // ignore
    }
  };

  const resolveWorkingDirectory = async (rawCwd: unknown, fallbackDir?: string): Promise<string> => {
    const raw = typeof rawCwd === 'string' ? rawCwd.trim() : '';
    const candidate =
      !raw || raw === '.'
        ? (fallbackDir?.trim() || config.opencodeWorkspaceDir || os.homedir())
        : expandPath(raw);
    const stat = await fsp.stat(candidate).catch(() => null);
    if (!stat?.isDirectory()) {
      throw fail(400, 'invalid_cwd', `Invalid working directory: ${candidate}`);
    }
    return candidate;
  };

  const spawnSession = async (input: { cwd: string; cols: number; rows: number }): Promise<TerminalSession> => {
    if (sessions.size >= maxSessions) {
      throw fail(429, 'terminal_session_limit', 'Maximum terminal sessions reached');
    }
    const id = crypto.randomBytes(12).toString('base64url');
    const pathEnv = buildAugmentedPath();
    const env = buildTerminalEnv(pathEnv);

    let sessionRef: TerminalSession | null = null;
    const earlyData: string[] = [];
    let earlyExit: { exitCode: number | null; signal: string | number | null } | null = null;

    const pty = await spawner({
      cwd: input.cwd,
      cols: input.cols,
      rows: input.rows,
      env,
      onData: (chunk) => {
        if (sessionRef) enqueueSessionOutput(sessionRef, chunk);
        else earlyData.push(chunk);
      },
      onExit: (info) => {
        if (sessionRef) handleSessionExit(sessionRef, info);
        else earlyExit = info;
      },
    });

    const session: TerminalSession = {
      id,
      pty,
      cwd: input.cwd,
      cols: input.cols,
      rows: input.rows,
      lastActivity: now(),
      wsClients: new Set(),
      sseClients: new Set(),
      replay: createReplayBuffer(),
      pendingOutput: '',
      flushTimer: null,
      inCooldown: false,
      exited: false,
    };
    sessionRef = session;
    sessions.set(id, session);

    for (const chunk of earlyData) {
      enqueueSessionOutput(session, chunk);
    }
    if (earlyExit) {
      handleSessionExit(session, earlyExit);
    }

    return session;
  };

  const idleTimer = setInterval(() => {
    const ts = now();
    for (const session of [...sessions.values()]) {
      if (ts - session.lastActivity <= idleTimeoutMs) continue;
      if (session.wsClients.size > 0 || session.sseClients.size > 0) {
        session.lastActivity = ts;
        continue;
      }
      destroySession(session, 'term');
    }
  }, TERMINAL_IDLE_SWEEP_MS);
  idleTimer.unref?.();

  const readInputPayload = async (ctx: RouteContext): Promise<string> => {
    const contentType = (ctx.headers.get('content-type') ?? '').toLowerCase();
    const rawText = await ctx.request.text();
    if (!rawText) return '';
    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(rawText) as { data?: unknown };
        if (parsed && typeof parsed === 'object' && typeof parsed.data === 'string') {
          return parsed.data;
        }
      } catch {
        // Fall through to raw text
      }
    }
    return rawText;
  };

  const register = (router: GatewayRouter) => {
    router.post(
      '/api/terminal/create',
      route(async (ctx) => {
        const input = await body(ctx);
        const queryDir = ctx.query.get('directory') ?? undefined;
        const cwd = await resolveWorkingDirectory(input.cwd, queryDir);
        const cols = clampInt(input.cols, 80, MIN_COLS, MAX_COLS);
        const rows = clampInt(input.rows, 24, MIN_ROWS, MAX_ROWS);
        const session = await spawnSession({ cwd, cols, rows });
        return json({
          sessionId: session.id,
          cols: session.cols,
          rows: session.rows,
          capabilities: TERMINAL_TRANSPORT_CAPABILITIES,
        });
      }),
    );

    // Require a known terminal ID. Never enumerate writable sessions or expose process arguments.
    router.get(
      '/api/terminal/:sessionId/snapshot',
      route(async (ctx) => {
        const session = sessions.get(ctx.params.sessionId!);
        if (!session) throw fail(404, 'terminal_session_not_found', 'Terminal session not found');
        let pending = inspections.get(session);
        if (!pending) {
          pending = inspectAgent(session.pty.pid).catch(() => undefined).finally(() => inspections.delete(session));
          inspections.set(session, pending);
        }
        const agent = await pending;
        if (session.exited) throw fail(404, 'terminal_session_not_found', 'Terminal session not found');
        return json({ available: agent !== undefined, agent: agent ?? null }, 200, { 'Cache-Control': 'no-store' });
      }),
    );

    router.get(
      '/api/terminal/:sessionId/stream',
      route(async (ctx) => {
        const session = sessions.get(ctx.params.sessionId!);
        if (!session) throw fail(404, 'terminal_session_not_found', 'Terminal session not found');

        const encoder = new TextEncoder();
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        let subscriber: SseSubscriber | null = null;

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const writeLine = (line: string) => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(line));
              } catch {
                cleanup();
              }
            };
            const cleanup = () => {
              if (closed) return;
              closed = true;
              if (heartbeat) {
                clearInterval(heartbeat);
                heartbeat = null;
              }
              if (subscriber) {
                session.sseClients.delete(subscriber);
              }
              try {
                controller.close();
              } catch {
                // already closed
              }
            };

            subscriber = {
              send: (ev) => writeLine(`data: ${JSON.stringify(ev)}\n\n`),
              close: cleanup,
            };
            session.sseClients.add(subscriber);
            session.lastActivity = now();

            // Flush any buffered output so replay is up to date
            if (session.pendingOutput) flushSessionOutput(session);

            writeLine(
              `data: ${JSON.stringify({
                type: 'connected',
                runtime: runtimeName,
                ptyBackend: session.pty.backend,
              })}\n\n`,
            );
            for (const chunk of listReplayChunksSince(session.replay, 0)) {
              writeLine(`data: ${JSON.stringify({ type: 'data', data: chunk.data })}\n\n`);
            }

            heartbeat = setInterval(() => {
              writeLine(': heartbeat\n\n');
            }, 15_000);
            heartbeat.unref?.();

            ctx.request.signal.addEventListener('abort', cleanup, { once: true });
          },
          cancel() {
            closed = true;
            if (heartbeat) {
              clearInterval(heartbeat);
              heartbeat = null;
            }
            if (subscriber) {
              session.sseClients.delete(subscriber);
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      }),
    );

    router.post(
      '/api/terminal/:sessionId/input',
      route(async (ctx) => {
        const session = sessions.get(ctx.params.sessionId!);
        if (!session) throw fail(404, 'terminal_session_not_found', 'Terminal session not found');
        const data = await readInputPayload(ctx);
        if (data.length > 0) {
          session.pty.write(data);
          session.lastActivity = now();
        }
        return json({ success: true });
      }),
    );

    router.post(
      '/api/terminal/:sessionId/resize',
      route(async (ctx) => {
        const session = sessions.get(ctx.params.sessionId!);
        if (!session) throw fail(404, 'terminal_session_not_found', 'Terminal session not found');
        const input = await body(ctx);
        const rawCols = Number(input.cols);
        const rawRows = Number(input.rows);
        if (!Number.isFinite(rawCols) || !Number.isFinite(rawRows) || rawCols <= 0 || rawRows <= 0) {
          throw fail(400, 'validation_error', 'cols and rows are required');
        }
        const cols = clampInt(rawCols, session.cols, MIN_COLS, MAX_COLS);
        const rows = clampInt(rawRows, session.rows, MIN_ROWS, MAX_ROWS);
        session.pty.resize(cols, rows);
        session.cols = cols;
        session.rows = rows;
        session.lastActivity = now();
        return json({ success: true, cols, rows });
      }),
    );

    router.delete(
      '/api/terminal/:sessionId',
      route(async (ctx) => {
        const session = sessions.get(ctx.params.sessionId!);
        if (!session) throw fail(404, 'terminal_session_not_found', 'Terminal session not found');
        destroySession(session, 'term');
        return json({ success: true });
      }),
    );

    router.post(
      '/api/terminal/:sessionId/restart',
      route(async (ctx) => {
        const existing = sessions.get(ctx.params.sessionId!);
        const input = await body(ctx);
        const cwd = await resolveWorkingDirectory(input.cwd, existing?.cwd);
        const cols = clampInt(input.cols, existing?.cols ?? 80, MIN_COLS, MAX_COLS);
        const rows = clampInt(input.rows, existing?.rows ?? 24, MIN_ROWS, MAX_ROWS);
        if (existing) {
          destroySession(existing, 'term');
        }
        const next = await spawnSession({ cwd, cols, rows });
        return json({
          sessionId: next.id,
          cols: next.cols,
          rows: next.rows,
          capabilities: TERMINAL_TRANSPORT_CAPABILITIES,
        });
      }),
    );

    router.post(
      '/api/terminal/force-kill',
      route(async (ctx) => {
        const input = await body(ctx);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const targetCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
        let killedCount = 0;

        if (sessionId) {
          const s = sessions.get(sessionId);
          if (s) {
            destroySession(s, 'kill');
            killedCount = 1;
          }
        } else if (targetCwd) {
          for (const s of [...sessions.values()]) {
            if (s.cwd === targetCwd) {
              destroySession(s, 'kill');
              killedCount += 1;
            }
          }
        } else {
          for (const s of [...sessions.values()]) {
            destroySession(s, 'kill');
            killedCount += 1;
          }
        }
        return json({ success: true, killedCount });
      }),
    );

    const isExistingDir = async (dirPath: string | undefined | null): Promise<string | null> => {
      if (!dirPath || typeof dirPath !== 'string') return null;
      const trimmed = dirPath.trim();
      if (!trimmed || trimmed.includes('\0') || trimmed.length > MAX_RESOLVE_RAW_LEN) return null;
      const expanded = expandPath(trimmed);
      const st = await fsp.stat(expanded).catch(() => null);
      return st?.isDirectory() ? expanded : null;
    };

    const getCachedProcessCwd = async (pid: number): Promise<string | null> => {
      const ts = now();
      const cached = processCwdCache.get(pid);
      if (cached && cached.expiresAt > ts) return cached.cwd;
      const resolved = await resolveProcessCwd(pid).catch(() => null);
      const valid = await isExistingDir(resolved);
      processCwdCache.set(pid, { cwd: valid, expiresAt: ts + PROCESS_CWD_CACHE_TTL_MS });
      if (processCwdCache.size > 64) {
        const oldest = processCwdCache.keys().next().value;
        if (oldest !== undefined) processCwdCache.delete(oldest);
      }
      return valid;
    };

    const isHostPrivatePath = async (canonicalPath: string): Promise<boolean> => {
      const fold = (value: string) => (process.platform === 'linux' ? value : value.toLowerCase());
      const candidate = fold(canonicalPath);
      const settingsCanonical = fold(await canonicalize(config.settingsPath));
      if (candidate === settingsCanonical) return true;
      const dataDirCanonical = fold(await canonicalize(config.dataDir));
      if (!isWithin(dataDirCanonical, candidate)) return false;
      const readableSubdirs = ['attachments', 'prompt-attachments', 'exports', 'uploads'];
      for (const subdir of readableSubdirs) {
        const root = fold(await canonicalize(path.join(config.dataDir, subdir)));
        if (isWithin(root, candidate)) return false;
      }
      return true;
    };

    router.post(
      '/api/terminal/resolve-path',
      route(async (ctx) => {
        const input = await body(ctx);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const session = sessionId ? sessions.get(sessionId) : undefined;
        const osc7Dir = await isExistingDir(typeof input.osc7Cwd === 'string' ? input.osc7Cwd : undefined);
        const explicitCwd = await isExistingDir(typeof input.cwd === 'string' ? input.cwd : undefined);
        const workspaceDir = await isExistingDir(
          typeof input.workspaceDirectory === 'string' ? input.workspaceDirectory : undefined,
        );

        let activeCwd: string | null = null;
        if (session && !session.exited) {
          activeCwd = (await getCachedProcessCwd(session.pty.pid)) ?? osc7Dir ?? (await isExistingDir(session.cwd));
        }
        if (!activeCwd) {
          activeCwd = osc7Dir ?? explicitCwd ?? workspaceDir ?? (await isExistingDir(config.opencodeWorkspaceDir));
        }

        const rawCandidates = Array.isArray(input.candidates) ? input.candidates.slice(0, MAX_RESOLVE_CANDIDATES) : [];
        if (!activeCwd || rawCandidates.length === 0) {
          return json({ found: false, cwd: activeCwd ?? '' });
        }

        const workspaceCanonical = workspaceDir ? await canonicalize(workspaceDir) : null;

        for (let i = 0; i < rawCandidates.length; i += 1) {
          const item = rawCandidates[i];
          if (!item || typeof item !== 'object') continue;
          const recordItem = item as Record<string, unknown>;
          const raw = typeof recordItem.raw === 'string' ? recordItem.raw.trim() : '';
          if (!raw || raw === '.' || raw === '..' || raw.includes('\0') || raw.length > MAX_RESOLVE_RAW_LEN) {
            continue;
          }
          const isWindowsDrive = /^[a-zA-Z]:[\\/]/.test(raw);
          const isUnc = raw.startsWith('\\\\');
          const resolved =
            raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') || path.isAbsolute(raw) || isWindowsDrive || isUnc
              ? expandPath(raw)
              : path.resolve(activeCwd, raw);
          const stats = await fsp.stat(resolved).catch(() => null);
          if (!stats || (!stats.isFile() && !stats.isDirectory())) continue;

          const canonicalTarget = await canonicalize(resolved);
          if (await isHostPrivatePath(canonicalTarget)) continue;

          const relativePath =
            workspaceCanonical && isWithin(workspaceCanonical, canonicalTarget)
              ? path.relative(workspaceCanonical, canonicalTarget).split(path.sep).join('/') || '.'
              : resolved;
          const rawLine = recordItem.line;
          const rawColumn = recordItem.column;
          const line =
            typeof rawLine === 'number' && Number.isFinite(rawLine) && rawLine > 0 ? Math.floor(rawLine) : undefined;
          const column =
            typeof rawColumn === 'number' && Number.isFinite(rawColumn) && rawColumn > 0
              ? Math.floor(rawColumn)
              : undefined;
          const candidateIndex =
            typeof recordItem.index === 'number' && Number.isFinite(recordItem.index)
              ? Math.floor(recordItem.index)
              : i;

          return json({
            found: true,
            cwd: activeCwd,
            path: resolved,
            relativePath,
            kind: stats.isDirectory() ? 'directory' : 'file',
            candidateIndex,
            ...(line !== undefined ? { line } : {}),
            ...(column !== undefined ? { column } : {}),
          });
        }

        return json({ found: false, cwd: activeCwd });
      }),
    );

    // Full-duplex high-performance WebSocket v2 endpoint
    router.ws(TERMINAL_WS_PATH, {
      open(ws) {
        const conn: WsConnectionState = {
          ws,
          boundSessionId: null,
          invalidFrames: 0,
          rebindTimestamps: [],
          replayCursorBySession: new Map(),
          lastActivityAt: now(),
          closed: false,
        };
        ws.data.terminalConn = conn;
        wsConnections.add(conn);
        sendControl(conn, { t: 'ok', v: 2 });
      },

      message(ws, data) {
        const conn = ws.data.terminalConn as WsConnectionState | undefined;
        if (!conn || conn.closed) return;
        conn.lastActivityAt = now();

        if (typeof data !== 'string') {
          if (data.byteLength > TERMINAL_WS_MAX_PAYLOAD_BYTES) {
            sendControl(conn, { t: 'e', c: 'PAYLOAD_TOO_LARGE', f: true });
            conn.ws.close(1009, 'payload too large');
            return;
          }
          const control = decodeTerminalControlFrame(data);
          if (!control || typeof control.t !== 'string') {
            conn.invalidFrames += 1;
            const fatal = conn.invalidFrames >= MAX_INVALID_FRAMES;
            sendControl(conn, { t: 'e', c: 'BAD_FRAME', f: fatal });
            if (fatal) conn.ws.close(1008, 'protocol violation');
            return;
          }

          if (control.t === 'p') {
            sendControl(conn, { t: 'po', v: 2 });
            return;
          }

          if (control.t !== 'b' || typeof control.s !== 'string') {
            conn.invalidFrames += 1;
            const fatal = conn.invalidFrames >= MAX_INVALID_FRAMES;
            sendControl(conn, { t: 'e', c: 'BAD_FRAME', f: fatal });
            if (fatal) conn.ws.close(1008, 'protocol violation');
            return;
          }

          const ts = now();
          conn.rebindTimestamps = conn.rebindTimestamps.filter((t) => ts - t < REBIND_WINDOW_MS);
          if (conn.rebindTimestamps.length >= MAX_REBINDS_PER_WINDOW) {
            sendControl(conn, { t: 'e', c: 'RATE_LIMITED', f: false });
            return;
          }

          const nextSessionId = control.s.trim();
          const target = sessions.get(nextSessionId);
          if (!target) {
            unbindConnection(conn);
            sendControl(conn, { t: 'e', c: 'SESSION_NOT_FOUND', f: false });
            return;
          }

          const replaySinceRaw =
            typeof control.r === 'number' && Number.isFinite(control.r)
              ? Math.max(0, Math.trunc(control.r))
              : 0;
          const remembered = conn.replayCursorBySession.get(nextSessionId) ?? 0;
          const replaySince = Math.max(replaySinceRaw, remembered);

          conn.rebindTimestamps.push(ts);
          if (conn.boundSessionId !== nextSessionId) {
            unbindConnection(conn);
          }

          // Flush any pending coalesced output BEFORE adding conn to wsClients
          // so replay is complete and conn never receives a `d` frame before `bok`.
          if (target.pendingOutput) {
            flushSessionOutput(target);
          }

          sendControl(conn, {
            t: 'bok',
            v: 2,
            s: nextSessionId,
            runtime: runtimeName,
            ptyBackend: target.pty.backend,
          });

          for (const chunk of listReplayChunksSince(target.replay, replaySince)) {
            if (!sendDataChunk(conn, nextSessionId, chunk)) break;
          }

          conn.boundSessionId = nextSessionId;
          target.wsClients.add(conn);
          return;
        }

        // Text frame -> raw terminal stdin payload
        if (data.length === 0) return;
        if (Buffer.byteLength(data, 'utf8') > TERMINAL_WS_MAX_PAYLOAD_BYTES) {
          sendControl(conn, { t: 'e', c: 'PAYLOAD_TOO_LARGE', f: false });
          return;
        }

        if (!conn.boundSessionId) {
          sendControl(conn, { t: 'e', c: 'NOT_BOUND', f: false });
          return;
        }

        const session = sessions.get(conn.boundSessionId);
        if (!session) {
          unbindConnection(conn);
          sendControl(conn, { t: 'e', c: 'SESSION_NOT_FOUND', f: false });
          return;
        }

        try {
          session.pty.write(data);
          session.lastActivity = now();
        } catch {
          sendControl(conn, { t: 'e', c: 'WRITE_FAIL', f: false });
        }
      },

      close(ws) {
        const conn = ws.data.terminalConn as WsConnectionState | undefined;
        if (!conn) return;
        conn.closed = true;
        unbindConnection(conn);
        wsConnections.delete(conn);
      },
    });
  };

  const close = async () => {
    clearInterval(idleTimer);
    for (const session of [...sessions.values()]) {
      destroySession(session, 'kill');
    }
    for (const conn of [...wsConnections]) {
      conn.closed = true;
      try {
        conn.ws.close(1001, 'server shutting down');
      } catch {
        // ignore
      }
    }
    wsConnections.clear();
  };

  return {
    register,
    close,
    sessionCount: () => sessions.size,
  };
}
