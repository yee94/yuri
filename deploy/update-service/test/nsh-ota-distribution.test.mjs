import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { mirrorNshOta } from '../scripts/nsh-ota-distribution.mjs';

test('publishes a signed NSH channel with its exact package and refuses corrupt content', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nsh-distribution-'));
  const source = path.join(root, 'input');
  const channel = path.join(source, '1/beta');
  const output = path.join(root, 'output');
  const badOutput = path.join(root, 'corrupt');
  const packageName = 'yuri-nsh-beta-2.nshpkg';
  const bytes = Buffer.from('synthetic signed package');
  const manifest = JSON.stringify({ id: 'com.yee94.yuri.nsh', package: {
    build: 2, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    url: `https://updates.example.com/nsh-ota/1/bundles/${packageName}`,
  } });
  try {
    await mkdir(channel, { recursive: true });
    await writeFile(path.join(channel, 'latest.json'), manifest);
    await writeFile(path.join(channel, 'latest.json.sig'), 'signature');
    const request = vi.fn(async () => new Response(bytes));
    await mirrorNshOta({ source, output, request });
    expect(request.mock.calls[0][0]).toBe(`https://github.com/yee94/yuri/releases/download/nsh-ota-2/${packageName}`);
    expect(await readFile(path.join(output, '1/bundles', packageName))).toEqual(bytes);
    expect(await readFile(path.join(output, '1/beta/latest.json'), 'utf8')).toBe(manifest);
    expect(await readFile(path.join(output, '1/beta/latest.json.sig'), 'utf8')).toBe('signature');
    await expect(mirrorNshOta({ source, output: badOutput, request: async () => new Response(Buffer.alloc(bytes.length)) })).rejects.toThrow('integrity mismatch');
    await expect(readFile(path.join(badOutput, '1/beta/latest.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publishes desktop NSH channel alongside mobile with exact desktop package integrity check', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nsh-desktop-distribution-'));
  const source = path.join(root, 'input');
  const desktopChannel = path.join(source, 'desktop/1/beta');
  const output = path.join(root, 'output');
  const packageName = 'yuri-nsh-desktop-beta-1150.nshpkg';
  const bytes = Buffer.from('synthetic desktop signed package');
  const manifest = JSON.stringify({ id: 'com.yee94.yuri.nsh', package: {
    build: 1150, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    url: `https://updates.example.com/nsh-ota/desktop/1/bundles/${packageName}`,
  } });
  try {
    await mkdir(desktopChannel, { recursive: true });
    await writeFile(path.join(desktopChannel, 'latest.json'), manifest);
    await writeFile(path.join(desktopChannel, 'latest.json.sig'), 'desktop-signature');
    const request = vi.fn(async () => new Response(bytes));
    await mirrorNshOta({ source, output, request });
    expect(request.mock.calls[0][0]).toBe(`https://github.com/yee94/yuri/releases/download/nsh-ota-1150/${packageName}`);
    expect(await readFile(path.join(output, 'desktop/1/bundles', packageName))).toEqual(bytes);
    expect(await readFile(path.join(output, 'desktop/1/beta/latest.json'), 'utf8')).toBe(manifest);
    expect(await readFile(path.join(output, 'desktop/1/beta/latest.json.sig'), 'utf8')).toBe('desktop-signature');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('backfills missing intermediate epochs with the signed installer-only manifest so orphaned shells never 404', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nsh-gap-distribution-'));
  const source = path.join(root, 'input');
  const output = path.join(root, 'output');
  const packageName = 'yuri-nsh-beta-1150.nshpkg';
  const bytes = Buffer.from('epoch-4 package');
  const installerManifest = JSON.stringify({
    id: 'com.yee94.yuri.nsh',
    version: '0.4.0-beta.44',
    platforms: { android: { url: 'https://github.com/yee94/yuri/releases/tag/v0.4.0-beta.44' } },
  });
  const packageManifest = JSON.stringify({
    id: 'com.yee94.yuri.nsh',
    version: '0.4.0-beta.44',
    package: {
      build: 1150,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      url: `https://updates.example.com/nsh-ota/4/bundles/${packageName}`,
    },
  });
  try {
    await mkdir(path.join(source, '1/beta'), { recursive: true });
    await writeFile(path.join(source, '1/beta/latest.json'), installerManifest);
    await writeFile(path.join(source, '1/beta/latest.json.sig'), 'installer-sig');
    await mkdir(path.join(source, '4/beta'), { recursive: true });
    await writeFile(path.join(source, '4/beta/latest.json'), packageManifest);
    await writeFile(path.join(source, '4/beta/latest.json.sig'), 'package-sig');

    await mirrorNshOta({ source, output, request: async () => new Response(bytes) });

    for (const gap of ['2', '3']) {
      expect(await readFile(path.join(output, gap, 'beta/latest.json'), 'utf8')).toBe(installerManifest);
      expect(await readFile(path.join(output, gap, 'beta/latest.json.sig'), 'utf8')).toBe('installer-sig');
    }
    expect(await readFile(path.join(output, '4/beta/latest.json'), 'utf8')).toBe(packageManifest);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('mirrors signed NSH delta patches alongside full packages and rejects tampered or invalid deltas', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nsh-delta-distribution-'));
  const source = path.join(root, 'input');
  const channel = path.join(source, '65/beta');
  const output = path.join(root, 'output');
  const badOutput = path.join(root, 'corrupt');
  const packageName = 'yuri-nsh-beta-1300.nshpkg';
  const baseHash = '1'.repeat(64);
  const resultHash = '2'.repeat(64);
  const patchName = `${packageName}.from-1299-${baseHash.slice(0, 12)}.nshpatch`;
  const pkgBytes = Buffer.from('synthetic zstd nshpkg payload');
  const patchBytes = Buffer.from('synthetic zstd delta patch bytes');
  const manifest = JSON.stringify({
    id: 'com.yee94.yuri.nsh',
    package: {
      build: 1300,
      size: pkgBytes.length,
      sha256: createHash('sha256').update(pkgBytes).digest('hex'),
      url: `https://updates.example.com/nsh-ota/65/bundles/${packageName}`,
      deltas: [{
        from: '0.4.7-beta.10',
        base: baseHash,
        result: resultHash,
        size: patchBytes.length,
        sha256: createHash('sha256').update(patchBytes).digest('hex'),
        url: `https://updates.example.com/nsh-ota/65/bundles/${patchName}`,
      }],
    },
  });
  try {
    await mkdir(channel, { recursive: true });
    await writeFile(path.join(channel, 'latest.json'), manifest);
    await writeFile(path.join(channel, 'latest.json.sig'), 'signature');
    const assets = new Map([
      [`https://github.com/yee94/yuri/releases/download/nsh-ota-1300/${packageName}`, pkgBytes],
      [`https://github.com/yee94/yuri/releases/download/nsh-ota-1300/${patchName}`, patchBytes],
    ]);
    const request = vi.fn(async url => new Response(assets.get(url) ?? null, { status: assets.has(url) ? 200 : 404 }));
    await mirrorNshOta({ source, output, request });
    expect(await readFile(path.join(output, '65/bundles', packageName))).toEqual(pkgBytes);
    expect(await readFile(path.join(output, '65/bundles', patchName))).toEqual(patchBytes);

    const corruptRequest = async url => new Response(url.endsWith('.nshpatch') ? Buffer.alloc(patchBytes.length) : pkgBytes);
    await expect(mirrorNshOta({ source, output: badOutput, request: corruptRequest })).rejects.toThrow('integrity mismatch');
    await expect(readFile(path.join(badOutput, '65/beta/latest.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    const invalidManifest = JSON.stringify({
      id: 'com.yee94.yuri.nsh',
      package: {
        build: 1300,
        size: pkgBytes.length,
        sha256: createHash('sha256').update(pkgBytes).digest('hex'),
        url: `https://updates.example.com/nsh-ota/65/bundles/${packageName}`,
        deltas: [{
          from: '0.4.7-beta.10',
          base: baseHash,
          result: resultHash,
          size: patchBytes.length,
          sha256: createHash('sha256').update(patchBytes).digest('hex'),
          url: 'https://updates.example.com/nsh-ota/65/bundles/evil.nshpatch',
        }],
      },
    });
    await writeFile(path.join(channel, 'latest.json'), invalidManifest);
    await expect(mirrorNshOta({ source, output: path.join(root, 'invalid'), request })).rejects.toThrow('Invalid NSH delta update artifact');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
