import { expect, it, vi } from 'vitest';
import { nativeAttachmentSource } from './attachment-presentation';
import { scheduleResourceRead } from './resources-request';

const session = { kind: 'session' as const, id: 'session', title: '', directory: '/work' };
const remote = { ...session, remote: { hubId: 'hub', hostId: 'remote', instanceId: 'instance' } };
it('routes Host file URLs through authenticated resources, preserving opaque contacts and rejecting credential URLs', () => {
  expect(nativeAttachmentSource({ url: 'file:///work/my%20image.png' }, session, 'host')).toEqual({ kind: 'file', path: '/work/my image.png' });
  expect(nativeAttachmentSource({ url: 'https://host.example/api/fs/serve/work/photo.png' }, session, 'host', 'https://host.example')).toEqual({ kind: 'file', path: '/work/photo.png' });
  expect(nativeAttachmentSource({ url: 'https://host.example/private.png' }, session, 'host', 'https://host.example').kind).toBe('unavailable');
  expect(nativeAttachmentSource({ type: 'file', mime: 'image/jpeg', name: 'a.png', data: '/9j/4AAQ', source: { type: 'uri', uri: 'file:///var/folders/x/a.png' } }, session, 'host'))
    .toEqual({ kind: 'direct', src: 'data:image/jpeg;base64,/9j/4AAQ' });
  expect(nativeAttachmentSource({ url: 'data:image/heic;base64,YQ==' }, session, 'host'))
    .toEqual({ kind: 'direct', src: 'data:image/heic;base64,YQ==' });
  expect(nativeAttachmentSource({ type: 'file', mime: 'image/png', source: { type: 'uri', uri: 'file:///work/a.png' } }, session, 'host')).toEqual({ kind: 'file', path: '/work/a.png' });
  expect(nativeAttachmentSource({ type: 'file', mime: 'text/plain', data: 'aGk=' }, session, 'host').kind).toBe('unavailable');
  expect(nativeAttachmentSource({ url: 'https://example.com/x.png?oc_client_token=secret' }, session, 'host').kind).toBe('unavailable');
  const file = { type: 'file', attachmentID: 'opaque', sha256: 'a'.repeat(64), size: 12, mime: 'image/png', filename: 'a.png', generation: 4 };
  expect(nativeAttachmentSource(file, { ...session, kind: 'assistant' }, 'host')).toMatchObject({ kind: 'contact', file: { assistantID: 'session', hostID: 'host', generation: 4 } });
  expect(nativeAttachmentSource({ ...file, sha256: 'bad' }, { ...session, kind: 'assistant' }, 'host').kind).toBe('unavailable');
  expect(nativeAttachmentSource({ ...file, kind: 'contact', hostID: 'old-host', assistantID: 'session' }, { ...session, kind: 'assistant' }, 'host').kind).toBe('unavailable');
  expect(nativeAttachmentSource({ url: '../images/a%20b.png' }, session, 'host')).toEqual({ kind: 'file', path: '/images/a b.png' });
});
it('resolves Markdown image paths with escaped names and discards stale Host URL auth', () => {
  const bot = { ...session, kind: 'assistant' as const };
  expect(nativeAttachmentSource({ url: '/work/my%20image.png' }, bot, 'host')).toEqual({ kind: 'file', path: '/work/my image.png' });
  expect(nativeAttachmentSource({ url: '/work/100%.png' }, bot, 'host')).toEqual({ kind: 'file', path: '/work/100%.png' });
  expect(nativeAttachmentSource({ url: 'https://host.example/api/fs/serve/work/my%20image.png?yuri_url_token=expired' }, bot, 'host', 'https://host.example')).toEqual({ kind: 'file', path: '/work/my image.png' });
});
it('admits only embedded raster media for remote attachments and Markdown images', () => {
  for (const url of [
    'file:///work/photo.png', '/work/photo.png', 'photo.png', '../photo.png',
    '/api/fs/serve/work/photo.png', 'https://host.example/api/fs/serve/work/photo.png',
    'https://host.example/photo.png', 'http://localhost/photo.png', '//host.example/photo.png',
    'https://other.example/photo.png', 'resource:local-lease', 'data:image/svg+xml;base64,PHN2Zz4=',
  ]) {
    expect(nativeAttachmentSource({ url }, remote, 'host', 'https://host.example'), url).toEqual({ kind: 'unavailable' });
  }
  const pixel = 'data:image/png;base64,aW1hZ2U=';
  expect(nativeAttachmentSource({ source: { uri: pixel } }, remote, 'host')).toEqual({ kind: 'direct', src: pixel });
  expect(nativeAttachmentSource({ mime: 'image/png', data: 'aW1hZ2U=', url: 'file:///work/photo.png' }, remote, 'host')).toEqual({ kind: 'direct', src: pixel });
});
it('bounds native reads and drops a retired queued source before dispatch', async () => {
  let finish!: () => void, current = true;
  const first = scheduleResourceRead(() => true, () => new Promise<void>(resolve => { finish = resolve; }));
  const read = vi.fn(async () => true);
  const second = scheduleResourceRead(() => current, read);
  const rejected = expect(second).rejects.toThrow('resource_read_stale');
  await Promise.resolve(); current = false; finish();
  await first; await rejected;
  expect(read).not.toHaveBeenCalled();
});
