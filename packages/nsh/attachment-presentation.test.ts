import { expect, it, vi } from 'vitest';
import { nativeAttachmentSource, nativeMarkdownLink } from './attachment-presentation';
import { scheduleResourceRead } from './resources-request';

const session = { kind: 'session' as const, id: 'session', title: '', directory: '/work' };
const remote = { ...session, remote: { hubId: 'hub', hostId: 'remote', instanceId: 'instance' } };
it('keeps Windows host links on their original drive, including file URLs and line references', () => {
  const target = { ...session, directory: 'D:\\project' };
  for (const href of ['C:/Temp/a%20b.png', 'C:\\Temp\\a b.png', 'file:///C:/Temp/a%20b.png', '/api/fs/serve/C%3A/Temp/a%20b.png']) {
    expect(nativeMarkdownLink(href, target, 'host')).toEqual({ kind: 'file', path: 'C:/Temp/a b.png' });
  }
  expect(nativeMarkdownLink('src/main.ts#L12', target, 'host')).toEqual({ kind: 'file', path: 'D:/project/src/main.ts', line: 12 });
  expect(nativeMarkdownLink('C:/Temp/a.png', remote, 'host')).toBeNull();
});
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
it('resolves Markdown links to Host files, source lines, and native image previews', () => {
  const resolve = (href: string) => nativeMarkdownLink(href, session, 'host', 'https://host.example');
  expect(resolve('/work/project.tsx:34')).toEqual({ kind: 'file', path: '/work/project.tsx', line: 34 });
  expect(resolve('README.md:12-18')).toEqual({ kind: 'file', path: '/work/README.md', line: 12 });
  expect(resolve('file:///work/a%20b.ts#L23C2')).toEqual({ kind: 'file', path: '/work/a b.ts', line: 23 });
  expect(resolve('file:///work/a%23b.ts:23')).toEqual({ kind: 'file', path: '/work/a#b.ts', line: 23 });
  expect(resolve('file:///work/my%20image.png')).toEqual({ kind: 'file', path: '/work/my image.png' });
  expect(resolve('https://host.example/api/fs/serve/work/photo.png')).toEqual({ kind: 'file', path: '/work/photo.png' });
  expect(resolve('/api/fs/raw?path=%2Fwork%2Fclip%20one.mp4')).toEqual({ kind: 'file', path: '/work/clip one.mp4' });
  expect(resolve('https://host.example/api/fs/raw?path=%2Fwork%2Ftrack.mp3&yuri_url_token=expired')).toEqual({ kind: 'file', path: '/work/track.mp3' });
  expect(resolve('/api/fs/raw?path=%2Fwork%2Ftrack.mp3&path=%2Fwork%2Falternate.mp3')).toBeNull();
  expect(resolve('https://example.com/photo.png?size=small')).toEqual({ kind: 'image', src: 'https://example.com/photo.png?size=small' });
  expect(resolve('https://example.com/docs')).toEqual({ kind: 'external', href: 'https://example.com/docs' });
  expect(resolve('mailto:hello@example.com')).toEqual({ kind: 'external', href: 'mailto:hello@example.com' });
  for (const href of ['#heading', 'javascript:123', 'file://other/work/notes.md#L2', 'https://host.example/private.png', 'https://example.com/a.png?token=private']) {
    expect(resolve(href), href).toBeNull();
  }
  expect(nativeMarkdownLink('file:///work/notes.md', remote, 'host')).toEqual({ kind: 'file', path: '/work/notes.md' });
  expect(nativeMarkdownLink('report.eficy#L12', remote, 'host')).toEqual({ kind: 'file', path: '/work/report.eficy', line: 12 });
  expect(nativeMarkdownLink('/api/hosts/remote/api/fs/raw?path=%2Fwork%2Freport.eficy', remote, 'host')).toEqual({ kind: 'file', path: '/work/report.eficy' });
  expect(nativeMarkdownLink('/api/hosts/other/api/fs/raw?path=%2Fwork%2Freport.eficy', remote, 'host')).toBeNull();
});
it('classifies yuri://session Markdown links while rejecting other deep links and unknown schemes', () => {
  const resolve = (href: string, target = session as typeof session | typeof remote) =>
    nativeMarkdownLink(href, target, 'host', 'https://host.example');

  expect(resolve('yuri://session/ses_123')).toEqual({ kind: 'session', sessionId: 'ses_123' });
  expect(resolve('yuri://session/ses_123?directory=%2Fwork%2Fmy%20app')).toEqual({
    kind: 'session',
    sessionId: 'ses_123',
    directory: '/work/my app',
  });
  expect(resolve('yuri://session/ses_cn?dir=%2FUsers%2F%E9%A1%B9%E7%9B%AE%20A')).toEqual({
    kind: 'session',
    sessionId: 'ses_cn',
    directory: '/Users/项目 A',
  });
  expect(resolve('yuri://session/ses_win?path=C%3A%5CUsers%5Cfoo%20bar')).toEqual({
    kind: 'session',
    sessionId: 'ses_win',
    directory: 'C:\\Users\\foo bar',
  });
  expect(resolve('yuri://session?id=ses_query&directory=/work/sub%20dir')).toEqual({
    kind: 'session',
    sessionId: 'ses_query',
    directory: '/work/sub dir',
  });
  expect(resolve('yuri:/session/ses_authorityless?directory=/other')).toEqual({
    kind: 'session',
    sessionId: 'ses_authorityless',
    directory: '/other',
  });
  expect(resolve('yuri://session/ses_remote?directory=%2Fsrv%2F%E8%BF%9C%E7%A8%8B%20repo', remote)).toEqual({
    kind: 'session',
    sessionId: 'ses_remote',
    directory: '/srv/远程 repo',
  });

  for (const blocked of [
    'yuri://connect?v=2&p=abc',
    'yuri://open-project?directory=/work',
    'yuri://project/%2Fwork',
    'yuri://new-session?directory=/work&prompt=hi',
    'yuri://new?path=/work',
    'yuri://settings/providers',
    'yuri://assistant/asst_1',
    'yuri://sessions?filter=attention',
    'yuri://status',
    'yuri://changes/src/app.ts',
    'yuri://view/instances',
    'yuri://session',
    'yuri://session/',
    'yuri://session/%20',
    'yuri-nsh://session/ses_123',
    'custom://session/ses_123',
  ]) {
    expect(resolve(blocked), blocked).toBeNull();
    expect(resolve(blocked, remote), `${blocked} (remote)`).toBeNull();
  }
});
it('resolves remote image paths against the session and preserves the target for previews', () => {
  for (const url of ['file:///work/photo.png', '/work/photo.png', 'photo.png', '/api/fs/serve/work/photo.png',
    'https://host.example/api/fs/serve/work/photo.png', '/api/hosts/remote/api/fs/raw?path=%2Fwork%2Fphoto.png']) {
    expect(nativeAttachmentSource({ url }, remote, 'host', 'https://host.example'), url).toEqual({
      kind: 'remoteMedia', name: 'photo.png', path: '/work/photo.png', directory: '/work', target: remote.remote,
    });
  }
  expect(nativeAttachmentSource({ url: '../sibling/verification/a%20b.jpg', mime: 'image/*' }, remote, 'host')).toEqual({
    kind: 'remoteMedia', name: 'a b.jpg', path: '/sibling/verification/a b.jpg', directory: '/sibling/verification', target: remote.remote,
  });
  for (const url of [
    '../private.txt', 'file://other/work/photo.png', '/api/hosts/other/api/fs/serve/work/photo.png',
    '/api/fs/raw?path=%2Fwork%2Fphoto.png&path=%2Fwork%2Fother.png',
    'https://host.example/photo.png', 'http://localhost/photo.png', '//host.example/photo.png',
    'https://other.example/photo.png', 'resource:local-lease', 'data:image/svg+xml;base64,PHN2Zz4=',
  ]) {
    expect(nativeAttachmentSource({ url, mime: 'image/*' }, remote, 'host', 'https://host.example'), url).toEqual({ kind: 'unavailable' });
  }
  const pixel = 'data:image/png;base64,aW1hZ2U=';
  expect(nativeAttachmentSource({ source: { uri: pixel } }, remote, 'host')).toEqual({ kind: 'direct', src: pixel });
  expect(nativeAttachmentSource({ mime: 'image/png', data: 'aW1hZ2U=', url: 'file:///work/photo.png' }, remote, 'host')).toEqual({ kind: 'direct', src: pixel });
});
it('opens public and embedded audio/video and keeps remote paths attached to their project Host', () => {
  const resolve = (href: string, target = session as typeof session | typeof remote) => nativeMarkdownLink(href, target, 'host', 'https://host.example');
  expect(resolve('https://cdn.example/clip%20one.mp4?version=2')).toEqual({ kind: 'publicMedia', name: 'clip one.mp4', mime: '', url: 'https://cdn.example/clip%20one.mp4?version=2' });
  expect(resolve('https://cdn.example/clip.mp4?YURI_URL_TOKEN=expired')).toBeNull();
  expect(resolve('data:audio/mpeg;base64,YQ==')).toEqual({ kind: 'inlineMedia', name: 'media.mp3', mime: 'audio/mpeg', data: 'YQ==' });
  expect(resolve('data:video/mp4;base64,invalid!')).toBeNull();
  expect(resolve('data:audio/x-mpegurl;base64,YQ==')).toBeNull();
  const song = { kind: 'remoteMedia', name: 'song.mp3', path: '/work/song.mp3', directory: '/work', target: remote.remote };
  expect(resolve('song.mp3', remote)).toEqual(song);
  expect(resolve('/api/hosts/remote/api/fs/raw?path=%2Fwork%2Fsong.mp3', remote)).toEqual(song);
  expect(resolve('/api/hosts/other/api/fs/raw?path=%2Fwork%2Fsong.mp3', remote)).toBeNull();
  expect(resolve('file:///work/../other/song.mp3', remote)).toBeNull();
  expect(resolve('https://cdn.example/clip.mp4', remote)).toBeNull();
  expect(resolve('/work/README.md', remote)).toEqual({ kind: 'file', path: '/work/README.md' });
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
