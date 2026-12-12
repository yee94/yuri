import { describe, expect, test } from 'bun:test';

import { aggregateToolPartLineDiffTotals, countWriteContentLines, findMetadataPatchFile, getDiffPatchEntries, getRenderablePatchInfo, getToolNavigationDiffEntries, getToolPartLineDiffTotals, toolFilePathsMatch } from './toolDiffUtils';

const identity = (path: string) => path;

describe('toolDiffUtils', () => {
    test('treats raw apply_patch envelopes as text, not visual diffs', () => {
        const entries = getDiffPatchEntries(undefined, [
            '*** Begin Patch',
            '*** Update File: src/app.ts',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            '*** End Patch',
        ].join('\n'), identity);

        expect(entries).toHaveLength(1);
        expect(entries[0]?.renderMode).toBe('text');
        expect(entries[0]?.patch).toContain('*** Begin Patch');
    });

    test('splits multi-file unified patches into one renderable entry per file', () => {
        const entries = getDiffPatchEntries(undefined, [
            '--- a/src/a.ts',
            '+++ b/src/a.ts',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            '--- a/src/b.ts',
            '+++ b/src/b.ts',
            '@@ -1 +1 @@',
            '-left',
            '+right',
        ].join('\n'), identity);

        expect(entries.map((entry) => entry.renderMode)).toEqual(['diff', 'diff']);
        expect(entries.map((entry) => entry.title)).toEqual(['src/a.ts', 'src/b.ts']);
    });

    test('uses metadata.files patches before top-level fallback diffs', () => {
        const entries = getDiffPatchEntries({
            files: [{
                relativePath: 'src/file.ts',
                patch: [
                    '--- a/src/file.ts',
                    '+++ b/src/file.ts',
                    '@@ -1 +1 @@',
                    '-old',
                    '+new',
                ].join('\n'),
            }],
        }, 'not a diff', identity);

        expect(entries).toHaveLength(1);
        expect(entries[0]?.renderMode).toBe('diff');
        expect(entries[0]?.title).toBe('src/file.ts');
    });

    test('reads the OpenCode 2 patch file path from metadata.files[].file', () => {
        const metadata = {
            files: [{
                file: 'packages/ui/src/stores/useSkillsStore.ts',
                patch: [
                    '--- a/packages/ui/src/stores/useSkillsStore.ts',
                    '+++ b/packages/ui/src/stores/useSkillsStore.ts',
                    '@@ -1 +1 @@',
                    '-old',
                    '+new',
                ].join('\n'),
                additions: 1,
                deletions: 1,
            }],
        };
        const entries = getToolNavigationDiffEntries('apply_patch', metadata, undefined, 'packages/ui/src/stores/useSkillsStore.ts', identity);
        expect(entries.map((entry) => entry.title)).toEqual(['packages/ui/src/stores/useSkillsStore.ts']);
        expect(entries[0]?.renderMode).toBe('diff');
    });

    test('synthesizes headers for valid headerless hunks', () => {
        const entries = getDiffPatchEntries(undefined, [
            '@@ -1 +1 @@',
            '-old',
            '+new',
        ].join('\n'), identity);

        expect(entries).toHaveLength(1);
        expect(entries[0]?.renderMode).toBe('diff');
        expect(getRenderablePatchInfo(entries[0]?.patch ?? '')).not.toBeNull();
    });

    test('keeps malformed unified patches as text fallbacks', () => {
        const entries = getDiffPatchEntries(undefined, [
            '--- a/src/file.ts',
            '+++ b/src/file.ts',
            '@@',
            '-old',
            '+new',
        ].join('\n'), identity);

        expect(entries).toHaveLength(1);
        expect(entries[0]?.renderMode).toBe('text');
        expect(entries[0]?.patch).toContain('@@');
    });

    test('keeps every file from one apply_patch call for Changes navigation', () => {
        const metadata = {
            files: [
                {
                    relativePath: 'src/a.ts',
                    patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
                },
                {
                    relativePath: 'src/b.ts',
                    patch: '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-left\n+right',
                },
            ],
        };

        const entries = getToolNavigationDiffEntries(
            'apply_patch',
            metadata,
            undefined,
            'src/a.ts',
            identity,
        );

        expect(entries.map((entry) => entry.title)).toEqual(['src/a.ts', 'src/b.ts']);
    });

    test('keeps every file from a top-level multi-file apply_patch diff', () => {
        const entries = getToolNavigationDiffEntries(
            'apply_patch',
            undefined,
            [
                '--- a/src/a.ts',
                '+++ b/src/a.ts',
                '@@ -1 +1 @@',
                '-old',
                '+new',
                '--- a/src/b.ts',
                '+++ b/src/b.ts',
                '@@ -1 +1 @@',
                '-left',
                '+right',
            ].join('\n'),
            'src/a.ts',
            identity,
        );

        expect(entries.map((entry) => entry.title)).toEqual(['src/a.ts', 'src/b.ts']);
    });

    test('treats a write-style added-file patch as a navigable single-file diff', () => {
        const patch = [
            '--- /dev/null',
            '+++ b/app/service/__typeprobe.ts',
            '@@ -0,0 +1,3 @@',
            '+line one',
            '+line two',
            '+line three',
        ].join('\n');

        const entries = getToolNavigationDiffEntries(
            'write',
            undefined,
            patch,
            'app/service/__typeprobe.ts',
            identity,
        );

        expect(entries).toHaveLength(1);
        expect(entries[0]?.renderMode).toBe('diff');
        expect(entries[0]?.title).toBe('app/service/__typeprobe.ts');
        expect(entries[0]?.patch).toContain('--- /dev/null');
        expect(entries[0]?.patch).toContain('+line one');
    });

    test('matches an absolute edit input path to the workspace-relative patch file', () => {
        const relative = 'packages/ui/src/components/ui/CommandPalette.tsx';
        const absolute = `/Users/dev/repo/${relative}`;
        const patch = `--- a/${relative}\n+++ b/${relative}\n@@ -1 +1 @@\n-old\n+new`;
        const other = 'packages/ui/src/components/ui/Other.tsx';

        expect(toolFilePathsMatch(absolute, relative)).toBe(true);
        expect(toolFilePathsMatch(relative, absolute)).toBe(true);
        expect(toolFilePathsMatch('src/a.ts', 'src/b.ts')).toBe(false);
        expect(toolFilePathsMatch('file.ts', 'src/file.ts')).toBe(false);
        expect(toolFilePathsMatch('/tmp/upload-replay.js', '/private/tmp/upload-replay.js')).toBe(true);

        const files = [
            { file: other, patch: '--- a/other\n+++ b/other\n@@ -1 +1 @@\n-a\n+b' },
            { file: relative, patch },
        ];
        expect(findMetadataPatchFile(files, absolute)).toEqual(files[1]);
        expect(findMetadataPatchFile([{ file: relative, patch }], absolute)).toEqual({ file: relative, patch });

        const entries = getToolNavigationDiffEntries('edit', { files }, patch, absolute, identity);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.title).toBe(relative);
        expect(entries[0]?.patch).toBe(patch);
    });

    test('keeps an outside /tmp edit patch selectable from either absolute form', () => {
        const patch = '--- a/tmp/upload-replay.js\n+++ b/tmp/upload-replay.js\n@@ -1 +1 @@\n-old\n+new';
        const entries = getToolNavigationDiffEntries('edit', {
            files: [{ file: '/private/tmp/upload-replay.js', patch }],
        }, patch, '/tmp/upload-replay.js', identity);

        expect(entries).toHaveLength(1);
        expect(entries[0]?.patch).toContain('+new');
        expect(toolFilePathsMatch(entries[0]?.title ?? '', '/tmp/upload-replay.js')).toBe(true);
    });

    test('keeps edit navigation scoped to its selected file', () => {
        const metadata = {
            files: [
                {
                    relativePath: 'src/a.ts',
                    patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
                },
                {
                    relativePath: 'src/b.ts',
                    patch: '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-left\n+right',
                },
            ],
        };

        const entries = getToolNavigationDiffEntries(
            'edit',
            metadata,
            undefined,
            'src/b.ts',
            identity,
        );

        expect(entries.map((entry) => entry.title)).toEqual(['src/b.ts']);
    });

    test('falls back as a complete turn when one apply_patch file cannot render', () => {
        const entries = getToolNavigationDiffEntries(
            'apply_patch',
            {
                files: [
                    {
                        relativePath: 'src/a.ts',
                        patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
                    },
                    {
                        relativePath: 'src/b.ts',
                        patch: 'malformed patch',
                    },
                ],
            },
            undefined,
            'src/a.ts',
            identity,
        );

        expect(entries).toEqual([]);
    });

    test('reads line totals from metadata, files, patch text, and write content', () => {
        expect(getToolPartLineDiffTotals({
            state: { metadata: { additions: '4', deletions: 2 } },
        })).toEqual({ added: 4, removed: 2 });

        expect(getToolPartLineDiffTotals({
            state: { metadata: { files: [{ additions: 1, deletions: 3 }, { additions: 2 }] } },
        })).toEqual({ added: 3, removed: 3 });

        expect(getToolPartLineDiffTotals({
            state: {
                metadata: {
                    files: [{ file: 'src/a.ts', additions: 12, deletions: 1, patch: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n' }],
                },
            },
        })).toEqual({ added: 12, removed: 1 });

        expect(getToolPartLineDiffTotals({
            state: {
                metadata: {
                    files: [{ file: 'src/a.ts', patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n' }],
                },
            },
        })).toEqual({ added: 1, removed: 1 });

        expect(getToolPartLineDiffTotals({
            state: { metadata: { patch: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n' } },
        })).toEqual({ added: 1, removed: 1 });

        expect(getToolPartLineDiffTotals({
            state: { input: { content: 'alpha\nbeta' } },
        })).toEqual({ added: 2, removed: 0 });

        expect(aggregateToolPartLineDiffTotals([
            { state: { metadata: { additions: 1, deletions: 1 } } },
            { state: { input: { content: 'only' } } },
        ])).toEqual({ added: 2, removed: 1 });
    });

    test('excludes non-edit tools, active/failed calls, and no-op overwrites while supporting filediff and trailing newlines', () => {
        // Non-edit tools must never contribute diff counts even with content or diff-like metadata.
        for (const nonDiffTool of ['read', 'grep', 'glob', 'bash', 'shell', 'mcp_iwiki_create', 'runmark_memory', 'functions.read:2', 'default_api.webfetch']) {
            expect(getToolPartLineDiffTotals({
                tool: nonDiffTool,
                state: {
                    status: 'completed',
                    input: { content: 'line1\nline2\nline3\n' },
                    metadata: { additions: 9, deletions: 4, diff: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n' },
                },
            })).toEqual({ added: 0, removed: 0 });
        }

        // Active and failed file-edit / write calls must not report speculative or failed line counts.
        for (const status of ['pending', 'running', 'started', 'streaming', 'error', 'failed', 'aborted', 'cancelled', 'timeout']) {
            expect(getToolPartLineDiffTotals({
                tool: 'write',
                state: { status, input: { filePath: 'a.ts', content: 'one\ntwo\nthree\n' } },
            })).toEqual({ added: 0, removed: 0 });
            expect(getToolPartLineDiffTotals({
                tool: 'edit',
                state: { status, metadata: { additions: 5, deletions: 2 } },
            })).toEqual({ added: 0, removed: 0 });
        }

        // Authoritative metadata.filediff counts take precedence (including explicit 0/0 or before === after no-ops).
        expect(getToolPartLineDiffTotals({
            tool: 'edit',
            state: {
                status: 'completed',
                metadata: { filediff: { file: 'a.ts', additions: 7, deletions: 3 } },
            },
        })).toEqual({ added: 7, removed: 3 });

        expect(getToolPartLineDiffTotals({
            tool: 'write',
            state: {
                status: 'completed',
                input: { filePath: 'a.ts', content: 'one\ntwo\nthree\n' },
                metadata: { filediff: { file: 'a.ts', additions: 0, deletions: 0 } },
            },
        })).toEqual({ added: 0, removed: 0 });

        expect(getToolPartLineDiffTotals({
            tool: 'write',
            state: {
                status: 'completed',
                input: { filePath: 'a.ts', content: 'same\ncontent\n' },
                metadata: { filediff: { file: 'a.ts', before: 'same\ncontent\n', after: 'same\ncontent\n' } },
            },
        })).toEqual({ added: 0, removed: 0 });

        // Edit tools never fall back to input.content.
        expect(getToolPartLineDiffTotals({
            tool: 'edit',
            state: { status: 'completed', input: { content: 'not a write\nsecond line' } },
        })).toEqual({ added: 0, removed: 0 });

        // Prefixed/suffixed tool names still normalize cleanly.
        expect(getToolPartLineDiffTotals({
            tool: 'functions.write:1',
            state: { status: 'completed', input: { content: 'a\nb\n' } },
        })).toEqual({ added: 2, removed: 0 });
        expect(getToolPartLineDiffTotals({
            name: 'write',
            state: { status: 'completed', input: { content: 'a\nb\nc\n' } },
        })).toEqual({ added: 3, removed: 0 });

        // Trailing newline does not inflate write line count by 1.
        expect(countWriteContentLines({ content: '' })).toBe(0);
        expect(countWriteContentLines({ content: '\n' })).toBe(1);
        expect(countWriteContentLines({ content: 'one\n' })).toBe(1);
        expect(countWriteContentLines({ content: 'one\ntwo\n' })).toBe(2);
        expect(countWriteContentLines({ content: 'one\ntwo' })).toBe(2);
    });

    test('reuses cached totals for unchanged parts and invalidates if state mutates', () => {
        const part: {
            tool: string;
            state: { status: string; input?: { content: string }; metadata?: { diff?: string } };
        } = {
            tool: 'write',
            state: {
                status: 'completed',
                input: { content: `${'line\n'.repeat(302)}` },
            },
        };
        const first = getToolPartLineDiffTotals(part);
        const second = getToolPartLineDiffTotals(part);
        expect(first).toEqual({ added: 302, removed: 0 });
        expect(second).toBe(first);

        // In-place state mutation invalidates cache cleanly.
        part.state.status = 'error';
        expect(getToolPartLineDiffTotals(part)).toEqual({ added: 0, removed: 0 });

        part.state.status = 'completed';
        part.state.input = { content: 'only\n' };
        expect(getToolPartLineDiffTotals(part)).toEqual({ added: 1, removed: 0 });
    });

    test('scales across repeated streaming aggregations over large mixed turns', () => {
        const bigPatch = `--- a/big.ts\n+++ b/big.ts\n@@ -1,500 +1,500 @@\n${'+added\n-removed\n'.repeat(500)}`;
        const bigWrite = `${'export const x = 1;\n'.repeat(1000)}`;
        const parts: unknown[] = [];
        for (let index = 0; index < 180; index += 1) {
            parts.push({
                tool: index % 2 === 0 ? 'read' : 'grep',
                state: { status: 'completed', input: { filePath: `src/f${index}.ts` } },
            });
        }
        for (let index = 0; index < 10; index += 1) {
            parts.push({
                tool: 'edit',
                state: { status: 'completed', metadata: { diff: bigPatch } },
            });
            parts.push({
                tool: 'write',
                state: { status: 'completed', input: { content: bigWrite } },
            });
        }

        const expected = { added: 10 * 500 + 10 * 1000, removed: 10 * 500 };
        expect(aggregateToolPartLineDiffTotals(parts)).toEqual(expected);
        // 200 streaming ticks over 200 parts should stay tiny via WeakMap + O(1) non-diff skip.
        const start = performance.now();
        for (let tick = 0; tick < 200; tick += 1) {
            const totals = aggregateToolPartLineDiffTotals(parts);
            expect(totals).toEqual(expected);
        }
        expect(performance.now() - start).toBeLessThan(100);
    });
});
