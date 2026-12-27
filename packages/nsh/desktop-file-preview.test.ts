import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyDesktopFilePreviewKind,
  desktopDownloadFilename,
  isDesktopLocalMachineConnection,
  isDesktopSystemOpenPath,
  isNotAFileStatError,
  loadDesktopFileContent,
  saveDesktopFileDownload,
} from './desktop-file-preview';

const root = path.dirname(fileURLToPath(import.meta.url));

describe('desktop-file-preview classification', () => {
  it.each([
    '/Applications/YuriNative.app',
    '/Users/dev/build/YuriNative.app/',
    '/Users/dev/build/YuriNative.APP',
    '/Users/dev/Downloads/Yuri-0.5.0.dmg',
    '/Users/dev/Videos/clip.mkv',
    '/Users/dev/Audio/list.m3u8',
    '/Users/dev/Dist/Yuri.pkg',
    '/Users/dev/Dist/archive.zip',
    '/Users/dev/Dist/YuriSetup.exe',
    '/Users/dev/Dist/app-release.apk',
    '/Users/dev/Dist/manual.pdf',
    '/Users/dev/Dist/module.wasm',
  ])('classifies %s as system-open so desktop skips content loading', filePath => {
    expect(isDesktopSystemOpenPath(filePath)).toBe(true);
    expect(classifyDesktopFilePreviewKind(filePath)).toBe('system-open');
  });

  it.each([
    ['/repo/123456789.mp3', 'audio'],
    ['C:\\Music\\voice.MP3', 'audio'],
    ['/repo/demo.mp4', 'video'],
    ['/repo/demo.MP4?raw=1', 'video'],
    ['/repo/capture.MOV', 'video'],
    ['/repo/clip.webm', 'video'],
  ])('routes %s to native %s preview before binary inspection', (filePath, kind) => {
    expect(isDesktopSystemOpenPath(filePath)).toBe(false);
    expect(classifyDesktopFilePreviewKind(filePath)).toBe(kind);
  });

  it.each([
    '/repo/shot.png',
    '/repo/photo.JPG',
    '/repo/icon.svg',
    '/repo/banner.webp',
  ])('keeps image asset %s in image preview mode', filePath => {
    expect(isDesktopSystemOpenPath(filePath)).toBe(false);
    expect(classifyDesktopFilePreviewKind(filePath)).toBe('image');
  });

  it.each([
    '/repo/src/index.ts',
    '/repo/src/App.tsx',
    '/repo/README.md',
    '/repo/page.html',
    '/repo/report.eficy',
    '/repo/Makefile',
    '/repo/data.unusual',
  ])('classifies %s as inspect so stat decides text vs binary', filePath => {
    expect(isDesktopSystemOpenPath(filePath)).toBe(false);
    expect(classifyDesktopFilePreviewKind(filePath)).toBe('inspect');
  });
});

