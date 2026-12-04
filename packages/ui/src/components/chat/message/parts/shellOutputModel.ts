export type ShellMixedSegment =
    | { type: 'text'; text: string }
    | { type: 'json'; raw: string; value: Record<string, unknown> };

export interface ParsedShellOutput {
    cleanBody: string;
    exitCode: number | null;
    parsedJson: unknown | null;
    isJson: boolean;
    isFlatObject: boolean;
    mixedSegments: ShellMixedSegment[];
    hasMixedJson: boolean;
    lineCount: number;
    previewLines: string[];
    truncatedLineCount: number;
    errorLineCount: number;
    summaryHint: string | null;
}

export const SHELL_PEEK_MAX_LINES = 4;
export const SHELL_COMMAND_SINGLE_LINE_MAX = 74;

const TRAILING_EXIT_CODE_PATTERN = /(?:^|(?:\r?\n)+)Exit code:\s*(-?\d+)\s*$/i;
const TRAILING_NEWLINES_PATTERN = /[\r\n]+$/;

const SHELL_ERROR_LINE_PATTERN =
    /(×|✗|✘|\bFAIL\b|AssertionError|TypeError:|ReferenceError:|SyntaxError:|Error:|^\s*-\s+Expected\b|^\s*E\s+|Traceback\s+\(most recent call last\))/i;

const SHELL_ERROR_CONTEXT_PATTERN =
    /(×|✗|✘|\bFAIL\b|AssertionError|TypeError:|ReferenceError:|SyntaxError:|Error:|Expected|Received|^\s*at\s+|Test Files|Tests\s+\d|^\s*E\s+|Traceback)/i;

const PRIORITY_SUMMARY_KEYS = [
    'state',
    'status',
    'ok',
    'error',
    'message',
    'phase',
    'result',
    'tmux',
    'id',
    'sessionId',
    'session_id',
    'pid',
    'port',
    'version',
    'branch',
] as const;

const parseIntegerExitCode = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.trunc(value);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^-?\d+$/.test(trimmed)) {
            const parsed = Number.parseInt(trimmed, 10);
            if (Number.isFinite(parsed)) {
                return parsed;
            }
        }
    }
    return null;
};

export const readMetadataExitCode = (metadata: Record<string, unknown> | undefined): number | null => {
    if (!metadata || typeof metadata !== 'object') {
        return null;
    }
    const direct = parseIntegerExitCode(metadata.exitCode);
    if (direct !== null) {
        return direct;
    }
    return parseIntegerExitCode(metadata.exit_code);
};

export const stripTrailingExitCode = (rawOutput: string): { cleanBody: string; exitCode: number | null } => {
    if (!rawOutput || typeof rawOutput !== 'string') {
        return { cleanBody: '', exitCode: null };
    }

    const match = rawOutput.match(TRAILING_EXIT_CODE_PATTERN);
    if (!match) {
        return {
            cleanBody: rawOutput.replace(TRAILING_NEWLINES_PATTERN, ''),
            exitCode: null,
        };
    }

    const parsedCode = parseIntegerExitCode(match[1]);
    const bodyBeforeBanner = rawOutput.slice(0, match.index ?? rawOutput.length);
    return {
        cleanBody: bodyBeforeBanner.replace(TRAILING_NEWLINES_PATTERN, ''),
        exitCode: parsedCode,
    };
};

export const isShellErrorLine = (line: string): boolean => SHELL_ERROR_LINE_PATTERN.test(line);

export const isShellErrorContextLine = (line: string): boolean => SHELL_ERROR_CONTEXT_PATTERN.test(line);

const EVENT_LABEL_KEYS = ['target', 'event', 'type', 'name'];
const EVENT_META_KEYS = ['state', 'status', 'level', 'step_type', 'tool_name', 'name', 'step_index', 'duration_seconds', 'message', 'error', 'ok', 'detected'];

const isEventScalar = (value: unknown): boolean => value === null || typeof value !== 'object';
const isEventRecord = (value: unknown): value is Record<string, unknown> => (
    value !== null && typeof value === 'object' && !Array.isArray(value)
);

