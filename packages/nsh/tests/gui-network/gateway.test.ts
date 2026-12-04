import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileGuiRuntime } from '../../gui-plugin-runtime-fixture.mjs';
import { authenticatedHost, chunk, controlledHost, halfCloseTarget, launch, productionHost, socks, windowSize } from './fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ios = path.resolve(here, '../../ios');
let directory: string;
let executable: string;
const packets = (size: number) => Buffer.from(Array.from({ length: size }, (_, index) => index % 251));

async function gatewayPort(runner: ReturnType<typeof launch>) {
  const line = await runner.read();
  expect(line).toMatch(/^port [1-9]\d*$/);
  return Number(line.slice(5));
}

describe.skipIf(process.platform !== 'darwin')('NSH gui-network', () => {
  beforeAll(async () => {
    directory = await mkdtemp(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'nsh-gui-network-'));
    executable = path.join(directory, 'runner');
    execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-warnings-as-errors', '-parse-as-library',
      ...['GuiNetworkWire.swift', 'GuiNetworkGateway.swift', 'GuiNetworkLease.swift'].map(name => path.join(ios, name)),
      path.join(here, 'Runner.swift'), '-o', executable], { timeout: 60_000, stdio: 'pipe' });
  }, 65_000);

  afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

  it('dials the real Host protocol lazily and preserves byte fidelity and direct half-close', async () => {
    const host = await productionHost();
    const direct = await halfCloseTarget();
    const remote = await halfCloseTarget();
    const runner = launch(executable, host.origin, direct.port);
    const payload = packets(3 * windowSize + 313);
    async function exchange(port: number, destination: number) {
      const client = await socks(port, '127.0.0.1', destination);
      try {
        client.socket.end(payload);
        expect(await client.read(payload.length).catch(error => { throw Error(`reading ${destination} payload`, { cause: error }); })).toEqual(payload);
        if (destination === direct.port) expect(await client.eof()).toBe(true);
      } finally { client.socket.destroy(); }
    }
    try {
      const port = await gatewayPort(runner);
      expect(host.opens()).toBe(0);
      await exchange(port, direct.port);
      expect(host.opens()).toBe(0);
      await exchange(port, remote.port);
      expect(host.opens()).toBe(1);
      runner.send('release-first');
      expect(await runner.read()).toBe('released first');
      await exchange(port, remote.port);
      expect(host.opens()).toBe(1);
      runner.send('release-last');
      expect(await runner.read()).toBe('released last');
      await expect.poll(async () => {
        try { const client = await socks(port, '127.0.0.1', direct.port); client.socket.destroy(); return 'open'; }
        catch (error) { return String(error); }
      }).toMatch(/ECONNREFUSED/);
    } finally { await runner.stop(); remote.close(); direct.close(); host.close(); }
  }, 15_000);

  it('blocks at exactly 128 KiB without credit and returns credit after writing received frames', async () => {
    const host = await controlledHost();
    const runner = launch(executable, host.origin, 9);
    const client = await socks(await gatewayPort(runner), 'example.invalid', 443).catch(async error => { await runner.stop(); host.close(); throw error; });
    try {
      const payload = packets(windowSize + chunk + 33);
      let size = 0;
      let streamID = 0;
      const frames: Buffer[] = [];
      const ws = host.lastSocket();
      host.events.on('bytes', (id, data: Buffer) => { streamID = id; size += data.length; frames.push(data); });
      client.socket.write(payload);
      await expect.poll(() => size).toBe(windowSize);
      await wait(150);
      expect(size).toBe(windowSize);
      ws.send(JSON.stringify({ type: 'credit', id: streamID, bytes: windowSize }));
      await expect.poll(() => size).toBe(payload.length);
      expect(frames.every(data => data.length > 0 && data.length <= chunk)).toBe(true);
      expect(Buffer.concat(frames)).toEqual(payload);

      const body = packets(chunk);
      const header = Buffer.alloc(4); header.writeUInt32BE(streamID);
      const credit = once(host.events, 'credit');
      ws.send(Buffer.concat([header, body]));
      expect(await client.read(body.length)).toEqual(body);
      expect(await credit).toEqual([{ type: 'credit', id: streamID, bytes: body.length }]);
      ws.send(JSON.stringify({ type: 'fin', id: streamID }));
      expect(await client.eof()).toBe(true);
      const inboundAfterFin = once(host.events, 'bytes', { signal: AbortSignal.timeout(1500) });
      client.socket.write(Buffer.from([42]));
      expect(await inboundAfterFin.catch(() => 'missing bytes after FIN')).toEqual([streamID, Buffer.from([42])]);
      const clientFin = once(host.events, 'fin', { signal: AbortSignal.timeout(1500) });
      client.socket.end();
      expect(await clientFin.catch(() => 'missing FIN after upload EOF')).toEqual([{ type: 'fin', id: streamID }]);
    } finally { client.socket.destroy(); await runner.stop(); host.close(); }
  }, 10_000);

  it('caps sessions at 32, fails only the lost lane and backs off 1s then 2s on demand', async () => {
    const host = await controlledHost();
    const direct = await halfCloseTarget();
    const runner = launch(executable, host.origin, direct.port);
    const sockets: Awaited<ReturnType<typeof socks>>[] = [];
    try {
      const port = await gatewayPort(runner);
      const directClient = await socks(port, '127.0.0.1', direct.port);
      sockets.push(directClient);
      await Promise.all(Array.from({ length: 31 }, async () => sockets.push(await socks(port, 'example.invalid', 443))));
      await expect(socks(port, 'example.invalid', 443)).rejects.toThrow();
      expect(host.attempts).toHaveLength(1);
      host.mode('invalid');
      host.lastSocket().terminate();
      const lost = await Promise.allSettled(sockets.slice(1).map(client => client.eof()));
      expect(lost.every(result => result.status === 'rejected' || result.value === true)).toBe(true);
      directClient.socket.end('still alive');
      expect(await directClient.read(11)).toEqual(Buffer.from('still alive'));
      const started = performance.now();
      await expect(socks(port, 'example.invalid', 443)).rejects.toThrow();
      expect(host.attempts[1] - started).toBeGreaterThan(800);
      host.mode('ready');
      const retry = performance.now();
      sockets.push(await socks(port, 'example.invalid', 443));
      expect(host.attempts[2] - retry).toBeGreaterThan(1800);
      expect(host.attempts).toHaveLength(3);
    } finally { for (const client of sockets) client.socket.destroy(); await runner.stop(); direct.close(); host.close(); }
  }, 15_000);

  it('drops the old-scope socket returned after revocation and retains the new scope', async () => {
    const host = await controlledHost();
    const runner = launch(executable, host.origin, 9, 'late');
    try {
      const old = await gatewayPort(runner);
      const stale = expect(socks(old, 'example.invalid', 443)).rejects.toThrow();
      expect(await runner.read()).toBe('late-start');
      runner.send('rotate');
      const current = await gatewayPort(runner);
      await stale;
      const client = await socks(current, 'example.invalid', 443);
      try {
        await expect.poll(() => host.attempts.length).toBe(2);
        await expect.poll(() => host.socketCount()).toBe(1);
        const stillCurrent = await socks(current, 'example.invalid', 443);
        expect(stillCurrent.socket.destroyed).toBe(false);
        stillCurrent.socket.destroy();
      } finally { client.socket.destroy(); }
    } finally { await runner.stop(); host.close(); }
  }, 10_000);

  it('closes an idle channel after 60 seconds while the SOCKS lease stays usable', async () => {
    const host = await controlledHost();
    const runner = launch(executable, host.origin, 9);
    try {
      const port = await gatewayPort(runner);
      const opened = once(host.events, 'opened');
      const client = await socks(port, 'example.invalid', 443);
      const [stream, ws] = await opened;
      const closed = once(ws, 'close');
      const started = performance.now();
      ws.send(JSON.stringify({ type: 'close', id: stream.id }));
      await closed;
      expect(performance.now() - started).toBeGreaterThanOrEqual(59_500);
      client.socket.destroy();
      const next = await socks(port, 'example.invalid', 443);
      expect(host.attempts).toHaveLength(2);
      next.socket.destroy();
    } finally { await runner.stop(); host.close(); }
  }, 70_000);
});

