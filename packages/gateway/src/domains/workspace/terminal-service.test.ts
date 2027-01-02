import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { buildGatewayConfig } from '../../core/config.ts';
import { GatewayRouter, type RouteContext } from '../../core/router.ts';
import { startGatewayServer, type GatewayServerController } from '../../server.ts';
import {
  createTerminalService,
  decodeTerminalControlFrame,
  encodeTerminalControlFrame,
  TERMINAL_WS_PATH,
  type PtyHandle,
  type PtySpawnOptions,
} from './terminal-service.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSpawner() {
  const spawned: Array<{
    options: PtySpawnOptions;
    written: string[];
    resizes: Array<{ cols: number; rows: number }>;
    killed: Array<'term' | 'kill'>;
    emitData: (chunk: string) => void;
    emitExit: (exitCode: number | null, signal?: string | number | null) => void;
  }> = [];

  const spawner = async (options: PtySpawnOptions): Promise<PtyHandle> => {
    const rec = {
      options,
      written: [] as string[],
      resizes: [] as Array<{ cols: number; rows: number }>,
      killed: [] as Array<'term' | 'kill'>,
      emitData: (chunk: string) => options.onData(chunk),
      emitExit: (exitCode: number | null, signal: string | number | null = null) =>
        options.onExit({ exitCode, signal }),
    };
    spawned.push(rec);
    return {
      pid: 40_000 + spawned.length,
      backend: 'mock-pty',
      write: (data) => {
        rec.written.push(data);
      },
      resize: (cols, rows) => {
        rec.resizes.push({ cols, rows });
      },
      kill: (mode = 'term') => {
        rec.killed.push(mode);
      },
    };
  };

  return { spawner, spawned };
}

