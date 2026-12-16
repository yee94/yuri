import { describe, expect, it } from 'vitest';
import type { ChangesSource } from './chat-changes-model';
import {
  computeDesktopTurnSourceKey,
  findMatchingDiffFile,
  hasUsableDiffBody,
  isCompleteTurnSource,
  isEmptyDiffContent,
  matchesDiffFilePath,
  relativeDiffPath,
} from './desktop-diff-core';

type TurnSource = Extract<ChangesSource, { kind: 'turn' }>;

function makeTurnSource(overrides: Partial<TurnSource> = {}): TurnSource {
  return {
    kind: 'turn',
    directory: '/repo',
    sessionID: 'ses_1',
    messageID: 'msg_1',
    files: [],
    ...overrides,
  };
}

describe('desktop-diff-core', () => {
  it('distinguishes separate single-file edits in the same turn even on the same file', () => {
    const editA = makeTurnSource({
      path: 'packages/gateway/src/domains/assistants/service.ts',
      files: [
        {
          path: 'packages/gateway/src/domains/assistants/service.ts',
          patch: '@@ -10,1 +10,1 @@\n-const a = 1;\n+const a = 2;',
          additions: 1,
          deletions: 1,
        },
      ],
    });
    const editB = makeTurnSource({
      path: 'packages/gateway/src/domains/assistants/other.ts',
      files: [
        {
          path: 'packages/gateway/src/domains/assistants/other.ts',
          patch: '@@ -1,1 +1,1 @@\n-const b = 1;\n+const b = 2;',
          additions: 1,
          deletions: 1,
        },
      ],
    });
    const editASecondHunk = makeTurnSource({
      path: 'packages/gateway/src/domains/assistants/service.ts',
      files: [
        {
          path: 'packages/gateway/src/domains/assistants/service.ts',
          patch: '@@ -90,1 +90,1 @@\n-const z = 1;\n+const z = 2;',
          additions: 1,
          deletions: 1,
        },
      ],
    });

    const keyA = computeDesktopTurnSourceKey(editA);
    const keyB = computeDesktopTurnSourceKey(editB);
    const keyA2 = computeDesktopTurnSourceKey(editASecondHunk);

    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyA2);
    expect(keyB).not.toBe(keyA2);
  });

  it('keeps the same turnSourceKey when navigating between files of the same turn snapshot', () => {
    const files = [
      { path: 'src/a.ts', additions: 2, deletions: 1 },
      { path: 'src/b.ts', additions: 3, deletions: 0 },
    ];
    const openA = makeTurnSource({ path: 'src/a.ts', revision: 'rev-1', files });
    const openB = makeTurnSource({ path: 'src/b.ts', revision: 'rev-1', files });

    expect(computeDesktopTurnSourceKey(openA)).toBe(computeDesktopTurnSourceKey(openB));
    const runningWrite = makeTurnSource({ path: 'nsh.json', files: [{ path: 'nsh.json', patch: '', after: '{"a":1}' }] });
    const completedWrite = makeTurnSource({ path: 'nsh.json', files: [{ path: 'nsh.json', patch: '', after: '{"a":1}', writeFallback: true }] });
    expect(computeDesktopTurnSourceKey(runningWrite)).not.toBe(computeDesktopTurnSourceKey(completedWrite));
  });

  it('detects usable diff bodies and complete inline turn sources accurately', () => {
    expect(hasUsableDiffBody({ path: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' })).toBe(true);
    expect(hasUsableDiffBody({ path: 'a.ts', before: '', after: 'hello' })).toBe(true);
    expect(hasUsableDiffBody({ path: 'a.png', isBinary: true })).toBe(true);
    expect(hasUsableDiffBody({ path: 'new.ts', patch: '', after: 'only-after' })).toBe(false);
    expect(hasUsableDiffBody({ path: 'slim.ts' })).toBe(false);

    expect(isCompleteTurnSource(makeTurnSource({ files: [] }))).toBe(false);
    expect(
      isCompleteTurnSource(
        makeTurnSource({
          files: [{ path: 'a.ts', before: 'old', after: 'new' }],
        }),
      ),
    ).toBe(true);
    expect(
      isCompleteTurnSource(
        makeTurnSource({
          files: [
            { path: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' },
            { path: 'b.ts', patch: '', after: 'content-without-before' },
          ],
        }),
      ),
    ).toBe(false);
  });

  it('matches relative and absolute diff file paths against the tab directory', () => {
    expect(relativeDiffPath('/repo/src/app.ts', '/repo')).toBe('src/app.ts');
    expect(relativeDiffPath('/repo/src/app.ts', '/repo/')).toBe('src/app.ts');
    expect(relativeDiffPath('src/app.ts', '/repo')).toBe('src/app.ts');

    expect(matchesDiffFilePath('src/app.ts', '/repo/src/app.ts', '/repo')).toBe(true);
    expect(matchesDiffFilePath('/repo/src/app.ts', 'src/app.ts', '/repo')).toBe(true);
    expect(matchesDiffFilePath('src/other.ts', '/repo/src/app.ts', '/repo')).toBe(false);

    const files = [
      { path: 'packages/gateway/src/a.ts' },
      { path: 'packages/gateway/src/b.ts', repoRelativePath: 'src/b.ts' },
    ];
    expect(
      findMatchingDiffFile(files, '/repo/packages/gateway/src/a.ts', '/repo')?.path,
    ).toBe('packages/gateway/src/a.ts');
    expect(findMatchingDiffFile(files, 'src/b.ts', '/repo')?.path).toBe(
      'packages/gateway/src/b.ts',
    );
  });

  it('detects empty diffs both for empty unified patches and identical before/after file pairs', () => {
    expect(isEmptyDiffContent({ path: 'a.ts', before: 'same\nlines', after: 'same\nlines' })).toBe(true);
    expect(isEmptyDiffContent({ path: 'a.ts', before: '', after: '' })).toBe(true);
    expect(isEmptyDiffContent({ path: 'a.ts', before: 'old', after: 'new' })).toBe(false);
    expect(isEmptyDiffContent({ path: 'a.ts', patch: '   ' })).toBe(true);
    expect(isEmptyDiffContent({ path: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' })).toBe(false);
    expect(isEmptyDiffContent({ path: 'img.png', before: '', after: '', isBinary: true })).toBe(false);
    expect(isEmptyDiffContent(null)).toBe(false);
  });
});