describe.skipIf(process.platform !== 'darwin')('NSH gui-network RuntimeBridge capture', () => {
  let runtimeDirectory: string;
  let runtimeExecutable: string;
  beforeAll(async () => {
    runtimeDirectory = await mkdtemp(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'nsh-gui-network-runtime-'));
    runtimeExecutable = await compileGuiRuntime(path.resolve(ios, '..'), runtimeDirectory, path.join(here, 'RuntimeRunner.swift'));
  }, 120_000);
  afterAll(async () => { if (runtimeDirectory) await rm(runtimeDirectory, { recursive: true, force: true }); });

  for (const { mode, remote } of [{ mode: 'direct', remote: false }, { mode: 'relay', remote: false },
    { mode: 'direct', remote: true }, { mode: 'relay', remote: true }]) {
    it(`uses the production native ${mode} ${remote ? 'remote target' : 'local Host'} capture and revokes it in background`, async () => {
      const host = await authenticatedHost();
      const target = await halfCloseTarget();
      const runner = launch(runtimeExecutable, host.origin, 9, mode, ...(remote ? ['remote'] : []));
      try {
        const port = await gatewayPort(runner);
        expect(host.upgradeKinds).toEqual([]);
        const client = await socks(port, '127.0.0.1', target.port);
        const payload = packets(3 * windowSize + 313);
        try {
          client.socket.end(payload);
          expect(await client.read(payload.length)).toEqual(payload);
        } finally { client.socket.destroy(); }
        expect(host.upgradeKinds).toEqual([`${remote ? 'remote-' : ''}${mode === 'direct' ? 'direct' : 'scoped'}`]);
        expect(host.lanes).toEqual(mode === 'direct' ? [] : [
          ['/api/remote-desktop', ...(remote ? ['/api/hosts'] : [])],
          ['/auth/url-token', remote ? '/api/hosts/gui-remote/api/gui-network/ws' : '/api/gui-network/ws'],
        ]);
        runner.send('background');
        expect(await runner.read()).toBe('retired');
        await expect(socks(port, '127.0.0.1', target.port)).rejects.toThrow(/ECONNREFUSED|ECONNRESET/);
      } finally { await runner.stop(); target.close(); host.close(); }
    }, 25_000);
  }
});