describe('terminal-service (unit)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('handles HTTP lifecycle, dual input formats (JSON + text/plain), resize, restart, and force-kill', async () => {
    const dir = makeTempDir('yuri-term-unit-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const config = buildGatewayConfig({ dataDir: dir, opencodeWorkspaceDir: dir });
    const mock = createMockSpawner();
    const svc = createTerminalService({ config, spawner: mock.spawner });
    cleanups.push(() => svc.close());

    const router = new GatewayRouter();
    svc.register(router);

    const call = (reqPath: string, init?: RequestInit) =>
      Effect.runPromise(router.handle(new Request(`http://127.0.0.1${reqPath}`, init)));

    // 1. Create with '.' resolves to workspace dir
    const createRes = await call('/api/terminal/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: '.', cols: 110, rows: 30 }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      sessionId: string;
      cols: number;
      rows: number;
      capabilities: { stream: { preferred: string; ws: { path: string; v: number } } };
    };
    expect(created.sessionId).toBeTruthy();
    expect(created.cols).toBe(110);
    expect(created.rows).toBe(30);
    expect(created.capabilities.stream.preferred).toBe('ws');
    expect(created.capabilities.stream.ws.path).toBe(TERMINAL_WS_PATH);
    expect(mock.spawned[0]!.options.cwd).toBe(dir);

    // 2. HTTP input supports both text/plain (Web UI) and application/json (NSH desktop bridge)
    const plainIn = await call(`/api/terminal/${created.sessionId}/input`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'ls -la\n',
    });
    expect(plainIn.status).toBe(200);

    const jsonIn = await call(`/api/terminal/${created.sessionId}/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'pwd\n' }),
    });
    expect(jsonIn.status).toBe(200);
    expect(mock.spawned[0]!.written).toEqual(['ls -la\n', 'pwd\n']);

    // 3. Resize
    const resizeRes = await call(`/api/terminal/${created.sessionId}/resize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cols: 140, rows: 42 }),
    });
    expect(resizeRes.status).toBe(200);
    expect(mock.spawned[0]!.resizes).toEqual([{ cols: 140, rows: 42 }]);

    // 4. Restart kills old session and spawns a new one
    const restartRes = await call(`/api/terminal/${created.sessionId}/restart`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: dir, cols: 90, rows: 25 }),
    });
    expect(restartRes.status).toBe(200);
    const restarted = (await restartRes.json()) as { sessionId: string };
    expect(restarted.sessionId).not.toBe(created.sessionId);
    expect(mock.spawned[0]!.killed).toEqual(['term']);

    // 5. Force-kill removes remaining session
    const fkRes = await call('/api/terminal/force-kill', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(fkRes.status).toBe(200);
    expect(await fkRes.json()).toEqual({ success: true, killedCount: 1 });
    expect(svc.sessionCount()).toBe(0);
  });

  it('isolates terminal input and socket binding between workspace owners and retires owned processes', async () => {
    const dir = makeTempDir('yuri-term-scope-');
    const mock = createMockSpawner();
    const svc = createTerminalService({ config: buildGatewayConfig({ dataDir: dir }), spawner: mock.spawner });
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }), () => svc.close());
    const router = new GatewayRouter();
    svc.register(router, ctx => ctx.headers.get('owner')!);
    const call = (owner: string, path: string) => Effect.runPromise(router.handle(new Request('http://local/api/terminal/' + path, {
      method: 'POST', headers: { owner, 'content-type': 'application/json' }, body: JSON.stringify({ cwd: dir, data: 'ok' }),
    })));
    const { sessionId } = await (await call('a','create')).json() as { sessionId: string };
    expect((await call('b', sessionId + '/input')).status).toBe(404);
    expect((await call('a', sessionId + '/input')).status).toBe(200);
    const frames: unknown[] = [];
    const ws = { id: 'b', path: TERMINAL_WS_PATH, data: { terminalOwner: 'b' }, close() {},
      send(frame: string | Uint8Array) { if (typeof frame !== 'string') frames.push(decodeTerminalControlFrame(frame)); } };
    const handler = router.matchWs(TERMINAL_WS_PATH)!.handler;
    await handler.open!(ws, {} as RouteContext);
    await handler.message!(ws, encodeTerminalControlFrame({ t: 'b', s: sessionId }));
    expect(frames.at(-1)).toMatchObject({ c: 'SESSION_NOT_FOUND' });
    svc.retireScoped();
    expect(svc.sessionCount()).toBe(0);
  });

  it('guarantees bok precedes replay data frames and coalesces burst output', async () => {
    const dir = makeTempDir('yuri-term-ws-unit-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const config = buildGatewayConfig({ dataDir: dir, opencodeWorkspaceDir: dir });
    const mock = createMockSpawner();
    const svc = createTerminalService({ config, spawner: mock.spawner });
    cleanups.push(() => svc.close());

    const router = new GatewayRouter();
    svc.register(router);

    const createRes = await Effect.runPromise(
      router.handle(
        new Request('http://127.0.0.1/api/terminal/create', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cwd: dir, cols: 80, rows: 24 }),
        }),
      ),
    );
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    // Emit early prompt + burst output BEFORE client binds
    mock.spawned[0]!.emitData('prompt$ ');
    mock.spawned[0]!.emitData('chunk-a');
    mock.spawned[0]!.emitData('chunk-b');

    const matched = router.matchWs(TERMINAL_WS_PATH);
    expect(matched).not.toBeNull();

    const sent: Array<Record<string, unknown>> = [];
    const fakeWs = {
      id: 'ws-1',
      path: TERMINAL_WS_PATH,
      data: {} as Record<string, unknown>,
      send: (frame: string | Uint8Array) => {
        if (frame instanceof Uint8Array) {
          const decoded = decodeTerminalControlFrame(frame);
          if (decoded) sent.push(decoded);
        }
      },
      close: () => {},
    };

    matched!.handler.open?.(fakeWs, {} as never);
    expect(sent[0]).toEqual({ t: 'ok', v: 2 });

    // Bind session
    matched!.handler.message?.(fakeWs, encodeTerminalControlFrame({ t: 'b', s: sessionId, r: 0, v: 2 }));

    // bok MUST arrive before any data frame
    expect(sent[1]?.t).toBe('bok');
    expect(sent[1]?.s).toBe(sessionId);
    const replayData = sent
      .slice(2)
      .filter((f) => f.t === 'd')
      .map((f) => f.d)
      .join('');
    expect(replayData).toBe('prompt$ chunk-achunk-b');

    // Ping -> pong
    matched!.handler.message?.(fakeWs, encodeTerminalControlFrame({ t: 'p', v: 2 }));
    expect(sent.at(-1)).toEqual({ t: 'po', v: 2 });

    // Raw text frame writes directly to PTY
    matched!.handler.message?.(fakeWs, 'echo hi\n');
    expect(mock.spawned[0]!.written).toEqual(['echo hi\n']);

    // Exit notifies bound WS client
    mock.spawned[0]!.emitExit(0, null);
    expect(sent.at(-1)).toMatchObject({ t: 'x', v: 2, s: sessionId, exitCode: 0 });
  });

  it('resolves terminal file candidates against live process cwd, osc7 fallback, and private-path guard', async () => {
    const root = makeTempDir('yuri-term-resolve-');
    const dataDir = makeTempDir('yuri-term-data-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const subDir = path.join(root, 'packages', 'nsh');
    fs.mkdirSync(subDir, { recursive: true });
    const targetFile = path.join(subDir, 'desktop-chat.tsx');
    const spacedFile = path.join(subDir, 'My Notes.md');
    fs.writeFileSync(targetFile, 'export const ok = true;\n');
    fs.writeFileSync(spacedFile, '# hello\n');
    const privateSecret = path.join(dataDir, 'settings.json');
    fs.writeFileSync(privateSecret, '{"token":"secret"}\n');

    let liveCwd: string | null = subDir;
    const config = buildGatewayConfig({ dataDir, opencodeWorkspaceDir: root });
    const mock = createMockSpawner();
    const svc = createTerminalService({
      config,
      spawner: mock.spawner,
      resolveProcessCwd: async () => liveCwd,
    });
    cleanups.push(() => svc.close());

    const router = new GatewayRouter();
    svc.register(router);

    const call = (reqPath: string, init?: RequestInit) =>
      Effect.runPromise(router.handle(new Request(`http://127.0.0.1${reqPath}`, init)));

    const createRes = await call('/api/terminal/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: root, cols: 80, rows: 24 }),
    });
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    // 1. Live process cwd beats initial session cwd (user ran `cd packages/nsh && ls`)
    const hitRes = await call('/api/terminal/resolve-path', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        cwd: root,
        workspaceDirectory: root,
        candidates: [
          { raw: 'nonexistent.ts', index: 0 },
          { raw: 'desktop-chat.tsx', line: 42, column: 7, index: 1 },
        ],
      }),
    });
    expect(hitRes.status).toBe(200);
    const hit = (await hitRes.json()) as Record<string, unknown>;
    expect(hit).toEqual({
      found: true,
      cwd: subDir,
      path: targetFile,
      relativePath: 'packages/nsh/desktop-chat.tsx',
      kind: 'file',
      candidateIndex: 1,
      line: 42,
      column: 7,
    });

    // 2. Handles filenames with spaces when passed as a candidate
    const spacedRes = await call('/api/terminal/resolve-path', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        workspaceDirectory: root,
        candidates: [{ raw: 'My Notes.md', index: 0 }],
      }),
    });
    const spaced = (await spacedRes.json()) as Record<string, unknown>;
    expect(spaced.found).toBe(true);
    expect(spaced.relativePath).toBe('packages/nsh/My Notes.md');

    // 3. Rejects '.'/'..' and host-private settings file
    const deniedRes = await call('/api/terminal/resolve-path', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        workspaceDirectory: root,
        candidates: [
          { raw: '.', index: 0 },
          { raw: '..', index: 1 },
          { raw: privateSecret, index: 2 },
        ],
      }),
    });
    const denied = (await deniedRes.json()) as Record<string, unknown>;
    expect(denied.found).toBe(false);

    // 4. Falls back to osc7Cwd when sessionId is absent (read-only shell log tab)
    liveCwd = null;
    const oscRes = await call('/api/terminal/resolve-path', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        osc7Cwd: subDir,
        cwd: root,
        workspaceDirectory: root,
        candidates: [{ raw: 'desktop-chat.tsx', index: 0 }],
      }),
    });
    const osc = (await oscRes.json()) as Record<string, unknown>;
    expect(osc.found).toBe(true);
    expect(osc.relativePath).toBe('packages/nsh/desktop-chat.tsx');
  });
});

