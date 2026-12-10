import { describe, expect, it, vi } from 'vitest';
import {
  createDesktopShellLogStream,
  createShellLogFormatter,
  fetchWorkspaceShells,
  formatShellBytes,
  formatShellDuration,
  highlightPlainShellLine,
  isShellNotFoundError,
  shellLogNewlines,
  stopWorkspaceShell,
  summarizeShellCommand,
  type ShellLogSnapshotMeta,
} from './desktop-shell-log';

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

describe('desktop-shell-log', () => {
  it('converts bare LF to CRLF while preserving CRLF, CR progress bars, and cross-chunk CR', () => {
    expect(shellLogNewlines('\x1b[32mOK\x1b[0m\nnext\n')).toBe('\x1b[32mOK\x1b[0m\r\nnext\r\n');
    expect(shellLogNewlines('one\r\ntwo\rprogress 50%')).toBe('one\r\ntwo\rprogress 50%');
    expect(shellLogNewlines('\ncontinued\n', true)).toBe('\ncontinued\r\n');
  });

  it('formats command summaries, byte sizes, and elapsed durations cleanly', () => {
    expect(summarizeShellCommand('  bun run dev\nsecond line')).toBe('bun run dev');
    expect(summarizeShellCommand('', 'Agent Shell')).toBe('Agent Shell');
    expect(formatShellBytes(0)).toBe('0 B');
    expect(formatShellBytes(512)).toBe('512 B');
    expect(formatShellBytes(2048)).toBe('2.0 KB');
    expect(formatShellBytes(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatShellDuration(1000, 45_000)).toBe('44s');
    expect(formatShellDuration(0, 125_000)).toBe('');
    expect(formatShellDuration(1000, 126_000)).toBe('2m 05s');
  });

  it('eagerly drains multi-page history immediately without waiting between catch-up pages', async () => {
    const chunks: string[] = [];
    const metas: ShellLogSnapshotMeta[] = [];
    const requests: string[] = [];

    const request = vi.fn(async (reqPath: string) => {
      requests.push(reqPath);
      if (reqPath.includes('/output?')) {
        if (reqPath.includes('cursor=0')) {
          return { data: { output: 'page1\n', cursor: 6, size: 18, truncated: false } };
        }
        if (reqPath.includes('cursor=6')) {
          return { data: { output: 'page2\r', cursor: 12, size: 18, truncated: false } };
        }
        return { data: { output: '\npage3\n', cursor: 18, size: 18, truncated: false } };
      }
      return {
        data: {
          id: 'sh_1',
          status: 'exited',
          exit: 0,
          command: 'cargo test --all',
          cwd: '/repo',
          time: { started: 1000, completed: 5000 },
        },
      };
    });

    const stream = createDesktopShellLogStream({
      id: 'sh_1',
      directory: '/repo',
      request,
      onReset: () => {},
      onChunk: data => chunks.push(data),
      onMeta: meta => metas.push(meta),
    });

    // Wait microtasks only (no timers needed for multi-page catch-up!)
    await new Promise(resolve => setTimeout(resolve, 20));
    stream.dispose();

    expect(chunks.join('')).toBe('page1\r\npage2\r\npage3\r\n');
    expect(metas.at(-1)).toMatchObject({
      status: 'exited',
      exitCode: 0,
      command: 'cargo test --all',
      cursor: 18,
      size: 18,
    });
    expect(requests.filter(r => r.includes('/output?')).length).toBe(3);
  });

  it('reloads full history from byte 0 on reload() and settles to cancelled on DELETE (204) without 404 polling', async () => {
    const chunks: string[] = [];
    const metas: ShellLogSnapshotMeta[] = [];
    let resets = 0;
    let deleted = false;
    let getsAfterDelete = 0;

    const request = vi.fn(async (reqPath: string, method = 'GET') => {
      if (method === 'DELETE') {
        deleted = true;
        return null;
      }
      if (deleted) {
        getsAfterDelete += 1;
        throw Object.assign(new Error('HTTP 404: Shell not found'), { status: 404 });
      }
      if (reqPath.includes('/output?')) {
        if (reqPath.includes('cursor=0')) {
          return { data: { output: 'line-a\n', cursor: 7, size: 7, truncated: false } };
        }
        return { data: { output: '', cursor: 7, size: 7, truncated: false } };
      }
      return {
        data: {
          id: 'sh_live',
          status: 'running',
          command: 'bun run dev',
          cwd: '/repo',
          time: { started: 1000 },
        },
      };
    });

    const stream = createDesktopShellLogStream({
      id: 'sh_live',
      directory: '/repo',
      request,
      onReset: () => {
        resets += 1;
        chunks.length = 0;
      },
      onChunk: data => chunks.push(data),
      onMeta: meta => metas.push(meta),
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(chunks.join('')).toBe('line-a\r\n');

    stream.reload();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resets).toBe(1);
    expect(chunks.join('')).toBe('line-a\r\n');

    const ok = await stream.stop();
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(ok).toBe(true);
    expect(metas.at(-1)).toMatchObject({ status: 'cancelled', cursor: 7, size: 7 });
    expect(metas.at(-1)?.completedAt).toBeTypeOf('number');
    expect(getsAfterDelete).toBe(0);
    // Calling reload() after cancelled must keep existing buffered output instead of wiping it to 404.
    stream.reload();
    expect(resets).toBe(1);
    expect(chunks.join('')).toBe('line-a\r\n');
    stream.dispose();
  });

  it('prevents an in-flight poll from overwriting cancelled state after stop()', async () => {
    const metas: ShellLogSnapshotMeta[] = [];
    let pollCount = 0;
    let releaseStalePoll: ((value: unknown) => void) | null = null;

    const request = vi.fn(async (reqPath: string, method = 'GET') => {
      if (method === 'DELETE') {
        return { status: 204, body: null };
      }
      if (reqPath.includes('/output?')) {
        return { data: { output: pollCount === 1 ? 'hello\n' : '', cursor: 6, size: 6, truncated: false } };
      }
      pollCount += 1;
      if (pollCount === 1) {
        return { data: { id: 'sh_race', status: 'running', command: 'sleep 60', cwd: '/repo', time: { started: 1000 } } };
      }
      return await new Promise(resolve => {
        releaseStalePoll = resolve;
      });
    });

    const stream = createDesktopShellLogStream({
      id: 'sh_race',
      directory: '/repo',
      request,
      onReset: () => {},
      onChunk: () => {},
      onMeta: meta => metas.push(meta),
    });

    // Wait for initial poll and second in-flight poll (~450ms)
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(releaseStalePoll).not.toBeNull();

    const ok = await stream.stop();
    expect(ok).toBe(true);
    expect(metas.at(-1)?.status).toBe('cancelled');

    // Late stale poll resolves with running — must be ignored because epoch advanced.
    releaseStalePoll?.({
      data: { id: 'sh_race', status: 'running', command: 'sleep 60', cwd: '/repo', time: { started: 1000 } },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(metas.at(-1)?.status).toBe('cancelled');
    stream.dispose();
  });

  it('converges to exited and stops polling when a previously active shell returns 404', async () => {
    const metas: ShellLogSnapshotMeta[] = [];
    let infoCalls = 0;

    const request = vi.fn(async (reqPath: string) => {
      if (reqPath.includes('/output?')) {
        return { data: { output: 'chunk-1\n', cursor: 8, size: 8, truncated: false } };
      }
      infoCalls += 1;
      if (infoCalls === 1) {
        return { data: { id: 'sh_vanish', status: 'running', command: 'make', cwd: '/repo', time: { started: 1000 } } };
      }
      throw Object.assign(new Error('HTTP 404: NotFoundError'), { status: 404 });
    });

    const stream = createDesktopShellLogStream({
      id: 'sh_vanish',
      directory: '/repo',
      request,
      onReset: () => {},
      onChunk: () => {},
      onMeta: meta => metas.push(meta),
    });

    await new Promise(resolve => setTimeout(resolve, 520));
    expect(metas.at(-1)).toMatchObject({ status: 'exited', cursor: 8, size: 8 });
    expect(metas.at(-1)?.completedAt).toBeTypeOf('number');
    const callsAfterSettle = infoCalls;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(infoCalls).toBe(callsAfterSettle);
    stream.dispose();
  });

  it('handles markExternalExit for both killed/deleted and natural exit events, plus stopWorkspaceShell 404 idempotency', async () => {
    const chunks: string[] = [];
    const metas: ShellLogSnapshotMeta[] = [];
    let exited = false;

    const request = vi.fn(async (reqPath: string) => {
      if (reqPath.includes('/output?')) {
        if (!exited) return { data: { output: 'start\n', cursor: 6, size: 6, truncated: false } };
        return { data: { output: 'done\n', cursor: 11, size: 11, truncated: false } };
      }
      return {
        data: {
          id: 'sh_ext',
          status: exited ? 'exited' : 'running',
          exit: exited ? 0 : undefined,
          command: 'echo hi',
          cwd: '/repo',
          time: { started: 1000, ...(exited ? { completed: 2000 } : {}) },
        },
      };
    });

    const stream = createDesktopShellLogStream({
      id: 'sh_ext',
      directory: '/repo',
      request,
      onReset: () => {},
      onChunk: data => chunks.push(data),
      onMeta: meta => metas.push(meta),
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(metas.at(-1)?.status).toBe('running');

    exited = true;
    stream.markExternalExit?.({ status: 'exited', exitCode: 0 });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(metas.at(-1)).toMatchObject({ status: 'exited', exitCode: 0, cursor: 11 });
    expect(chunks.join('')).toContain('done\r\n');
    stream.dispose();

    expect(isShellNotFoundError(Object.assign(new Error('nope'), { status: 404 }))).toBe(true);
    expect(isShellNotFoundError(new Error('HTTP 500: fail'))).toBe(false);
    expect(await stopWorkspaceShell(async () => ({ status: 204, body: null }), 'sh_1', '/repo')).toBe(true);
    expect(
      await stopWorkspaceShell(
        async () => {
          throw Object.assign(new Error('HTTP 404: not found'), { status: 404 });
        },
        'sh_1',
        '/repo',
      ),
    ).toBe(true);
    expect(
      await stopWorkspaceShell(
        async () => {
          throw Object.assign(new Error('HTTP 500: boom'), { status: 500 });
        },
        'sh_1',
        '/repo',
      ),
    ).toBe(false);
  });

  it('keeps stream running and returns false when DELETE fails with a non-404 error', async () => {
    const metas: ShellLogSnapshotMeta[] = [];

    const request = vi.fn(async (reqPath: string, method = 'GET') => {
      if (method === 'DELETE') {
        throw Object.assign(new Error('HTTP 500: Internal error'), { status: 500 });
      }
      if (reqPath.includes('/output?')) {
        return { data: { output: 'still-going\n', cursor: 12, size: 12, truncated: false } };
      }
      return {
        data: {
          id: 'sh_err',
          status: 'running',
          command: 'tail -f log',
          cwd: '/repo',
          time: { started: 1000 },
        },
      };
    });

    const stream = createDesktopShellLogStream({
      id: 'sh_err',
      directory: '/repo',
      request,
      onReset: () => {},
      onChunk: () => {},
      onMeta: meta => metas.push(meta),
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(metas.at(-1)?.status).toBe('running');
    const ok = await stream.stop();
    expect(ok).toBe(false);
    expect(metas.at(-1)?.status).toBe('running');
    stream.dispose();
  });

  it('falls back to transcript output when OpenCode shell file is already pruned (404)', async () => {
    const chunks: string[] = [];
    const metas: ShellLogSnapshotMeta[] = [];

    const stream = createDesktopShellLogStream({
      id: 'sh_old',
      directory: '/repo',
      initialCommand: 'npm run build',
      fallbackOutput: 'built in 1.2s\n',
      request: async () => {
        throw new Error('HTTP 404: shell not found');
      },
      onReset: () => {},
      onChunk: data => chunks.push(data),
      onMeta: meta => metas.push(meta),
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    stream.dispose();

    expect(stripAnsi(chunks.join(''))).toBe('built in 1.2s\r\n');
    expect(chunks.join('')).toContain('\x1b[2m1.2s\x1b[0m');
    expect(metas.at(-1)?.status).toBe('exited');
  });

  it('unwraps native runtime.request { status, body } envelopes cleanly for shell list and output', async () => {
    const request = vi.fn(async (reqPath: string) => {
      if (reqPath.startsWith('/api/shell?')) {
        return {
          status: 200,
          body: {
            location: { directory: '/repo' },
            data: [
              {
                id: 'sh_env_1',
                status: 'exited',
                exit: 1,
                command: 'bun run --cwd packages/nsh test',
                cwd: '/repo',
                time: { started: 1000, completed: 4000 },
              },
            ],
          },
        };
      }
      if (reqPath.includes('/output?')) {
        return {
          status: 200,
          body: {
            location: { directory: '/repo' },
            data: { output: 'PASS 10 tests\n', cursor: 14, size: 14, truncated: false },
          },
        };
      }
      return {
        status: 200,
        body: {
          location: { directory: '/repo' },
          data: {
            id: 'sh_env_1',
            status: 'exited',
            exit: 0,
            command: 'bun run --cwd packages/nsh test',
            cwd: '/repo',
            time: { started: 1000, completed: 4000 },
          },
        },
      };
    });

    const list = await fetchWorkspaceShells(request, '/repo');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'sh_env_1', status: 'exited', exitCode: 1 });

    const chunks: string[] = [];
    const metas: ShellLogSnapshotMeta[] = [];
    const stream = createDesktopShellLogStream({
      id: 'sh_env_1',
      directory: '/repo',
      request,
      onReset: () => {},
      onChunk: data => chunks.push(data),
      onMeta: meta => metas.push(meta),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    stream.dispose();

    expect(stripAnsi(chunks.join(''))).toBe('PASS 10 tests\r\n');
    expect(chunks.join('')).toContain('\x1b[32mPASS\x1b[0m');
    expect(metas.at(-1)).toMatchObject({ status: 'exited', exitCode: 0, size: 14 });
  });

  it('highlights plain-text Vitest/CLI lines cleanly while preserving native ANSI verbatim', () => {
    const vitestLine = ' ❯ |@yuriai/nsh| packages/nsh/desktop-app.test.ts (9 tests | 9 failed) 63ms';
    const colored = highlightPlainShellLine(vitestLine);
    expect(stripAnsi(colored)).toBe(vitestLine);
    expect(colored).toContain('\x1b[33m❯\x1b[0m');
    expect(colored).toContain('\x1b[36m@yuriai/nsh\x1b[0m');
    expect(colored).toContain('\x1b[2mpackages/nsh/\x1b[0m\x1b[1mdesktop-app.test.ts\x1b[0m');
    expect(colored).toContain('\x1b[1;31m9 failed\x1b[0m');
    expect(colored).toContain('\x1b[2m63ms\x1b[0m');

    const nativeAnsi = '\x1b[35mcustom-color\x1b[0m packages/nsh/a.ts';
    expect(highlightPlainShellLine(nativeAnsi)).toBe(nativeAnsi);
    expect(highlightPlainShellLine('plain text without tokens')).toBe('plain text without tokens');

    const fmt = createShellLogFormatter();
    const first = fmt.push(' ✓ packages/nsh/a.');
    const second = fmt.push('test.ts (2 passed)\n');
    expect(first).toContain('\x1b[1;32m✓\x1b[0m');
    expect(second).toContain('\r\x1b[2K');
    expect(second).toContain('\x1b[1ma.test.ts\x1b[0m');
    expect(second).toContain('\x1b[32m2 passed\x1b[0m');
  });
});
