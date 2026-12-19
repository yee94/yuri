import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { GatewayRouter, RouteContext, RouteTier } from '../../core/router.ts';
import { body, fail, json, route } from '../workspace/http.ts';

export const HOST_EXEC_LIMITS = {
  commandMax: 8192,
  timeoutMin: 1000,
  timeoutMax: 120_000,
  timeoutDefault: 30_000,
  outputMin: 1024,
  outputMax: 262_144,
  outputDefault: 32_768,
} as const;

const KILL_GRACE_MS = 500;
const CLOSE_GRACE_MS = 200;

export interface HostExecInput {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface HostExecResult {
  /** True only when the command exited with code 0 and was not killed by the timeout. */
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Either stream exceeded `maxOutputBytes` (each stream is capped separately). */
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly cwd: string;
}

export interface HostExecRouteDeps {
  /** Defaults to requiring an authenticated, non-anonymous caller. */
  readonly authorize?: (ctx: RouteContext) => boolean;
}

interface NormalizedExecInput {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}

const invalid = (message: string) => fail(400, 'validation_error', message);

function clampNumber(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${name} must be a number`);
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeHostExecInput(input: unknown): NormalizedExecInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Request body must be a JSON object');
  const source = input as Record<string, unknown>;
  const { command } = source;
  if (typeof command !== 'string' || !command.trim()) throw invalid('command is required');
  if (command.length > HOST_EXEC_LIMITS.commandMax) throw invalid(`command must be at most ${HOST_EXEC_LIMITS.commandMax} characters`);
  if (command.includes('\0')) throw invalid('command must not contain NUL bytes');

  return {
    command,
    cwd: hostCwd(source.cwd),
    timeoutMs: clampNumber(source.timeoutMs, 'timeoutMs', HOST_EXEC_LIMITS.timeoutMin, HOST_EXEC_LIMITS.timeoutMax, HOST_EXEC_LIMITS.timeoutDefault),
    maxOutputBytes: clampNumber(source.maxOutputBytes, 'maxOutputBytes', HOST_EXEC_LIMITS.outputMin, HOST_EXEC_LIMITS.outputMax, HOST_EXEC_LIMITS.outputDefault),
  };
}

export function hostCwd(value: unknown) {
  const cwd = value ?? os.homedir();
  if (typeof cwd !== 'string' || !cwd.trim()) throw invalid('cwd must be a non-empty string');
  if (cwd.includes('\0')) throw invalid('cwd must not contain NUL bytes');
  if (!path.isAbsolute(cwd)) throw invalid('cwd must be an absolute path');
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(cwd).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) throw invalid('cwd is not an existing directory');

  return cwd;
}

function shellInvocation(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: process.env.ComSpec || 'cmd.exe', args: ['/c', command] };
  const bash = ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash'].find((candidate) => fs.existsSync(candidate));
  return bash ? { file: bash, args: ['-lc', command] } : { file: '/bin/sh', args: ['-c', command] };
}

class OutputCollector {
  private readonly decoder = new StringDecoder('utf8');
  private text = '';
  private bytes = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer) {
    if (this.truncated) return;
    const room = this.limit - this.bytes;
    if (chunk.length <= room) {
      this.bytes += chunk.length;
      this.text += this.decoder.write(chunk);
      return;
    }
    this.truncated = true;
    // A multi-byte character cut by the limit stays buffered in the decoder and is dropped.
    this.text += this.decoder.write(chunk.subarray(0, Math.max(0, room)));
    this.bytes = this.limit;
  }

  finish(): string {
    if (!this.truncated) this.text += this.decoder.end();
    return this.text;
  }
}

export async function runHostExec(input: HostExecInput, signal?: AbortSignal): Promise<HostExecResult> {
  const normalized = normalizeHostExecInput(input);
  return runHostProcess(shellInvocation(normalized.command), normalized, signal);
}

export function runHostProcess(invocation: { file: string; args: string[] }, normalized: Omit<NormalizedExecInput, 'command'>, signal?: AbortSignal): Promise<HostExecResult> {
  if (signal?.aborted) throw fail(499, 'aborted', 'Request aborted');
  const { cwd, timeoutMs, maxOutputBytes } = normalized;
  const startedAt = Date.now();
  const posix = process.platform !== 'win32';

  return new Promise<HostExecResult>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.file, invocation.args, {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: posix,
      });
    } catch {
      reject(fail(500, 'spawn_failed', 'Failed to start command'));
      return;
    }

    const stdout = new OutputCollector(maxOutputBytes);
    const stderr = new OutputCollector(maxOutputBytes);
    let timedOut = false;
    let settled = false;
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;

    const cleanup = () => {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        ok: exitCode === 0 && !timedOut,
        exitCode,
        signal: exitSignal,
        stdout: stdout.finish(),
        stderr: stderr.finish(),
        truncated: stdout.truncated || stderr.truncated,
        timedOut,
        durationMs: Date.now() - startedAt,
        cwd,
      });
    };

    const send = (sig: NodeJS.Signals) => {
      try {
        if (posix && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };

    const terminate = () => {
      if (exited || killTimer) return;
      send('SIGTERM');
      killTimer = setTimeout(() => send('SIGKILL'), KILL_GRACE_MS);
    };

    const deadline = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    const onAbort = () => terminate();
    signal?.addEventListener('abort', onAbort, { once: true });

    // Pipes are always drained so a chatty child never blocks on a full buffer, even past the cap.
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));

    child.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(fail(500, 'spawn_failed', 'Failed to start command'));
    });
    child.on('exit', (code, sig) => {
      exited = true;
      exitCode = code;
      exitSignal = sig;
      // Background grandchildren can keep the pipes open forever; do not wait on them past a short grace.
      closeTimer = setTimeout(finish, CLOSE_GRACE_MS);
    });
    child.on('close', finish);
  });
}

const defaultAuthorize = (ctx: RouteContext): boolean =>
  Boolean(ctx.auth?.authenticated) && ctx.auth?.method !== 'none' && ctx.auth?.method !== 'url-token';

export function registerHostExecRoute(router: GatewayRouter, deps: HostExecRouteDeps = {}, tier?: RouteTier): void {
  const authorize = deps.authorize ?? defaultAuthorize;
  router.post(
    '/api/yuri/host/exec',
    route(async (ctx) => {
      if (!authorize(ctx)) throw fail(401, 'unauthorized', 'Unauthorized');
      const input = await body(ctx, 64 * 1024);
      return json(await runHostExec(input as unknown as HostExecInput, ctx.request.signal));
    }),
    tier,
  );
}
