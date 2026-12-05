import { describe, expect, test, vi } from 'vitest';
import { changelogBetween, discoverPublicRelease, readReleaseNotes, selectPublicRelease, type ReleaseFetch } from './settings-about-release';

const changelog = [
  '# Changelog', '', '## [Unreleased]', '',
  '## [0.4.0-beta.5] - 2026-12-05', '', '- Beta five', '',
  '## [0.4.0-beta.4] - 2026-12-05', '', '- Beta four', '',
  '## [0.3.11] - 2026-12-04', '', '- Stable summary', '',
  '## [0.3.11-beta.8] - 2026-12-03', '', '- Beta eight', '',
  '## [0.3.11-beta.7] - 2026-12-03', '', '- Already running', '',
].join('\n');

function remote(tags: unknown = { latest: '0.3.11', beta: '0.4.0-beta.5' }, text = changelog) {
  const fetcher = vi.fn<ReleaseFetch>(async url => ({
    ok: true,
    json: async () => { expect(url).toBe('https://registry.npmjs.org/-/package/@yuriai/web/dist-tags'); return tags; },
    text: async () => { expect(url).toMatch(/^https:\/\/raw\.githubusercontent\.com\/yee94\/yuri\/v[\w.-]+\/CHANGELOG\.md$/); return text; },
  }));
  return fetcher;
}

describe('public release selection mirrors the Host channel rule', () => {
  test('stable reads latest only; beta takes the newer of latest and beta', () => {
    expect(selectPublicRelease({ latest: '0.3.11', beta: '0.4.0-beta.5' }, 'stable', '0.3.11-beta.7')).toBe('0.3.11');
    expect(selectPublicRelease({ latest: '0.3.11', beta: '0.4.0-beta.5' }, 'beta', '0.3.11-beta.7')).toBe('0.4.0-beta.5');
    expect(selectPublicRelease({ latest: '0.5.0', beta: '0.4.0-beta.5' }, 'beta', '0.4.0-beta.5')).toBe('0.5.0');
  });
  test('never offers the running version or a rollback for display', () => {
    expect(selectPublicRelease({ latest: '0.3.11', beta: '0.4.0-beta.5' }, 'beta', '0.4.0-beta.5')).toBeNull();
    expect(selectPublicRelease({ latest: '0.3.11' }, 'stable', '0.4.0-beta.5')).toBeNull();
  });
  test('malformed tags are a failure, not an up-to-date answer', () => {
    for (const tags of [null, [], { latest: 'next' }, { beta: '0.4.0-beta.5' }]) expect(() => selectPublicRelease(tags, 'stable', '0.3.10')).toThrow('release_tags_invalid');
  });
});

describe('changelog range', () => {
  test('beta keeps every section after the running version through the target', () => {
    const notes = changelogBetween(changelog, '0.3.11-beta.7', '0.4.0-beta.5', 'beta')!;
    expect(notes).toContain('Beta five'); expect(notes).toContain('Beta four'); expect(notes).toContain('Stable summary'); expect(notes).toContain('Beta eight');
    expect(notes).not.toContain('Already running'); expect(notes).not.toContain('Unreleased');
    expect(notes.indexOf('Beta five')).toBeLessThan(notes.indexOf('Beta eight'));
  });
  test('stable keeps only stable sections and stops at the target', () => {
    expect(changelogBetween(changelog, '0.3.11-beta.7', '0.3.11', 'stable')).toBe('## [0.3.11] - 2026-12-04\n\n- Stable summary');
    expect(changelogBetween(changelog, '0.3.11', '0.3.11', 'stable')).toBeNull();
  });
  test('output stays bounded at whole sections', () => {
    const long = ['## [1.0.2] - x', 'a'.repeat(10_000), '## [1.0.1] - x', 'b'.repeat(10_000)].join('\n');
    const notes = changelogBetween(long, '1.0.0', '1.0.2', 'stable')!;
    expect(notes.startsWith('## [1.0.2]')).toBe(true); expect(notes).not.toContain('b');
  });
});

describe('remote reads', () => {
  test('discovers the channel target with its range notes from the tag-pinned CHANGELOG', async () => {
    const fetcher = remote();
    await expect(discoverPublicRelease('0.3.11-beta.7', 'beta', fetcher)).resolves.toMatchObject({ version: '0.4.0-beta.5', notes: expect.stringContaining('Beta eight') });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['https://registry.npmjs.org/-/package/@yuriai/web/dist-tags', 'https://raw.githubusercontent.com/yee94/yuri/v0.4.0-beta.5/CHANGELOG.md']);
    expect(fetcher.mock.calls.every(([, init]) => init.signal instanceof AbortSignal)).toBe(true);
  });
  test('an up-to-date Host makes no CHANGELOG read', async () => {
    const fetcher = remote({ latest: '0.3.11' });
    await expect(discoverPublicRelease('0.3.11', 'stable', fetcher)).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  test('registry failure rejects; missing notes stay optional', async () => {
    const failing: ReleaseFetch = async () => ({ ok: false, json: async () => ({}), text: async () => '' });
    await expect(discoverPublicRelease('0.3.10', 'stable', failing)).rejects.toThrow('release_metadata_unavailable');
    const tagsOnly = vi.fn<ReleaseFetch>(async url => url.includes('registry') ? { ok: true, json: async () => ({ latest: '0.9.1' }), text: async () => '' } : { ok: false, json: async () => ({}), text: async () => '' });
    await expect(discoverPublicRelease('0.9.0', 'stable', tagsOnly)).resolves.toEqual({ version: '0.9.1', notes: null });
  });
  test('a failed CHANGELOG read is retried instead of cached', async () => {
    let fail = true;
    const fetcher = vi.fn<ReleaseFetch>(async () => ({ ok: !fail, json: async () => ({}), text: async () => '## [0.8.1] - x\n- Fixed' }));
    await expect(readReleaseNotes('0.8.0', '0.8.1', 'stable', fetcher)).rejects.toThrow();
    fail = false;
    await expect(readReleaseNotes('0.8.0', '0.8.1', 'stable', fetcher)).resolves.toBe('## [0.8.1] - x\n- Fixed');
    await expect(readReleaseNotes('0.8.0', '0.8.1', 'stable', fetcher)).resolves.toBe('## [0.8.1] - x\n- Fixed');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  test('invalid or non-increasing versions never build a request URL', async () => {
    const fetcher = remote();
    await expect(readReleaseNotes('0.4.0', '../main', 'stable', fetcher)).resolves.toBeNull();
    await expect(readReleaseNotes('0.4.0', '0.3.0', 'stable', fetcher)).resolves.toBeNull();
    await expect(discoverPublicRelease('dev', 'stable', fetcher)).rejects.toThrow('release_version_invalid');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
