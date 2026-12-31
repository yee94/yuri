import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { installPinnedOpenCode2Cli } from './cli-support.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-cli-'));
  roots.push(dataDir);
  const archive = 'verified package';
  const tarball = 'https://registry.npmjs.org/example.tgz';
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  const download = vi.fn((_init?: RequestInit) => new Response(archive));
  const probe = vi.fn((): unknown => ({ status: 0, stdout: 'opencode v2.2.1' }));
  const extract = vi.fn((file: string, dir: string) => {
    expect(fs.readFileSync(file, 'utf8')).toBe(archive);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'opencode.exe'), 'fixture');
  });
  const onDownload = vi.fn();
  const onProbeRetry = vi.fn();
  const install = (timeoutMs?: number) => installPinnedOpenCode2Cli({
    timeoutMs, onDownload, onProbeRetry,
    dataDir, platform: 'win32', arch: 'x64', version: '2.2.1', officialRegistryOnly: true,
    fetch: (async (url: string, init: RequestInit) => url === tarball ? download(init) : Response.json({ dist: { tarball, integrity } })) as typeof fetch,
    spawnSync: probe as unknown as typeof import('node:child_process').spawnSync, extract,
  });
  return { install, probe, download, extract, onDownload, onProbeRetry };
}

test.each(['throw', 'result'])('Windows retries the same newly written exe on first EPERM (%s)', async kind => {
  const { install, probe, download, extract, onProbeRetry } = fixture();
  probe.mockImplementationOnce(() => {
    const error = Object.assign(new Error('uv_spawn'), { code: 'EPERM' });
    if (kind === 'throw') throw error;
    return { error };
  });
  const binary = await install();
  expect(probe).toHaveBeenCalledTimes(2);
  expect(onProbeRetry).toHaveBeenCalledExactlyOnceWith(2);
  expect(probe).toHaveBeenNthCalledWith(1, binary, ['--version'], expect.objectContaining({ windowsHide: true }));
  expect(probe).toHaveBeenNthCalledWith(2, binary, ['--version'], expect.anything());
  expect(download).toHaveBeenCalledTimes(1);
  expect(extract).toHaveBeenCalledTimes(1);
});

test('persistent denial keeps the original cause and stops retrying', async () => {
  const { install, probe } = fixture();
  const error = Object.assign(new Error('uv_spawn'), { code: 'EPERM' });
  probe.mockReturnValue({ error });
  await expect(install()).rejects.toMatchObject({ cause: error });
  expect(probe).toHaveBeenCalledTimes(3);
});

test('a real version mismatch is not retried', async () => {
  const { install, probe } = fixture();
  probe.mockReturnValue({ status: 0, stdout: 'opencode v2.0.20' });
  await expect(install()).rejects.toThrow('expected 2.2.1, got 2.0.20');
  expect(probe).toHaveBeenCalledTimes(1);
});

test('a retry after a failed probe reuses a verified archive and rejects a corrupted cache', async () => {
  const { install, probe, download, extract } = fixture();
  probe.mockReturnValueOnce({ status: 1 });
  await expect(install()).rejects.toThrow('probe failed');
  await install();
  expect(download).toHaveBeenCalledTimes(1);
  fs.writeFileSync(extract.mock.calls[0]![0], 'corrupt');
  download.mockReturnValueOnce(new Response('corrupt'));
  await expect(install()).rejects.toThrow('integrity');
  expect(extract).toHaveBeenCalledTimes(2);
});

test('interrupted downloads resume from the partial file and verify the entire archive', async () => {
  const { install, download, onDownload } = fixture();
  let sent = false;
  download.mockReturnValueOnce(new Response(new ReadableStream({
    pull(controller) {
      if (sent) controller.error(new Error('disconnected'));
      else controller.enqueue(Buffer.from('verified '));
      sent = true;
    },
  })));
  await expect(install()).rejects.toThrow('disconnected');
  download.mockImplementationOnce(init => {
    expect(new Headers(init?.headers).get('range')).toBe('bytes=9-');
    return new Response('package', { status: 206, headers: { 'content-range': 'bytes 9-15/16' } });
  });
  await install();
  expect(onDownload).toHaveBeenCalledWith(9, 16);
  expect(onDownload).toHaveBeenLastCalledWith(16, 16);
});

test('a slow download stays alive while chunks arrive beyond the original deadline', async () => {
  const { install, download } = fixture();
  download.mockImplementationOnce(init => {
    const chunks = ['ver', 'ified', ' pac', 'kage'];
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 80));
        init?.signal?.throwIfAborted();
        controller.enqueue(Buffer.from(chunks.shift()!));
        if (!chunks.length) controller.close();
      },
    }));
  });
  await install(240);
});

test('an idle download is cancelled before extraction', async () => {
  const { install, download, extract } = fixture();
  download.mockImplementationOnce(init => new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
    },
  })));
  await expect(install(50)).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(extract).not.toHaveBeenCalled();
});

test('does not export legacy device pairing or connect-url helpers while keeping serve/network helpers', async () => {
  const mod = await import('./cli-support.ts') as Record<string, unknown>;
  expect(mod.createClientPairingRuntime).toBeUndefined();
  expect(mod.createRemoteClientAuthRuntime).toBeUndefined();
  expect(mod.createRelayIdentityRuntime).toBeUndefined();
  expect(mod.bytesToBase64Url).toBeUndefined();
  expect(typeof mod.resolveEffectiveRelayUrl).toBe('function');
  expect(typeof mod.canonicalizeRelayUrl).toBe('function');
  expect(typeof mod.assertSafeBindHost).toBe('function');
  expect(typeof mod.isLoopbackBindHost).toBe('function');
  expect(typeof mod.isNetworkExposedBindHost).toBe('function');
});
