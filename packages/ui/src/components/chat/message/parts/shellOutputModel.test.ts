import { describe, expect, test } from 'vitest';

import {
    formatShellCommandFirstLinePreview,
    isMultiLineOrLongCommand,
    parseShellOutput,
    readMetadataExitCode,
    stripTrailingExitCode,
} from './shellOutputModel';

describe('stripTrailingExitCode', () => {
    test('strips trailing Exit code banner and trailing blank lines without mutating input', () => {
        const raw = '{"state": "running", "tmux": "agy-e617296134c782b3dac7"}\n\nExit code: 75';
        const result = stripTrailingExitCode(raw);

        expect(result).toEqual({
            cleanBody: '{"state": "running", "tmux": "agy-e617296134c782b3dac7"}',
            exitCode: 75,
        });
    });

    test('strips only trailing blank lines when no Exit code banner exists', () => {
        const raw = 'first line\n\n  indented result\r\n\r\n';
        expect(stripTrailingExitCode(raw)).toEqual({
            cleanBody: 'first line\n\n  indented result',
            exitCode: null,
        });
    });

    test('handles standalone Exit code banner and ignores mid-line mentions', () => {
        expect(stripTrailingExitCode('Exit code: 1\n')).toEqual({ cleanBody: '', exitCode: 1 });
        expect(stripTrailingExitCode('message says Exit code: 2')).toEqual({
            cleanBody: 'message says Exit code: 2',
            exitCode: null,
        });
    });
});

describe('readMetadataExitCode', () => {
    test('reads exitCode and exit_code from metadata', () => {
        expect(readMetadataExitCode({ exitCode: 0 })).toBe(0);
        expect(readMetadataExitCode({ exit_code: 75 })).toBe(75);
        expect(readMetadataExitCode({ exitCode: '127' })).toBe(127);
        expect(readMetadataExitCode({ exitCode: 0, exit_code: 2 })).toBe(0);
        expect(readMetadataExitCode({})).toBeNull();
        expect(readMetadataExitCode(undefined)).toBeNull();
    });
});

describe('parseShellOutput', () => {
    test('parses flat JSON after stripping trailing Exit code and preserves raw large integers', () => {
        const raw = '{"state": "running", "job_id": 9007199254740993, "tmux": "agy-e617296134c782b3dac7"}\n\nExit code: 75';
        const parsed = parseShellOutput(raw);

        expect(parsed.exitCode).toBe(75);
        expect(parsed.isJson).toBe(true);
        expect(parsed.isFlatObject).toBe(true);
        expect(parsed.cleanBody).toBe('{"state": "running", "job_id": 9007199254740993, "tmux": "agy-e617296134c782b3dac7"}');
        expect(parsed.summaryHint).toBe('state: running · tmux: agy-e617296134c…');
        expect(parsed.lineCount).toBe(1);
        expect(parsed.truncatedLineCount).toBe(0);
    });

    test('prefers authoritative metadata exitCode over banner exit code', () => {
        const parsed = parseShellOutput('{"ok": true}\n\nExit code: 2', { exitCode: 0 });
        expect(parsed.exitCode).toBe(0);
        expect(parsed.isJson).toBe(true);
        expect(parsed.cleanBody).toBe('{"ok": true}');
    });

    test('classifies nested JSON objects and arrays with concise summaries', () => {
        const nested = JSON.stringify(
            {
                ok: true,
                total: 24,
                sessions: [
                    { id: 'ses_1', status: 'busy' },
                    { id: 'ses_2', status: 'idle' },
                ],
            },
            null,
            2,
        );
        const parsedNested = parseShellOutput(nested, { exitCode: 0 });
        expect(parsedNested.isJson).toBe(true);
        expect(parsedNested.isFlatObject).toBe(false);
        expect(parsedNested.summaryHint).toBe('ok: true · 2 sessions (total 24)');
        expect(parsedNested.previewLines).toHaveLength(4);
        expect(parsedNested.truncatedLineCount).toBe(parsedNested.lineCount - 4);

        const parsedArray = parseShellOutput('[1, 2, 3]');
        expect(parsedArray.isJson).toBe(true);
        expect(parsedArray.isFlatObject).toBe(false);
        expect(parsedArray.summaryHint).toBe('3 items');
    });

    test('detects mixed JSONL streams and summarizes structured event counts', () => {
        const raw = [
            '[verify] checking manifests...',
            '{"target":"vercel","detected":true,"latencyMs":142}',
            '{"target":"edgeone","detected":true,"latencyMs":218}',
            '{"target":"ios-builtin","detected":false,"reason":"floor raised"}',
            '[verify] done',
            '',
            'Exit code: 0',
        ].join('\n');

        const parsed = parseShellOutput(raw);
        expect(parsed.isJson).toBe(false);
        expect(parsed.hasMixedJson).toBe(true);
        expect(parsed.mixedSegments).toHaveLength(5);
        expect(parsed.mixedSegments[0]).toEqual({ type: 'text', text: '[verify] checking manifests...' });
        expect(parsed.mixedSegments[1]?.type).toBe('json');
        expect(parsed.summaryHint).toBe('3 events · 2 ok / 1 warn');
        expect(parsed.exitCode).toBe(0);
    });

    test('extracts concise test runner summaries and counts error lines', () => {
        const raw = [
            ' RUN  v4.1.11 /workspace',
            ' ✓ passes test 1',
            ' × restores scroll anchor 41ms',
            '   AssertionError: expected 428 to be 412',
            ' Test Files  1 failed (1)',
            '      Tests  1 failed | 12 passed (13)',
            '',
            'Exit code: 1',
        ].join('\n');

        const parsed = parseShellOutput(raw);
        expect(parsed.isJson).toBe(false);
        expect(parsed.hasMixedJson).toBe(false);
        expect(parsed.exitCode).toBe(1);
        expect(parsed.summaryHint).toBe('1 failed · 12 passed');
        expect(parsed.errorLineCount).toBeGreaterThanOrEqual(2);
        expect(parsed.previewLines).toHaveLength(4);
        expect(parsed.truncatedLineCount).toBe(2);
    });

    test('omits summary pill for empty or plain ordinary text to avoid visual noise', () => {
        const empty = parseShellOutput('', { exitCode: 0 });
        expect(empty.cleanBody).toBe('');
        expect(empty.lineCount).toBe(0);
        expect(empty.previewLines).toEqual([]);
        expect(empty.summaryHint).toBeNull();

        const plain = parseShellOutput('src\npackages\ndocs\n', { exitCode: 0 });
        expect(plain.cleanBody).toBe('src\npackages\ndocs');
        expect(plain.lineCount).toBe(3);
        expect(plain.summaryHint).toBeNull();
    });
});

describe('command display helpers', () => {
    test('detects multi-line or long commands and strips trailing line continuation in preview', () => {
        expect(isMultiLineOrLongCommand('git status')).toBe(false);
        expect(isMultiLineOrLongCommand('echo a \\\n  && echo b')).toBe(true);
        expect(isMultiLineOrLongCommand('x'.repeat(80))).toBe(true);

        expect(formatShellCommandFirstLinePreview('python3 script.py wait \\\n  --job-dir /tmp/foo')).toBe(
            'python3 script.py wait',
        );
        expect(formatShellCommandFirstLinePreview('a'.repeat(120), 20)).toBe(`${'a'.repeat(19)}…`);
    });
});
