import { expect, it } from 'vitest';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSwarmPreview, previewLocation, type PreviewBindings } from './preview.ts';
import type { Network } from './contracts.ts';

it('pins a preview to the exact account and location, never falling back to an unrelated host', () => {
  const identity = { issuerId: 'https://directory.test', accountId: 'a', networkId: 'n', deviceId: 'd', instanceId: 'i', appId: 'yuri' };
  const scope = 'swarm:default:e2@loc_1#' + encodeURIComponent('https%3A%2F%2Fdirectory.test:a:n');
  expect(previewLocation(identity, scope)).toBe('loc_1');
  expect(previewLocation({ ...identity, networkId: 'new' }, scope)).toBeNull();
  expect(previewLocation(identity, 'swarm:default@loc_1')).toBeNull();
  expect(previewLocation(identity, scope.replace('loc_1', '%2F'))).toBeNull();
});

it('round trips multiple credit windows, pins the workspace and stops reads after revocation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'swarm-preview-'));
  const self = { issuerId: 'issuer', accountId: 'a', networkId: 'n', deviceId: 'd', instanceId: 'i', appId: 'yuri' };
  const revoke = new AbortController();
  const caller = { principal: self, signal: revoke.signal };
  const bytes = Buffer.alloc(803860);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const network = { self, list: () => [{ ...self, expiresAt: 0 }],
    request: async (_offers: unknown, req: Request): Promise<Response> => preview.receive(req, caller),
  } as unknown as Network;
  const preview = createSwarmPreview(network, new AbortController().signal, {
    async read(req: Request) {
      expect(req.method).toBe('GET');
      expect(req.headers.get('authorization')).toBeNull();
      expect(req.headers.get('range')).toBe('bytes=100-');
      return new Response(bytes, { status: 206, headers: { 'content-length': String(bytes.length), 'set-cookie': 'ignored' } });
    },
  } as PreviewBindings, location => location === 'loc' ? root : undefined);
  const read = (file: string) => {
    const request = new Request('http://local/', { headers: { 'x-yuri-target-instance': 'i',
      'x-yuri-target-scope-generation': 'swarm:rt:e1@loc#issuer%3Aa%3An', range: 'bytes=100-' } });
    return preview.read({ request, url: new URL(request.url), headers: request.headers, params: { hostId: 'd' }, query: new URLSearchParams({ path: file }) }, '/api/fs/raw');
  };
  try {
    await writeFile(path.join(root, 'video.mp4'), bytes);
    await symlink('..', path.join(root, 'outside'));
    expect((await read('outside')).status).toBe(403);
    expect((await read('/wsref_0000000000000000/video.mp4')).status).toBe(409);
    const result = await read('video.mp4');
    expect(result.status).toBe(206);
    expect(result.headers.has('set-cookie')).toBe(false);
    expect(Buffer.from(await result.arrayBuffer()).equals(bytes)).toBe(true);
    revoke.abort();
    expect((await read('video.mp4')).status).toBe(403);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('uses local project paths, excludes grants and credentials, and rejects root removal and link escapes', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'swarm-files-')));
  const self = { issuerId: 'issuer', accountId: 'a', networkId: 'n', deviceId: 'd', instanceId: 'i', appId: 'yuri' };
  const requests: Request[] = [];
  const preview = createSwarmPreview({ self } as Network, new AbortController().signal, {
    async read(request: Request) { requests.push(request); return Response.json({ success: true }); },
  } as PreviewBindings, () => root);
  const post = (route: string, input: Record<string, unknown>) => preview.receive(new Request('http://swarm.local/api/' + route, {
    method: 'POST', body: JSON.stringify(input), headers: { authorization: 'discard', 'x-yuri-target-instance': 'i',
      'x-yuri-target-scope-generation': 'swarm:rt@loc#issuer%3Aa%3An' },
  }), { principal: self, signal: new AbortController().signal });
  try {
    await symlink('..', path.join(root, 'outside'));
    expect((await post('fs/delete', { path: '.' })).status).toBe(403);
    expect((await post('fs/rename', { oldPath: 'file', newPath: 'outside/file' })).status).toBe(403);
    expect((await post('fs/write', { path: '../file', content: 'test' })).status).toBe(403);
    expect((await post('voice/token', {})).status).toBe(403);
    expect(requests).toHaveLength(0);
    expect((await post('fs/write', { path: 'file', content: 'test', outsideFileGrant: 'ignored' })).status).toBe(200);
    expect(await requests[0]!.json()).toEqual({ path: path.join(root, 'file'), content: 'test' });
    expect((await post('voice/session', { kind: 'asr' })).status).toBe(200);
    expect(requests[1]!.headers.has('authorization')).toBe(false);
    const audio = new Uint8Array([0, 255, 128, 33]);
    const request = new Request('http://local/api/stt/transcribe', { method: 'POST', body: audio, headers: {
      'content-type': 'audio/wav', 'x-yuri-target-instance': 'i', 'x-yuri-target-scope-generation': 'swarm:rt@loc#issuer%3Aa%3An',
    } });
    expect((await preview.receive(request, { principal: self, signal: new AbortController().signal })).status).toBe(200);
    expect(requests[2]!.headers.get('content-type')).toBe('audio/wav');
    expect(new Uint8Array(await requests[2]!.arrayBuffer())).toEqual(audio);
  } finally { await rm(root, { recursive: true, force: true }); }
});
