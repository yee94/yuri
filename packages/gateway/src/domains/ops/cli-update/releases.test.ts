import { describe, expect, it, vi } from 'vitest';
import { compareReleaseVersions, discoverCliRelease, discoverPortableRelease, fetchPortableChecksum, releaseParts } from './releases.ts';

const registry = (tags: Record<string, string>, versions: string[]) => ({
  'dist-tags': tags,
  versions: Object.fromEntries(versions.map((v) => [v, { version: v, dist: { integrity: `sha512-${v}` } }])),
});
const respond = (body: unknown, ok = true) => ({ ok, json: async () => body, text: async () => String(body) }) as Response;
const fetchFor = (npm: unknown, extra: (url: string) => Response = () => respond({}, false)) =>
  vi.fn(async (url: string | URL | Request) => String(url).startsWith('https://registry.npmjs.org') ? respond(npm) : extra(String(url))) as unknown as typeof fetch;

describe('release versions', () => {
  it('orders beta prereleases below their stable release', () => {
    expect(releaseParts('1.2.3-beta.4')).toEqual([1, 2, 3, 4]);
    expect(releaseParts('1.2.3-rc.1')).toBeNull();
    expect(compareReleaseVersions('1.2.3-beta.9', '1.2.3')).toBe(-1);
    expect(compareReleaseVersions('1.2.3-beta.10', '1.2.3-beta.9')).toBe(1);
    expect(() => compareReleaseVersions('x', '1.0.0')).toThrow('Invalid release version');
  });
});

describe('discoverCliRelease', () => {
  it('returns the newest stable release with npm integrity and optional notes', async () => {
    const fetchImpl = fetchFor(registry({ latest: '1.1.0', beta: '1.2.0-beta.1' }, ['1.1.0', '1.2.0-beta.1']), () => respond({ body: 'notes' }));
    await expect(discoverCliRelease('stable', '1.0.0', fetchImpl)).resolves.toMatchObject({
      version: '1.1.0', kind: 'cli-package', integrity: 'sha512-1.1.0', rollback: false, releaseNotes: 'notes', restartRequired: true,
    });
  });

  it('includes beta tags only on the beta channel', async () => {
    const npm = registry({ latest: '1.1.0', beta: '1.2.0-beta.1' }, ['1.1.0', '1.2.0-beta.1']);
    expect((await discoverCliRelease('beta', '1.1.0', fetchFor(npm)))?.version).toBe('1.2.0-beta.1');
    expect(await discoverCliRelease('stable', '1.1.0', fetchFor(npm))).toBeNull();
  });

  it('offers stable as a rollback from a beta build', async () => {
    const release = await discoverCliRelease('stable', '1.2.0-beta.1', fetchFor(registry({ latest: '1.1.0' }, ['1.1.0'])));
    expect(release).toMatchObject({ version: '1.1.0', rollback: true });
  });

  it('fails visibly when the registry is unreachable or has no installable release', async () => {
    await expect(discoverCliRelease('stable', '1.0.0', vi.fn(async () => respond({}, false)) as unknown as typeof fetch)).rejects.toThrow('registry');
    await expect(discoverCliRelease('stable', '1.0.0', fetchFor(registry({ latest: '1.1.0' }, [])))).rejects.toThrow('No installable release');
  });
});

describe('portable releases', () => {
  const digest = 'a'.repeat(64);

  it('uses the archive checksum as integrity', async () => {
    const fetchImpl = fetchFor(registry({ latest: '1.1.0' }, ['1.1.0']), (url) => url.endsWith('.sha256') ? respond(`${digest}  yuri.tar.gz`) : respond({}, false));
    await expect(discoverPortableRelease('stable', '1.0.0', fetchImpl, 'x64')).resolves.toMatchObject({ version: '1.1.0', integrity: digest });
    expect(fetchImpl).toHaveBeenCalledWith('https://github.com/yee94/yuri/releases/download/v1.1.0/yuri-1.1.0-linux-x64.tar.gz.sha256', expect.anything());
  });

  it('rejects malformed checksums and non-HTTPS release bases', async () => {
    await expect(fetchPortableChecksum('1.1.0', 'x64', vi.fn(async () => respond('nope')) as unknown as typeof fetch)).rejects.toThrow('Invalid release checksum');
    await expect(fetchPortableChecksum('1.1.0', 'x64', fetch, { YURI_RELEASE_BASE_URL: 'http://insecure.example' })).rejects.toThrow('HTTPS');
  });
});