const formatEventValue = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.length}]`;
    if (!isEventRecord(value)) return String(value);
    const entries = Object.entries(value);
    const fields = entries.filter(([, child]) => isEventScalar(child)).slice(0, 3);
    if (fields.length === 0) return `{${entries.length}}`;
    return `{${fields.map(([key, child]) => `${key}=${String(child)}`).join(', ')}${entries.length > fields.length ? ', …' : ''}}`;
};

const hasWarningEventField = (record: Record<string, unknown>): boolean => (
    record.detected === false || record.ok === false || record.level === 'error' || record.level === 'warn'
    || record.state === 'ERROR' || record.state === 'FAILED' || record.status === 'ERROR' || record.status === 'FAILED'
    || record.error != null
);

export const describeShellEvent = (record: Record<string, unknown>) => {
    const labelKey = EVENT_LABEL_KEYS.find((key) => record[key] != null && isEventScalar(record[key]));
    const label = labelKey ? String(record[labelKey]) : null;
    const payload = label === null ? undefined : record[label];
    const rest = Object.entries(record).filter(([key]) => key !== labelKey);
    const fields = rest.length === 1 && rest[0][0] === label && isEventRecord(payload) ? Object.entries(payload) : rest;
    const scalars = fields.filter(([, value]) => isEventScalar(value));
    const priority = (key: string) => {
        const index = EVENT_META_KEYS.indexOf(key);
        return index < 0 ? EVENT_META_KEYS.length : index;
    };
    const detail = (scalars.length > 0 ? scalars : fields)
        .sort(([a], [b]) => priority(a) - priority(b))
        .slice(0, 5)
        .map(([key, value]) => `${key}=${formatEventValue(value)}`)
        .join(' · ');
    return { label, detail, warning: hasWarningEventField(record) || (isEventRecord(payload) && hasWarningEventField(payload)) };
};

const truncateSummaryToken = (value: string, maxLength: number): string => {
    const compact = value.replace(/\s+/g, ' ').trim();
    if (compact.length <= maxLength) {
        return compact;
    }
    return `${compact.slice(0, Math.max(1, maxLength - 1))}…`;
};

const formatSummaryScalar = (value: unknown, maxLength = 18): string => {
    if (value === null) return 'null';
    if (typeof value === 'string') return truncateSummaryToken(value, maxLength);
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return truncateSummaryToken(String(value), maxLength);
};

const summarizeFlatJsonObject = (record: Record<string, unknown>): string | null => {
    const keys = Object.keys(record);
    if (keys.length === 0) return null;

    const selectedKeys: string[] = [];
    const lowerKeyMap = new Map<string, string>();
    for (const key of keys) {
        const lower = key.toLowerCase();
        if (!lowerKeyMap.has(lower)) {
            lowerKeyMap.set(lower, key);
        }
    }

    for (const priorityKey of PRIORITY_SUMMARY_KEYS) {
        const matched = lowerKeyMap.get(priorityKey.toLowerCase());
        if (matched && !selectedKeys.includes(matched)) {
            selectedKeys.push(matched);
            if (selectedKeys.length >= 2) break;
        }
    }

    for (const key of keys) {
        if (selectedKeys.length >= 2) break;
        if (!selectedKeys.includes(key)) {
            selectedKeys.push(key);
        }
    }

    const parts = selectedKeys.map((key) => `${key}: ${formatSummaryScalar(record[key], 16)}`);
    return truncateSummaryToken(parts.join(' · '), 44);
};

const summarizeNestedJson = (value: unknown): string | null => {
    if (Array.isArray(value)) {
        return `${value.length} ${value.length === 1 ? 'item' : 'items'}`;
    }

    if (!value || typeof value !== 'object') {
        return null;
    }

    const record = value as Record<string, unknown>;
    const entries = Object.entries(record);
    if (entries.length === 0) {
        return '{}';
    }

    const parts: string[] = [];

    for (const priorityKey of PRIORITY_SUMMARY_KEYS) {
        const found = entries.find(([key, val]) => (
            key.toLowerCase() === priorityKey.toLowerCase()
            && (val === null || typeof val !== 'object')
        ));
        if (found) {
            parts.push(`${found[0]}: ${formatSummaryScalar(found[1], 14)}`);
            break;
        }
    }

    const primaryArray = entries.find(([, val]) => Array.isArray(val));
    if (primaryArray) {
        const [arrayKey, arrayVal] = primaryArray as [string, unknown[]];
        const total = typeof record.total === 'number' && Number.isFinite(record.total) && record.total > arrayVal.length
            ? ` (total ${record.total})`
            : '';
        parts.push(`${arrayVal.length} ${arrayKey}${total}`);
    }

    if (parts.length > 0) {
        return truncateSummaryToken(parts.join(' · '), 44);
    }

    const previewKeys = entries.slice(0, 3).map(([key]) => key).join(', ');
    return truncateSummaryToken(`{${previewKeys}${entries.length > 3 ? ', …' : ''}}`, 44);
};

const extractTestRunnerSummary = (lines: string[]): string | null => {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]?.trim() ?? '';
        if (!line) continue;

        // Vitest / Jest: "Tests  1 failed | 12 passed (13)" or "Tests: 1 failed, 12 passed, 13 total"
        if (/^Tests:?(\s|$)/i.test(line)) {
            const failed = line.match(/(\d+)\s+failed/i)?.[1];
            const passed = line.match(/(\d+)\s+passed/i)?.[1];
            const skipped = line.match(/(\d+)\s+(?:skipped|todo)/i)?.[1];
            const parts = [
                failed ? `${failed} failed` : null,
                passed ? `${passed} passed` : null,
                skipped ? `${skipped} skipped` : null,
            ].filter((part): part is string => part !== null);
            if (parts.length > 0) {
                return parts.join(' · ');
            }
        }

        // Pytest: "=== 1 failed, 12 passed in 0.42s ===" or "12 passed in 0.12s"
        if (/\b(?:passed|failed|error)\b.*\bin\s+\d+(?:\.\d+)?s\b/i.test(line)) {
            const failed = line.match(/(\d+)\s+failed/i)?.[1];
            const passed = line.match(/(\d+)\s+passed/i)?.[1];
            const skipped = line.match(/(\d+)\s+skipped/i)?.[1];
            const parts = [
                failed ? `${failed} failed` : null,
                passed ? `${passed} passed` : null,
                skipped ? `${skipped} skipped` : null,
            ].filter((part): part is string => part !== null);
            if (parts.length > 0) {
                return parts.join(' · ');
            }
        }
    }

    return null;
};

const summarizeMixedJsonl = (segments: ShellMixedSegment[]): string | null => {
    const jsonSegments = segments.filter(
        (segment): segment is Extract<ShellMixedSegment, { type: 'json' }> => segment.type === 'json',
    );
    if (jsonSegments.length === 0) {
        return null;
    }

    let warnCount = 0;
    let okCount = 0;
    for (const segment of jsonSegments) {
        const record = segment.value;
        const isWarn = record.detected === false
            || record.ok === false
            || record.level === 'error'
            || record.level === 'warn'
            || record.error != null;
        if (isWarn) {
            warnCount += 1;
        } else {
            okCount += 1;
        }
    }

    const base = `${jsonSegments.length} ${jsonSegments.length === 1 ? 'event' : 'events'}`;
    if (warnCount > 0 && okCount > 0) {
        return `${base} · ${okCount} ok / ${warnCount} warn`;
    }
    if (warnCount > 0) {
        return `${base} · ${warnCount} warn`;
    }
    return base;
};

export const parseShellOutput = (
    rawOutput: string,
    metadataOrExitCode?: Record<string, unknown> | number | null,
): ParsedShellOutput => {
    const { cleanBody, exitCode: extractedExitCode } = stripTrailingExitCode(rawOutput);
    const metadataExitCode = typeof metadataOrExitCode === 'number' || metadataOrExitCode === null
        ? metadataOrExitCode
        : readMetadataExitCode(metadataOrExitCode);
    const exitCode = metadataExitCode ?? extractedExitCode;

    const trimmed = cleanBody.trim();
    let parsedJson: unknown | null = null;
    let isJson = false;
    let isFlatObject = false;

    if (
        trimmed.length >= 2
        && ((trimmed.startsWith('{') && trimmed.endsWith('}'))
            || (trimmed.startsWith('[') && trimmed.endsWith(']')))
    ) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed !== null && typeof parsed === 'object') {
                parsedJson = parsed;
                isJson = true;
                if (!Array.isArray(parsed)) {
                    const values = Object.values(parsed as Record<string, unknown>);
                    isFlatObject = values.length >= 1
                        && values.length <= 8
                        && values.every((value) => value === null || typeof value !== 'object');
                }
            }
        } catch {
            // Keep non-JSON classification when body is not valid JSON.
        }
    }

    const lines = cleanBody.length > 0 ? cleanBody.split(/\r?\n/) : [];
    const lineCount = lines.length;
    const previewLines = lines.slice(0, SHELL_PEEK_MAX_LINES);
    const truncatedLineCount = Math.max(0, lineCount - SHELL_PEEK_MAX_LINES);

    let mixedSegments: ShellMixedSegment[] = [];
    let hasMixedJson = false;
    if (!isJson && lines.length > 0) {
        const candidateSegments: ShellMixedSegment[] = [];
        let textBuffer: string[] = [];
        const flushText = () => {
            if (textBuffer.length > 0) {
                candidateSegments.push({ type: 'text', text: textBuffer.join('\n') });
                textBuffer = [];
            }
        };

        for (const line of lines) {
            const trimmedLine = line.trim();
            if (trimmedLine.length >= 2 && trimmedLine.startsWith('{') && trimmedLine.endsWith('}')) {
                try {
                    const parsedLine = JSON.parse(trimmedLine);
                    if (parsedLine !== null && typeof parsedLine === 'object' && !Array.isArray(parsedLine)) {
                        flushText();
                        candidateSegments.push({
                            type: 'json',
                            raw: trimmedLine,
                            value: parsedLine as Record<string, unknown>,
                        });
                        hasMixedJson = true;
                        continue;
                    }
                } catch {
                    // Fall back to text segment for invalid JSON lines.
                }
            }
            textBuffer.push(line);
        }
        flushText();

        if (hasMixedJson) {
            mixedSegments = candidateSegments;
        }
    }

    const errorLineCount = lines.filter(isShellErrorLine).length;

    let summaryHint: string | null = null;
    if (trimmed.length > 0) {
        if (isJson && isFlatObject) {
            summaryHint = summarizeFlatJsonObject(parsedJson as Record<string, unknown>);
        } else if (isJson) {
            summaryHint = summarizeNestedJson(parsedJson);
        } else if (hasMixedJson) {
            summaryHint = summarizeMixedJsonl(mixedSegments);
        } else {
            summaryHint = extractTestRunnerSummary(lines);
        }
    }

    return {
        cleanBody,
        exitCode,
        parsedJson,
        isJson,
        isFlatObject,
        mixedSegments,
        hasMixedJson,
        lineCount,
        previewLines,
        truncatedLineCount,
        errorLineCount,
        summaryHint,
    };
};

export const isMultiLineOrLongCommand = (command: string): boolean => {
    if (!command) return false;
    return command.includes('\n') || command.trim().length > SHELL_COMMAND_SINGLE_LINE_MAX;
};

export const formatShellCommandFirstLinePreview = (command: string, maxLength = 100): string => {
    if (!command) return '';
    const rawFirstLine = command.split(/\r?\n/)[0] ?? '';
    const cleaned = rawFirstLine.replace(/\s*\\$/, '').trim();
    if (cleaned.length <= maxLength) {
        return cleaned;
    }
    return `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`;
};