describe('loadDesktopFileContent stat-before-read contract', () => {
  it('returns binary without reading when /api/fs/stat reports isBinary: true', async () => {
    const request = vi.fn(async (url: string) => {
      if (url.startsWith('/api/fs/stat?')) {
        return { path: '/repo/data.unknown', isFile: true, size: 4_000_000_000, mtimeMs: 1, isBinary: true };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    await expect(loadDesktopFileContent(request, '/repo/data.unknown', '/repo')).resolves.toEqual({ kind: 'binary' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('/api/fs/stat?path=%2Frepo%2Fdata.unknown&directory=%2Frepo');
  });

  it('returns binary without reading when /api/fs/stat rejects a directory/bundle as not a file', async () => {
    const request = vi.fn(async (url: string) => {
      if (url.startsWith('/api/fs/stat?')) {
        throw new Error('HTTP 400: Specified path is not a file');
      }
      throw new Error(`unexpected request: ${url}`);
    });

    expect(isNotAFileStatError(new Error('HTTP 400: Specified path is not a file'))).toBe(true);
    await expect(loadDesktopFileContent(request, '/repo/output-dir', '/repo')).resolves.toEqual({ kind: 'binary' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('returns binary without reading when /api/fs/stat reports isFile: false', async () => {
    const request = vi.fn(async () => ({ path: '/repo/dir', isFile: false, isBinary: false }));
    await expect(loadDesktopFileContent(request, '/repo/dir')).resolves.toEqual({ kind: 'binary' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('propagates non-directory stat errors without falling through to /api/fs/read', async () => {
    const request = vi.fn(async () => {
      throw new Error('HTTP 404: File not found');
    });

    await expect(loadDesktopFileContent(request, '/repo/missing.txt', '/repo')).rejects.toThrow('HTTP 404: File not found');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reads text only after /api/fs/stat confirms a non-binary file', async () => {
    const request = vi.fn(async (url: string) => {
      if (url.startsWith('/api/fs/stat?')) {
        return { path: '/repo/notes.unusual', isFile: true, size: 12, mtimeMs: 1, isBinary: false };
      }
      if (url.startsWith('/api/fs/read?')) {
        return { content: 'hello world' };
      }
      throw new Error(`unexpected request: ${url}`);
    });

    await expect(loadDesktopFileContent(request, '/repo/notes.unusual', '/repo')).resolves.toEqual({
      kind: 'text',
      content: 'hello world',
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(1, '/api/fs/stat?path=%2Frepo%2Fnotes.unusual&directory=%2Frepo');
    expect(request).toHaveBeenNthCalledWith(2, '/api/fs/read?path=%2Frepo%2Fnotes.unusual&directory=%2Frepo');
  });
});

describe('isDesktopLocalMachineConnection', () => {
  it('allows local managed and loopback direct connections only', () => {
    expect(isDesktopLocalMachineConnection(null)).toBe(true);
    expect(isDesktopLocalMachineConnection({ id: 'local', url: 'http://127.0.0.1:41234', transport: 'direct' })).toBe(true);
    expect(isDesktopLocalMachineConnection({ id: 'custom', url: 'http://localhost:41234', transport: 'direct' })).toBe(true);
  });

  it('rejects SSH tunnels, relay hosts, LAN hosts, and remote project targets', () => {
    expect(isDesktopLocalMachineConnection({ id: 'ssh:box', url: 'http://127.0.0.1:41001', transport: 'ssh' })).toBe(false);
    expect(isDesktopLocalMachineConnection({ id: 'relay:box', url: 'https://relay.example', transport: 'relay' })).toBe(false);
    expect(isDesktopLocalMachineConnection({ id: 'lan:box', url: 'http://192.168.1.20:41234', transport: 'direct' })).toBe(false);
    expect(
      isDesktopLocalMachineConnection({ id: 'local', url: 'http://127.0.0.1:41234', transport: 'direct' }, { hostId: 'remote-1' }),
    ).toBe(false);
  });
});

describe('desktop native bridge parity checks', () => {
  it('uses desktop.revealInFolder and desktop.openInApp({ path }) across desktop surfaces', () => {
    const workbench = readFileSync(path.join(root, 'desktop-workbench.tsx'), 'utf8');
    const filesTree = readFileSync(path.join(root, 'desktop-files-tree.tsx'), 'utf8');
    const chat = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');

    expect(workbench).not.toContain('desktop.revealInFileManager');
    expect(filesTree).not.toContain('desktop.revealInFileManager');
    expect(chat).not.toContain('desktop.revealInFileManager');

    expect(workbench).toContain("native('desktop.revealInFolder', { path: props.tab.path })");
    expect(workbench).toContain("native('desktop.openInApp', { path: props.tab.path })");
    expect(workbench).not.toContain("native('desktop.openInApp', { directory:");
    expect(workbench).toContain('testID="desktop-file-download-button"');
    expect(workbench).toContain('saveDesktopFileDownload(native, target)');
    expect(filesTree).toContain("native('desktop.revealInFolder', { path: targetPath })");
  });
});

describe('desktop-file-preview download helpers', () => {
  it('extracts clean filenames from POSIX, Windows, UTF-8, and query-suffixed paths', () => {
    expect(
      desktopDownloadFilename('/private/var/folders/tmp/Yuri-Native-Relay-迁移与性能说明.md'),
    ).toBe('Yuri-Native-Relay-迁移与性能说明.md');
    expect(desktopDownloadFilename('C:\\Users\\dev\\docs\\guide.markdown')).toBe('guide.markdown');
    expect(desktopDownloadFilename('/tmp/readme.md?raw=1#section')).toBe('readme.md');
    expect(desktopDownloadFilename('/tmp/dir/')).toBe('dir');
    expect(desktopDownloadFilename('   ')).toBe('file.md');
  });

  it('saves text files via desktop.saveFile with timeout: 0 and handles saved/cancelled/errors', async () => {
    const call = vi.fn(async () => ({ saved: true, path: '/Users/dev/Downloads/notes.md' }));
    await expect(
      saveDesktopFileDownload(call, {
        kind: 'text',
        filePath: '/tmp/opencode/Yuri-Native-Relay-迁移与性能说明.md',
        content: '# Title\n\nBody',
      }),
    ).resolves.toBe('saved');
    expect(call).toHaveBeenCalledWith(
      'desktop.saveFile',
      {
        filename: 'Yuri-Native-Relay-迁移与性能说明.md',
        content: '# Title\n\nBody',
      },
      { timeout: 0 },
    );

    call.mockResolvedValueOnce({ saved: false, cancelled: true });
    await expect(
      saveDesktopFileDownload(call, { kind: 'text', filePath: '/tmp/a.md', content: 'hi' }),
    ).resolves.toBe('cancelled');

    call.mockRejectedValueOnce(new Error('save_write_failed'));
    await expect(
      saveDesktopFileDownload(call, { kind: 'text', filePath: '/tmp/a.md', content: 'hi' }),
    ).rejects.toThrow('save_write_failed');
  });

  it('saves leased media via resources.present action save with timeout: 0', async () => {
    const call = vi.fn(async () => ({ completed: true }));
    await expect(saveDesktopFileDownload(call, { kind: 'lease', lease: 'lease-1' })).resolves.toBe('saved');
    expect(call).toHaveBeenCalledWith(
      'resources.present',
      { lease: 'lease-1', action: 'save' },
      { timeout: 0 },
    );

    call.mockResolvedValueOnce({ completed: false });
    await expect(saveDesktopFileDownload(call, { kind: 'lease', lease: 'lease-1' })).resolves.toBe('cancelled');
  });

  it('streams remote and binary host files via desktop.downloadFile with timeout: 0', async () => {
    const scope = { hostID: 'ssh:box', lease: 'lease-1' };
    const remote = { hubId: 'hub-1', hostId: 'host-1', instanceId: 'inst-1', scopeGeneration: 'gen-2' };
    const call = vi.fn(async () => ({ saved: true, path: '/Users/dev/Downloads/video.mp4', bytes: 42_000_000 }));
    await expect(
      saveDesktopFileDownload(call, {
        kind: 'hostFile',
        expectedHost: scope,
        filePath: '/home/user/Videos/clip.mp4',
        directory: '/home/user/Videos',
        remote,
      }),
    ).resolves.toBe('saved');
    expect(call).toHaveBeenCalledWith(
      'desktop.downloadFile',
      {
        expectedHost: scope,
        path: '/home/user/Videos/clip.mp4',
        filename: 'clip.mp4',
        directory: '/home/user/Videos',
        remote,
      },
      { timeout: 0 },
    );

    call.mockResolvedValueOnce({ saved: false, cancelled: true });
    await expect(
      saveDesktopFileDownload(call, {
        kind: 'hostFile',
        expectedHost: scope,
        filePath: '/home/user/Videos/clip.mp4',
      }),
    ).resolves.toBe('cancelled');
  });
});