const isBunPosix =
  typeof (globalThis as Record<string, unknown>).Bun !== 'undefined' && process.platform !== 'win32';

describe.skipIf(!isBunPosix)('terminal-service (live Bun native PTY + Gateway WS v2 E2E)', () => {
  let server: GatewayServerController | null = null;
  let tmpDir = '';

  afterEach(async () => {
    if (server) {
      await server.stop({ exitProcess: false, forceCloseConnections: true });
      server = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  it('runs a real interactive shell over /api/terminal/ws with resize, UTF-8, and clean exit', async () => {
    tmpDir = makeTempDir('yuri-term-e2e-');
    server = await startGatewayServer({
      runtime: 'test',
      opencodeMode: 'builtin',
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      opencodeWorkspaceDir: tmpDir,
      apiOnly: true,
      attachSignals: false,
      exitOnShutdown: false,
      messageQueueDispatchIntervalMs: 0,
    });

    const baseUrl = `http://127.0.0.1:${server.getPort()}`;
    const createRes = await fetch(`${baseUrl}/api/terminal/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd: tmpDir, cols: 100, rows: 24 }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { sessionId: string };
    expect(created.sessionId).toBeTruthy();

    const ws = new WebSocket(`ws://127.0.0.1:${server.getPort()}/api/terminal/ws`);
    ws.binaryType = 'arraybuffer';

    const frames: Array<Record<string, unknown>> = [];
    let outputText = '';
    let gotBok = false;
    let gotExit = false;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out. output=${JSON.stringify(outputText)}`)), 8000);
      ws.onopen = () => {
        ws.send(encodeTerminalControlFrame({ t: 'b', s: created.sessionId, r: 0, v: 2 }));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('WebSocket error'));
      };
      ws.onmessage = async (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          const ctrl = decodeTerminalControlFrame(new Uint8Array(ev.data));
          if (!ctrl) return;
          frames.push(ctrl);
          if (ctrl.t === 'bok') {
            gotBok = true;
            expect(ctrl.ptyBackend).toBe('bun-terminal');
            // Resize live PTY then verify size + UTF-8 echo + clean exit
            await fetch(`${baseUrl}/api/terminal/${created.sessionId}/resize`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ cols: 128, rows: 36 }),
            });
            ws.send('stty size; echo YURI_LIVE_中文_OK; exit 0\n');
          } else if (ctrl.t === 'd' && typeof ctrl.d === 'string') {
            outputText += ctrl.d;
          } else if (ctrl.t === 'x') {
            gotExit = true;
            clearTimeout(timer);
            resolve();
          }
        }
      };
    });

    ws.close();
    expect(gotBok).toBe(true);
    expect(gotExit).toBe(true);
    expect(outputText).toContain('36 128');
    expect(outputText).toContain('YURI_LIVE_中文_OK');
  });
});
