import { describe, expect, test, vi } from 'vitest';
import { changeGroups, changesSnapshot, createChangesReader, nativeChangeLocation, nativeSourceHunks, patchLines, sameChangesSnapshot } from './chat-changes-model';
import { buildChangesTree, flattenChangesTree } from './chat-changes-tree.js';
import { nativeToolDetails } from './transcript-tools-model';

describe('native Changes authority', () => {
  test('workspace reads the same full side texts as MobileDiffDetail so collapsed context and source targets remain available', async () => {
    const calls: string[] = [];
    const reader = createChangesReader({ kind: 'workspace', directory: '/fixture' }, async path => { calls.push(path); return { original: 'one\nold\nthree', modified: 'one\nnew\nthree', isBinary: false }; });
    await reader.select('a.ts', true);
    expect(calls).toEqual(['/api/git/file-diff?directory=%2Ffixture&path=a.ts&staged=true']);
    expect(reader.state().diff).toEqual({ path: 'a.ts', before: 'one\nold\nthree', after: 'one\nnew\nthree', isBinary: false });
    expect(reader.state().diffError).toBe('');
  });
  test('native hunk navigation converts one-based source lines and supports insertion/deletion and nearest changes', () => {
    const hunks = [{ index: 0, oldStart: 4, oldLines: 0, newStart: 4, newLines: 2 }, { index: 1, oldStart: 19, oldLines: 2, newStart: 21, newLines: 0 }];
    expect(nativeChangeLocation([])).toBeUndefined();
    expect(nativeChangeLocation(hunks)).toEqual({ index: 0, line: 5 });
    expect(nativeChangeLocation(hunks, 6)).toEqual({ index: 0, line: 5 });
    expect(nativeChangeLocation(hunks, 20)).toEqual({ index: 1, line: 20 });
    expect(nativeChangeLocation(hunks, 200)).toEqual({ index: 1, line: 20 });
  });
  test('patch ref text offsets map back to source lines across sparse hunk headers', () => {
    const patch = '@@ -8,2 +8,2 @@\n same\n-old\n+new\n@@ -120 +120 @@\n-old target\n+new target';
    const result = nativeSourceHunks([{ index: 0, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }, { index: 1, oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }], patch);
    expect(nativeChangeLocation(result)).toEqual({ index: 0, line: 9 });
    expect(nativeChangeLocation(result, 120)).toEqual({ index: 1, line: 120 });
  });
  test('an explicit empty historical text pair is a clean diff, not missing authority or a Git fallback', async () => {
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'empty', before: '', after: '' }] }, async () => { throw new Error('Must not fetch'); });
    await reader.select('empty');
    expect(reader.state().diff).toEqual({ path: 'empty', before: '', after: '' });
    expect(reader.state().diffError).toBe('');
  });
  test.each([
    { path: 'thin.ts', patch: '' },
    { path: 'thin.ts', patch: '   ' },
    { path: 'thin.ts', patch: 'not a unified patch' },
    { path: 'thin.ts', patch: '@@ -1,2 +1,2 @@\n-old\n+new' },
    { path: 'thin.ts', before: 'only before' },
    { path: 'thin.ts', after: 'only after' },
  ])('incomplete historical snapshot %j hydrates only its exact turn/file', async file => {
    const calls: string[] = [];
    const reader = createChangesReader({ kind: 'turn', directory: '/worktrees/non-default', sessionID: 'original-session', messageID: 'original-message', files: [file] }, async path => {
      calls.push(path); return { diff: { file: 'thin.ts', before: 'original before', after: 'original after' } };
    });
    await reader.select('thin.ts');
    expect(calls).toEqual(['/api/yuri/sessions/original-session/changes?directory=%2Fworktrees%2Fnon-default&messageID=original-message&file=thin.ts']);
    expect(reader.state().diff).toMatchObject({ before: 'original before', after: 'original after' });
  });
  test('hydrated one-sided or empty-patch history remains unavailable, but an explicit empty pair is authoritative', async () => {
    let response: object = { file: 'thin.ts', patch: '' };
    const calls: string[] = [];
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'thin.ts', patch: '' }] }, async path => { calls.push(path); return { diff: response }; });
    await reader.select('thin.ts'); expect(reader.state().diff).toBeNull(); expect(reader.state().diffError).not.toBe('');
    response = { file: 'thin.ts', before: 'one side' }; await reader.retryDiff(); expect(reader.state().diff).toBeNull();
    response = { file: 'thin.ts', patch: 'invalid non-empty patch', before: '', after: '' }; await reader.retryDiff();
    expect(reader.state().diff).toEqual({ path: 'thin.ts', before: '', after: '' }); expect(reader.state().diffError).toBe('');
    expect(calls).toHaveLength(3); expect(calls.every(path => path.startsWith('/api/yuri/sessions/s/changes?'))).toBe(true);
  });
  test('historical failures that retry cannot fix are unavailable; transient Host failures stay retryable', async () => {
    let next: () => unknown = () => ({ diff: { file: 'thin.ts', after: 'only after' } });
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'thin.ts', after: 'only after' }] }, async () => next());
    await reader.select('thin.ts');
    expect(reader.state()).toMatchObject({ diff: null, diffError: 'Historical diff body unavailable', diffUnavailable: true });
    next = () => { throw Object.assign(new Error('HTTP 502: upstream'), { status: 502 }); };
    await reader.retryDiff();
    expect(reader.state()).toMatchObject({ diff: null, diffError: 'HTTP 502: upstream', diffUnavailable: false });
    next = () => { throw Object.assign(new Error('HTTP 400: messageID is required'), { status: 400, code: 'invalid_message' }); };
    await reader.retryDiff();
    expect(reader.state()).toMatchObject({ diff: null, diffUnavailable: true });
    next = () => { throw Object.assign(new Error('HTTP 404: not found'), { status: 404 }); };
    await reader.retryDiff();
    expect(reader.state()).toMatchObject({ diff: null, diffUnavailable: true });
    reader.back();
    expect(reader.state()).toMatchObject({ path: '', diffError: '', diffUnavailable: false });
    await reader.select('missing.ts');
    expect(reader.state()).toMatchObject({ diffError: 'Historical file unavailable', diffUnavailable: true });
  });
  test('workspace diff failures remain retryable even when the Host answers 404', async () => {
    const reader = createChangesReader({ kind: 'workspace', directory: '/fixture' }, async () => { throw Object.assign(new Error('HTTP 404: gone'), { status: 404 }); });
    await reader.select('a.ts');
    expect(reader.state()).toMatchObject({ diff: null, diffError: 'HTTP 404: gone', diffUnavailable: false });
  });
  test.each([
    { name: 'apply_patch', state: { metadata: { files: [{ relativePath: 'tool.ts' }] } } },
    { name: 'write', state: { input: { path: 'tool.ts', content: 'only new side' } } },
  ])('production tool snapshot %j cannot bypass exact historical hydration with its empty patch', async tool => {
    const files = nativeToolDetails(tool).files;
    expect(files[0].patch).toBe('');
    const reads: string[] = [];
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 'original', messageID: 'turn', files }, async path => { reads.push(path); return { diff: { file: 'tool.ts', before: 'old full body', after: 'new full body' } }; });
    await reader.select('tool.ts'); expect(reader.state().diff?.before).toBe('old full body');
    expect(reads).toEqual(['/api/yuri/sessions/original/changes?directory=%2Ffixture&messageID=turn&file=tool.ts']);
  });
  test('historical binary patch markers remain binary without reading current files or Git', async () => {
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'old.png', patch: 'diff --git a/old.png b/old.png\nBinary files a/old.png and b/old.png differ' }] }, async () => { throw new Error('No current Git'); });
    await reader.select('old.png'); expect(reader.state().diff?.isBinary).toBe(true);
  });
  test('native type boundary reuses Web tree collapse and directory batch membership', () => {
    const tree = buildChangesTree([{ path: 'folder/sub/a.ts', index: ' ', working_dir: 'M' }, { path: 'folder/b.ts', index: '?', working_dir: '?' }]);
    expect(tree.children.get('folder')?.files.map(file => file.path)).toEqual(['folder/sub/a.ts', 'folder/b.ts']);
    expect(flattenChangesTree(tree, new Set()).map(row => row.key)).toEqual(['dir:folder']);
    expect(flattenChangesTree(tree, new Set(['folder', 'folder/sub'])).map(row => row.key)).toEqual(['dir:folder', 'dir:folder/sub', 'file:folder/sub/a.ts', 'file:folder/b.ts']);
  });
  test('groups staged and working independently, deduplicates and sorts paths', () => {
    const groups = changeGroups(changesSnapshot({ isClean: false, files: [
      { path: 'z.ts', index: 'M', working_dir: 'M' },
      { path: 'a.ts', index: '?', working_dir: '?' },
      { path: 'z.ts', index: 'M', working_dir: 'M' },
    ] }));
    expect(groups.map(group => [group.staged, group.files.map(file => file.path)])).toEqual([[true, ['z.ts']], [false, ['a.ts', 'z.ts']]]);
    expect(() => changesSnapshot({ isClean: false, files: [{ path: 'x' }] })).toThrow();
    expect(changesSnapshot({ isClean: false, files: [], oversized: true }).oversized).toBe(true);
  });

  test('patch line numbers and first change do not mistake headers for changed content', () => {
    const lines = patchLines('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -8,2 +8,2 @@\n same\n-old\n+new\n\\ No newline at end of file');
    expect(lines.filter(line => line.kind === 'added' || line.kind === 'removed').map(line => [line.kind, line.oldLine, line.newLine])).toEqual([['removed', 9, null], ['added', null, 9]]);
    expect(lines[2].kind).toBe('meta');
  });

  test('failed status refresh preserves authority and successful empty clears it', async () => {
    let mode = 0;
    const reader = createChangesReader({ kind: 'workspace', directory: '/fixture' }, async () => {
      if (mode === 1) throw new Error('offline');
      return { isClean: mode === 2, files: mode === 2 ? [] : [{ path: 'a', index: ' ', working_dir: 'M' }] };
    });
    await reader.refresh(); const previous = reader.state().snapshot;
    mode = 1; await reader.refresh();
    expect(reader.state().snapshot).toBe(previous); expect(reader.state().error).toBe('offline');
    mode = 2; await reader.refresh(); expect(reader.state().snapshot?.files).toEqual([]);
  });
  test('only an explicit check=false authority shows the non-repository state after status failure', async () => {
    let mode = 'offline';
    const reader = createChangesReader({ kind: 'workspace', directory: '/fixture' }, async path => {
      if (path.includes('/check?')) { if (mode === 'not-git') return { isGitRepository: false }; throw new Error('check offline'); }
      if (mode === 'valid') return { isClean: false, files: [{ path: 'a', index: 'M', working_dir: ' ' }] };
      throw new Error('status failed');
    });
    await reader.refresh(); expect(reader.state().gitRepository).toBeNull(); expect(reader.state().error).toBe('status failed');
    mode = 'valid'; await reader.refresh(); expect(reader.state().gitRepository).toBe(true);
    mode = 'offline'; await reader.refresh(); expect(reader.state().snapshot?.files.length).toBe(1); expect(reader.state().error).toBe('status failed');
    mode = 'not-git'; await reader.refresh(); expect(reader.state().gitRepository).toBe(false); expect(reader.state().snapshot).toBeNull(); expect(reader.state().error).toBe('');
  });

  test('history never reads workspace, unknown bodies fail rather than rendering empty success', async () => {
    const calls: string[] = [];
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'old.ts', patch: '@@ -1 +1 @@\n-old\n+history' }, { path: 'thin.ts' }] }, async path => { calls.push(path); return { diff: '+CURRENT' }; });
    await reader.refresh(); await reader.select('old.ts');
    expect(reader.state().diff?.patch).toContain('+history');
    expect(calls).toEqual([]);
    await reader.select('thin.ts'); expect(reader.state().diff).toBeNull(); expect(reader.state().diffError).not.toBe('');
    expect(calls).toEqual(['/api/yuri/sessions/s/changes?directory=%2Ffixture&messageID=m&file=thin.ts', '/api/session/s/diff?directory=%2Ffixture&messageID=m']);
  });

  test('close, newer selection and Host fences reject late reads', async () => {
    const pending: Array<(value: unknown) => void> = [];
    let host = 1;
    const reader = createChangesReader({ kind: 'workspace', directory: '/fixture' }, () => new Promise(resolve => pending.push(resolve)), () => host === 1);
    const first = reader.select('a', true), second = reader.select('b', false);
    pending[1]({ original: '', modified: '+b' }); await second; pending[0]({ original: '', modified: '+a' }); await first;
    expect(reader.state().path).toBe('b'); expect(reader.state().diff?.after).toBe('+b');
    const third = reader.select('c'); reader.cancel(); pending[2]({ original: '', modified: '+c' }); await third;
    expect(reader.state().diff).toBeNull();
    const fourth = reader.select('d'); host = 2; pending[3]({ original: '', modified: '+d' }); await fourth;
    expect(reader.state().diff).toBeNull();
  });

  test('failed diff refresh retains exact file body, switching staged scope never reuses it', async () => {
    let fail = false; const paths: string[] = [];
    const reader = createChangesReader({ kind: 'workspace', directory: '/fixture' }, async path => { paths.push(path); if (fail) throw new Error('diff offline'); return { original: '', modified: '+authority' }; });
    await reader.select('a.ts', true); fail = true; await reader.retryDiff();
    expect(reader.state().diff?.after).toBe('+authority'); expect(reader.state().diffError).toBe('diff offline');
    await reader.select('a.ts', false); expect(reader.state().diff).toBeNull(); expect(paths[2]).toContain('staged=false');
  });

  test('thin historical body uses exact turn/file route, failure does not fall back to Git', async () => {
    const paths: string[] = [];
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'user-2', files: [{ path: 'a.ts' }] }, async path => { paths.push(path); return { diff: { file: 'a.ts', patch: '@@ -1 +1 @@\n-old\n+turn-two' } }; });
    await reader.select('a.ts');
    expect(reader.state().diff?.patch).toContain('+turn-two');
    expect(paths).toEqual(['/api/yuri/sessions/s/changes?directory=%2Ffixture&messageID=user-2&file=a.ts']);
  });

  test('oversized inline patches stop before parsing or fetching, and other files still open', async () => {
    const patch = '@@ -1 +1,20001 @@\n-old\n' + '+x\n'.repeat(20_001);
    const read = vi.fn(async () => { throw new Error('An inline diff should not fetch'); });
    const reader = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [
      { path: 'large.ts', patch }, { path: 'small.ts', patch: '@@ -1 +1 @@\n-old\n+small' },
    ] }, read);
    await reader.select('large.ts');
    expect(reader.state()).toMatchObject({ path: 'large.ts', diff: null, diffLoading: false, diffTooLarge: true });
    expect(read).not.toHaveBeenCalled();
    await reader.select('small.ts');
    expect(reader.state()).toMatchObject({ diff: { path: 'small.ts' }, diffTooLarge: false });
  });

  test('workspace and fetched historical bodies obey the same rendering limits', async () => {
    const body = 'x'.repeat(17_000);
    const workspace = createChangesReader({ kind: 'workspace', directory: '/fixture' }, async () => ({ original: '', modified: body }));
    const history = createChangesReader({ kind: 'turn', directory: '/fixture', sessionID: 's', messageID: 'm', files: [{ path: 'file.ts' }],
      loadFile: async path => ({ path, before: '', after: body }),
    }, async () => { throw new Error('The turn loader owns this file'); });
    for (const reader of [workspace, history]) {
      await reader.select('file.ts');
      expect(reader.state()).toMatchObject({ diff: null, diffLoading: false, diffTooLarge: true });
      reader.back();
      expect(reader.state().diffTooLarge).toBe(false);
    }
  });

  test('silent refresh uses conditional since revision, skips no-op re-renders, and detects external commits cleanly', async () => {
    const calls: string[] = [];
    const notifications: Array<{ loading: boolean; isClean: boolean | undefined; error: string }> = [];
    let phase: 'dirty' | 'unchanged' | 'offline' | 'committed' = 'dirty';
    const reader = createChangesReader(
      { kind: 'workspace', directory: '/fixture' },
      async route => {
        calls.push(route);
        if (phase === 'dirty') {
          return {
            isClean: false,
            current: 'main',
            revision: 'full:rev1',
            files: [{ path: 'src/a.ts', index: 'M', working_dir: ' ' }],
            diffStats: { 'src/a.ts': { insertions: 10, deletions: 2 } },
          };
        }
        if (phase === 'unchanged') return { unchanged: true, revision: 'full:rev1' };
        if (phase === 'offline') throw new Error('transient');
        return { isClean: true, current: 'main', revision: 'full:rev2', files: [], diffStats: {} };
      },
      () => true,
      () => {
        const s = reader.state();
        notifications.push({ loading: s.loading, isClean: s.snapshot?.isClean, error: s.error });
      },
    );

    expect(await reader.refresh()).toBe(true);
    expect(reader.state().snapshot?.revision).toBe('full:rev1');
    expect(calls).toEqual(['/api/git/status?directory=%2Ffixture']);
    notifications.length = 0;

    // Silent check with unchanged revision emits zero notifications and does not toggle loading.
    phase = 'unchanged';
    expect(await reader.refresh({ silent: true })).toBe(false);
    expect(calls.at(-1)).toBe('/api/git/status?directory=%2Ffixture&since=full%3Arev1');
    expect(notifications).toEqual([]);

    // Transient silent poll failure preserves prior snapshot without surfacing error toast spam.
    phase = 'offline';
    expect(await reader.refresh({ silent: true })).toBe(false);
    expect(reader.state().snapshot?.files).toHaveLength(1);
    expect(reader.state().error).toBe('');
    expect(notifications).toEqual([]);

    // External git commit clears staged files immediately without flashing loading=true.
    phase = 'committed';
    expect(await reader.refresh({ silent: true })).toBe(true);
    expect(reader.state().snapshot?.isClean).toBe(true);
    expect(reader.state().snapshot?.files).toEqual([]);
    expect(reader.state().snapshot?.revision).toBe('full:rev2');
    expect(notifications).toEqual([{ loading: false, isClean: true, error: '' }]);
    expect(sameChangesSnapshot(reader.state().snapshot, { isClean: true, current: 'main', revision: 'full:rev2', files: [], diffStats: {} })).toBe(true);
  });

  test('captures depth-1 subRepositories directly from non-Git status without extra check round-trip', async () => {
    const calls: string[] = [];
    const reader = createChangesReader({ kind: 'workspace', directory: '/workspace/parent' }, async route => {
      calls.push(route);
      return {
        isGitRepository: false,
        files: [],
        branch: null,
        ahead: 0,
        behind: 0,
        subRepositories: ['/workspace/parent/repo-a', '/workspace/parent/repo-b', '/workspace/parent/repo-a'],
      };
    });
    expect(await reader.refresh()).toBe(false);
    expect(calls).toEqual(['/api/git/status?directory=%2Fworkspace%2Fparent']);
    expect(reader.state().gitRepository).toBe(false);
    expect(reader.state().snapshot).toBeNull();
    expect(reader.state().error).toBe('');
    expect(reader.state().subRepositories).toEqual(['/workspace/parent/repo-a', '/workspace/parent/repo-b']);
  });
});
