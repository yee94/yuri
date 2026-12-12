import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncDownloads } from './sync-downloads.mjs';

const roots = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const invitation = 'https://testflight.apple.com/join/Example1';
function release(version, overrides = {}) {
  return {
    tag_name: `v${version}`, prerelease: version.includes('-'), draft: false,
    published_at: '2026-10-26T00:00:00Z',
    assets: [
      `Yuri-${version}-mac-arm64.dmg`,
      `Yuri-${version}-win-x64.exe`,
      `yuri-${version}-linux-x64.tar.gz`,
      `yuri-${version}-linux-arm64.tar.gz`,
      `YuriNative-${version}-android.apk`,
    ].map((name) => ({
      name,
      browser_download_url: `https://github.com/yee94/yuri/releases/download/v${version}/${name}`,
    })),
    ...overrides,
  };
}
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-site-releases-'));
  roots.push(root);
  const sourcePath = path.join(root, 'downloads.js');
  const source = await readFile(new URL('./assets/downloads.js', import.meta.url), 'utf8');
  await writeFile(sourcePath, source);
  return { sourcePath, source };
}

describe('CI release snapshot', () => {
  it('writes the latest published stable release and configured invitation into the browser/static snapshot', async () => {
    const f = await fixture();
    const fetchImpl = vi.fn(async () => Response.json(release('0.1.1')));
    const result = await syncDownloads({ sourcePath: f.sourcePath, fetchImpl, token: 'fixture-token', testFlightUrl: invitation });
    expect(result).toMatchObject({ version: '0.1.1', prerelease: false, targets: { ios: invitation } });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.github.com/repos/yee94/yuri/releases/latest');
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer fixture-token');
    const source = await readFile(f.sourcePath, 'utf8');
    const generated = source.match(/\/\* release-snapshot:start \*\/ Object.freeze\(([\s\S]*?)\) \/\* release-snapshot:end \*\//);
    expect(JSON.parse(generated[1])).toEqual(result);
    expect(source).not.toContain('fixture-token');
    expect(source.slice(source.indexOf('/** Select'))).toBe(f.source.slice(f.source.indexOf('/** Select')));
  });

  it('fails closed without changing the snapshot on rate limits, beta-only catalogs or missing installers', async () => {
    const f = await fixture();
    for (const response of [new Response('', { status: 403 }), Response.json(null), Response.json(release('1.0.0', { assets: [] })), Response.json(release('1.0.1-beta.1')), Response.json(release('1.0.1', { draft: true })), Response.json(release('9.0.0', { tag_name: 'mobile-stable/v9.0.0' }))]) {
      await expect(syncDownloads({ sourcePath: f.sourcePath, fetchImpl: async () => response, testFlightUrl: invitation })).rejects.toThrow();
      expect(await readFile(f.sourcePath, 'utf8')).toBe(f.source);
    }
  });
});
