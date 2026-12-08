import { describe, expect, it, vi } from 'vitest';
import {
  createDesktopShellLogStream,
  createShellLogFormatter,
  extractSessionBackgroundShells,
  fetchWorkspaceShells,
  formatShellBytes,
  formatShellDuration,
  highlightPlainShellLine,
  shellLogNewlines,
  summarizeShellCommand,
  type ShellLogSnapshotMeta,
} from './desktop-shell-log';
import type { Message } from './model';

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

  it('reloads full history from byte 0 on reload() and supports stop() with DELETE', async () => {
    const chunks: string[] = [];
    let resets = 0;
    let running = true;

    const request = vi.fn(async (reqPath: string, method = 'GET') => {
      if (method === 'DELETE') {
        running = false;
        return null;
      }
      if (reqPath.includes('/output?')) {
        if (reqPath.includes('cursor=0')) {
          return { data: { output: 'line-a\n', cursor: 7, size: 7, truncated: false } };
        }
        return { data: { output: running ? '' : 'stopped\n', cursor: running ? 7 : 15, size: running ? 7 : 15, truncated: false } };
      }
      return {
        data: {
          id: 'sh_live',
          status: running ? 'running' : 'exited',
          exit: running ? undefined : 143,
          command: 'bun run dev',
          cwd: '/repo',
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
      onMeta: () => {},
    });

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(chunks.join('')).toBe('line-a\r\n');

    stream.reload();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(resets).toBe(1);
    expect(chunks.join('')).toBe('line-a\r\n');

    const ok = await stream.stop();
    await new Promise(resolve => setTimeout(resolve, 20));
    stream.dispose();

    expect(ok).toBe(true);
    expect(chunks.join('')).toBe('line-a\r\nstopped\r\n');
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

  it('extracts historical background shells from session transcript messages', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'assistant',
        text: '',
        reasoning: '',
        error: '',
        files: [],
        cards: [],
        tools: [
          {
            id: 'p1',
            type: 'tool',
            tool: 'shell',
            state: {
              status: 'completed',
              input: { command: 'bun run dev' },
              output: 'Command moved to the background (shell ID: sh_bg_1).\nOutput is streaming to: /tmp/a.out',
              metadata: { shellID: 'sh_bg_1', background: true },
              time: { start: 1000, end: 2000 },
            },
          },
        ],
      },
    ];

    const extracted = extractSessionBackgroundShells(messages, '/repo');
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      id: 'sh_bg_1',
      command: 'bun run dev',
      directory: '/repo',
      status: 'exited',
    });
  });

  it('extracts fallback output and exit status from <background-result kind="shell"> synthetic messages', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'assistant',
        text: '',
        reasoning: '',
        error: '',
        files: [],
        cards: [],
        tools: [
          {
            id: 'p1',
            type: 'tool',
            tool: 'shell',
            state: {
              status: 'completed',
              input: { command: 'bun run --cwd packages/nsh test' },
              output: 'Command moved to the background (shell ID: sh_bg_2).',
              metadata: { shellID: 'sh_bg_2', background: true },
              time: { start: 1000, end: 1500 },
            },
          },
        ],
      },
      {
        id: 'm2',
        role: 'user',
        text: '<background-result kind="shell" id="sh_bg_2" state="completed" command="bun run --cwd packages/nsh test" exit="1">\nRUN v4.1.11\n1 failed\n</background-result>',
        reasoning: '',
        error: '',
        files: [],
        cards: [],
        tools: [],
        time: { created: 5000 },
      },
    ];

    const extracted = extractSessionBackgroundShells(messages, '/repo');
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      id: 'sh_bg_2',
      command: 'bun run --cwd packages/nsh test',
      status: 'exited',
      exitCode: 1,
      completedAt: 5000,
      fallbackOutput: 'RUN v4.1.11\n1 failed\n',
    });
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
