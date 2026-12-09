import { parsePatchFiles } from '@pierre/diffs';

export type DiffPatchEntry = {
    id: string;
    title: string;
    patch: string;
    renderMode: 'diff' | 'text';
};

const APPLY_PATCH_ENVELOPE_PATTERN = /^\*\*\*\s+(?:Begin Patch|End Patch|Add File:|Update File:|Delete File:|Move to:)/m;
const HUNK_HEADER_PATTERN = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m;
const GIT_DIFF_FILE_BREAK_PATTERN = /(?=^diff --git\s+)/gm;
const GIT_DIFF_FILE_BREAK_TEST = /^diff --git\s+/m;
const UNIFIED_DIFF_FILE_BREAK_PATTERN = /(?=^---\s+\S)/gm;
const UNIFIED_DIFF_FILE_BREAK_TEST = /^---\s+\S/m;

const isRecord = (value: unknown): value is Record<string, unknown> => {
    return typeof value === 'object' && value !== null;
};

const normalizePatchText = (patch: string): string => {
    return patch.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
};

const normalizeBareUnifiedHeaderLines = (patch: string): string => {
    let reachedHunk = false;
    return patch.split('\n').map((line) => {
        if (line.startsWith('@@')) {
            reachedHunk = true;
            return line;
        }

        if (reachedHunk) {
            return line;
        }

        const headerMatch = line.match(/^\s*(---|\+\+\+)\s+(.+)$/);
        if (!headerMatch) {
            return line;
        }

        const marker = headerMatch[1];
        const rawPath = headerMatch[2] ?? '';
        if (rawPath.trim() === '/dev/null') {
            return `${marker} /dev/null`;
        }

        return `${marker} ${rawPath.replace(/\\/g, '/')}`;
    }).join('\n');
};

const normalizeLooseUnifiedHunkBody = (patch: string): string => {
    let inHunk = false;
    return patch.split('\n').map((line) => {
        if (line.startsWith('@@')) {
            inHunk = true;
            return line;
        }

        if (!inHunk || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff --git')) {
            return line;
        }

        if (line.length === 0) {
            return ' ';
        }

        const first = line[0];
        if (first === ' ' || first === '+' || first === '-' || first === '\\') {
            return line;
        }

        return ` ${line}`;
    }).join('\n');
};

const formatHunkRange = (start: string, count: number): string => {
    return count === 1 ? start : `${start},${count}`;
};

const recountUnifiedHunkHeaders = (patch: string): string => {
    const lines = patch.split('\n');
    const result = [...lines];

    for (let index = 0; index < lines.length; index += 1) {
        const header = lines[index] ?? '';
        const match = header.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
        if (!match) {
            continue;
        }

        let oldCount = 0;
        let newCount = 0;
        for (let bodyIndex = index + 1; bodyIndex < lines.length; bodyIndex += 1) {
            const line = lines[bodyIndex] ?? '';
            if (line.startsWith('@@') || line.startsWith('--- ') || line.startsWith('diff --git')) {
                break;
            }

            if (line.startsWith('\\')) {
                continue;
            }

            if (line.startsWith('+')) {
                newCount += 1;
                continue;
            }

            if (line.startsWith('-')) {
                oldCount += 1;
                continue;
            }

            oldCount += 1;
            newCount += 1;
        }

        result[index] = `@@ -${formatHunkRange(match[1] ?? '0', oldCount)} +${formatHunkRange(match[2] ?? '0', newCount)} @@${match[3] ?? ''}`;
    }

    return result.join('\n');
};

const normalizeLooseUnifiedPatch = (patch: string): string => {
    return recountUnifiedHunkHeaders(normalizeLooseUnifiedHunkBody(normalizeBareUnifiedHeaderLines(normalizePatchText(patch))));
};

export const getPatchText = (value: unknown): string | undefined => {
    if (typeof value === 'string') {
        return /\S/.test(value) ? value : undefined;
    }

    if (isRecord(value)) {
        const patch = value.patch;
        if (typeof patch === 'string') {
            return /\S/.test(patch) ? patch : undefined;
        }
    }

    return undefined;
};

const normalizeParsedPath = (path: string | undefined): string => {
    const trimmed = (path ?? '').trim().replace(/\t.*$/, '');
    if (!trimmed || trimmed === '/dev/null') {
        return '';
    }
    return trimmed.replace(/^[ab]\//, '');
};

const makeSyntheticPath = (title: string): string => {
    const normalized = title.trim().replace(/\s+/g, '-');
    return normalized.length > 0 ? normalized : 'file';
};

const hasOnlyUnifiedDiffBodyLines = (patch: string): boolean => {
    let inHunk = false;
    for (const line of patch.split('\n')) {
        if (line.startsWith('@@')) {
            if (!HUNK_HEADER_PATTERN.test(line)) {
                return false;
            }
            inHunk = true;
            continue;
        }

        if (!inHunk || line.length === 0) {
            continue;
        }

        const first = line[0];
        if (first !== ' ' && first !== '+' && first !== '-' && first !== '\\') {
            return false;
        }
    }

    return true;
};

export const getRenderablePatchInfo = (patch: string): { patch: string; title?: string } | null => {
    const normalized = normalizeLooseUnifiedPatch(patch);
    if (
        !normalized
        || APPLY_PATCH_ENVELOPE_PATTERN.test(normalized)
        || !HUNK_HEADER_PATTERN.test(normalized)
        || !hasOnlyUnifiedDiffBodyLines(normalized)
    ) {
        return null;
    }

    try {
        const parsedPatches = parsePatchFiles(normalized, undefined, true);
        if (parsedPatches.length !== 1) {
            return null;
        }

        const files = parsedPatches[0]?.files ?? [];
        const file = files[0];
        if (files.length !== 1 || !file || file.hunks.length === 0) {
            return null;
        }

        return {
            patch: normalized,
            title: normalizeParsedPath(file.name),
        };
    } catch {
        return null;
    }
};

const getPatchChunks = (patch: string): string[] => {
    const isGitDiff = GIT_DIFF_FILE_BREAK_TEST.test(patch);
    const hasUnifiedDiff = UNIFIED_DIFF_FILE_BREAK_TEST.test(patch);
    if (!isGitDiff && !hasUnifiedDiff) {
        return [];
    }

    return patch
        .split(isGitDiff ? GIT_DIFF_FILE_BREAK_PATTERN : UNIFIED_DIFF_FILE_BREAK_PATTERN)
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk.length > 0);
};

const getPatchEntriesFromText = (
    patch: string,
    fallbackTitle: string,
    idPrefix: string,
    resolveTitle: (path: string) => string,
): DiffPatchEntry[] => {
    const normalized = normalizeLooseUnifiedPatch(patch);
    if (!normalized) {
        return [];
    }

    const direct = getRenderablePatchInfo(normalized);
    if (direct) {
        const title = direct.title ? resolveTitle(direct.title) : resolveTitle(fallbackTitle);
        return [{ id: `${idPrefix}-0`, title, patch: direct.patch, renderMode: 'diff' }];
    }

    const chunkEntries: DiffPatchEntry[] = [];
    for (const chunk of getPatchChunks(normalized)) {
        const info = getRenderablePatchInfo(chunk);
        const title = info?.title ? resolveTitle(info.title) : resolveTitle(fallbackTitle);
        if (!info) {
            if (HUNK_HEADER_PATTERN.test(chunk) || GIT_DIFF_FILE_BREAK_TEST.test(chunk) || UNIFIED_DIFF_FILE_BREAK_TEST.test(chunk)) {
                chunkEntries.push({
                    id: `${idPrefix}-${chunkEntries.length}`,
                    title,
                    patch: chunk,
                    renderMode: 'text',
                });
            }
            continue;
        }
        chunkEntries.push({
            id: `${idPrefix}-${chunkEntries.length}`,
            title,
            patch: info.patch,
            renderMode: 'diff',
        });
    }

    if (chunkEntries.length > 0) {
        return chunkEntries;
    }

    if (!APPLY_PATCH_ENVELOPE_PATTERN.test(normalized) && HUNK_HEADER_PATTERN.test(normalized)) {
        const syntheticPath = makeSyntheticPath(fallbackTitle);
        const synthetic = getRenderablePatchInfo(`--- ${syntheticPath}\n+++ ${syntheticPath}\n${normalized}`);
        if (synthetic) {
            return [{
                id: `${idPrefix}-0`,
                title: resolveTitle(fallbackTitle),
                patch: synthetic.patch,
                renderMode: 'diff',
            }];
        }
    }

    return [{
        id: `${idPrefix}-0`,
        title: resolveTitle(fallbackTitle),
        patch: normalized,
        renderMode: 'text',
    }];
};

/** Path on one patch file row. OpenCode 2 uses `file`; older rows use the other keys. */
export const patchFilePath = (file: unknown): string => {
    if (!isRecord(file)) return '';
    for (const key of ['movePath', 'relativePath', 'filePath', 'file'] as const) {
        const value = file[key];
        if (typeof value === 'string' && value.length > 0) return value;
    }
    return '';
};

const getFilePatch = (file: unknown): { patch: string; title: string } | null => {
    if (!isRecord(file)) {
        return null;
    }

    const patch = getPatchText(file.patch) ?? getPatchText(file.diff);
    if (!patch) {
        return null;
    }

    return {
        patch,
        title: patchFilePath(file),
    };
};

export const getDiffPatchEntries = (
    metadata: Record<string, unknown> | undefined,
    fallbackDiff: string | undefined,
    resolveTitle: (path: string) => string,
): DiffPatchEntry[] => {
    const files = Array.isArray(metadata?.files) ? metadata.files : [];
    const fileEntries = files.flatMap((file, index) => {
        const filePatch = getFilePatch(file);
        if (!filePatch) {
            return [];
        }
        return getPatchEntriesFromText(
            filePatch.patch,
            filePatch.title || `File ${index + 1}`,
            `file-${index}`,
            resolveTitle,
        );
    });

    if (fileEntries.length > 0) {
        return fileEntries;
    }

    const diff = typeof fallbackDiff === 'string' ? fallbackDiff : '';
    return getPatchEntriesFromText(diff, 'Diff', 'fallback', resolveTitle);
};

const normalizeComparablePath = (value: string): string =>
    value.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').replace(/^\.\//, '');

/**
 * OpenCode 2 edit input `path` is absolute. `metadata.files[].file` is the
 * workspace-relative path. Treat either form as the same file when one path
 * is a directory-bounded suffix of the other. Basename-only values do not match.
 */
export const toolFilePathsMatch = (left: string, right: string): boolean => {
    const a = normalizeComparablePath(left);
    const b = normalizeComparablePath(right);
    if (!a || !b) return false;
    if (a === b) return true;
    const longer = a.length >= b.length ? a : b;
    const shorter = a.length >= b.length ? b : a;
    if (!shorter.includes('/')) return false;
    // Absolute shorter paths already start with `/`; prefixing another slash
    // would miss macOS `/tmp` ↔ `/private/tmp`.
    const suffix = shorter.startsWith('/') ? shorter : `/${shorter}`;
    return longer.endsWith(suffix);
};

/** File row whose patch should open for a clicked edit. One-file edits still match when the input path is absolute and `file` is workspace-relative. */
export const findMetadataPatchFile = (
    files: readonly unknown[],
    preferredPath: string | undefined,
): unknown => {
    if (files.length === 0) return undefined;
    if (!preferredPath) return files[0];
    return files.find((file) => toolFilePathsMatch(patchFilePath(file), preferredPath))
        ?? (files.length === 1 ? files[0] : undefined);
};

export const getToolNavigationDiffEntries = (
    toolName: string,
    metadata: Record<string, unknown> | undefined,
    fallbackDiff: string | undefined,
    preferredPath: string,
    resolveTitle: (path: string) => string,
): DiffPatchEntry[] => {
    const entries = getDiffPatchEntries(metadata, fallbackDiff, resolveTitle);
    if (entries.length === 0 || entries.some((entry) => entry.renderMode !== 'diff')) {
        return [];
    }

    const metadataFiles = Array.isArray(metadata?.files) ? metadata.files : [];
    if (toolName === 'apply_patch') {
        if (metadataFiles.length > 0) {
            const patchBearingFileCount = metadataFiles.reduce((count, file) => (
                getFilePatch(file) ? count + 1 : count
            ), 0);
            if (patchBearingFileCount > 0 && patchBearingFileCount !== metadataFiles.length) {
                return [];
            }
        }
        const uniquePaths = new Set(entries.map((entry) => normalizeComparablePath(entry.title)));
        if (uniquePaths.size !== entries.length) {
            return [];
        }
        return entries;
    }

    const selected = entries.find((entry) => toolFilePathsMatch(entry.title, preferredPath)) ?? entries[0];
    return selected ? [selected] : [];
};

export type LineDiffTotals = {
    added: number;
    removed: number;
};

const ZERO_DIFF_TOTALS: LineDiffTotals = Object.freeze({ added: 0, removed: 0 });
const PLUS_CHAR_CODE = 43; // '+'
const MINUS_CHAR_CODE = 45; // '-'
const LF_CHAR_CODE = 10; // '\n'

const EDIT_LINE_TOOL_NAMES = new Set<string>(['edit', 'multiedit', 'apply_patch', 'patch']);
const WRITE_LINE_TOOL_NAMES = new Set<string>(['write', 'create', 'file_write']);
const NON_SETTLED_DIFF_TOOL_STATUSES = new Set<string>([
    'pending',
    'started',
    'running',
    'streaming',
    'error',
    'failed',
    'aborted',
    'cancelled',
    'timeout',
]);

type DiffToolKind = 'edit' | 'write' | 'none' | 'unspecified';

const classifyDiffTool = (rawTool: unknown): DiffToolKind => {
    if (typeof rawTool !== 'string' || rawTool.length === 0) {
        return 'unspecified';
    }
    if (EDIT_LINE_TOOL_NAMES.has(rawTool)) return 'edit';
    if (WRITE_LINE_TOOL_NAMES.has(rawTool)) return 'write';

    // Fast path: plain lowercase ASCII tool names (read, grep, bash, mcp_*, etc.)
    // skip normalization regexes and allocations completely.
    let needsNormalize = false;
    for (let index = 0; index < rawTool.length; index += 1) {
        const code = rawTool.charCodeAt(index);
        if ((code >= 65 && code <= 90) || code === 46 || code === 58 || code <= 32) {
            needsNormalize = true;
            break;
        }
    }
    if (!needsNormalize) {
        return 'none';
    }

    const trimmed = rawTool.trim().toLowerCase();
    if (!trimmed) return 'unspecified';
    const colonIndex = trimmed.lastIndexOf(':');
    let normalized = trimmed;
    if (colonIndex > 0 && colonIndex < trimmed.length - 1) {
        let allDigits = true;
        for (let index = colonIndex + 1; index < trimmed.length; index += 1) {
            const code = trimmed.charCodeAt(index);
            if (code < 48 || code > 57) {
                allDigits = false;
                break;
            }
        }
        if (allDigits) {
            normalized = trimmed.slice(0, colonIndex);
        }
    }
    const dotIndex = normalized.lastIndexOf('.');
    if (dotIndex >= 0) {
        normalized = normalized.slice(dotIndex + 1);
    }
    if (EDIT_LINE_TOOL_NAMES.has(normalized)) return 'edit';
    if (WRITE_LINE_TOOL_NAMES.has(normalized)) return 'write';
    return 'none';
};

const isExcludedDiffToolStatus = (rawStatus: unknown): boolean => {
    if (rawStatus === undefined || rawStatus === '' || rawStatus === 'completed') {
        return false;
    }
    if (typeof rawStatus !== 'string') {
        return false;
    }
    if (NON_SETTLED_DIFF_TOOL_STATUSES.has(rawStatus)) {
        return true;
    }
    const normalized = rawStatus.trim().toLowerCase();
    return normalized !== '' && normalized !== 'completed' && NON_SETTLED_DIFF_TOOL_STATUSES.has(normalized);
};

const parseDiffCount = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.max(0, Math.trunc(value));
    }
    if (typeof value === 'string') {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed)) {
            return Math.max(0, parsed);
        }
    }
    return null;
};

const countUnifiedDiffLines = (diffText: string): LineDiffTotals => {
    const len = diffText.length;
    let added = 0;
    let removed = 0;
    let lineStart = 0;

    while (lineStart < len) {
        const ch = diffText.charCodeAt(lineStart);
        if (ch === PLUS_CHAR_CODE) {
            if (
                lineStart + 2 >= len
                || diffText.charCodeAt(lineStart + 1) !== PLUS_CHAR_CODE
                || diffText.charCodeAt(lineStart + 2) !== PLUS_CHAR_CODE
            ) {
                added += 1;
            }
        } else if (ch === MINUS_CHAR_CODE) {
            if (
                lineStart + 2 >= len
                || diffText.charCodeAt(lineStart + 1) !== MINUS_CHAR_CODE
                || diffText.charCodeAt(lineStart + 2) !== MINUS_CHAR_CODE
            ) {
                removed += 1;
            }
        }
        const nextNl = diffText.indexOf('\n', lineStart);
        if (nextNl === -1) break;
        lineStart = nextNl + 1;
    }

    return added === 0 && removed === 0 ? ZERO_DIFF_TOTALS : { added, removed };
};

export const countWriteContentLines = (input: Record<string, unknown> | undefined): number => {
    const content = input?.content;
    if (typeof content !== 'string' || content.length === 0) {
        return 0;
    }
    const end = content.charCodeAt(content.length - 1) === LF_CHAR_CODE ? content.length - 1 : content.length;
    if (end === 0) {
        return 1;
    }
    let lines = 1;
    let pos = 0;
    while ((pos = content.indexOf('\n', pos)) !== -1 && pos < end) {
        lines += 1;
        pos += 1;
    }
    return lines;
};

type CachedLineDiffEntry = {
    tool: unknown;
    state: unknown;
    status: unknown;
    metadata: unknown;
    input: unknown;
    filediff: unknown;
    files: unknown;
    filesLen: number;
    patch: unknown;
    diff: unknown;
    content: unknown;
    result: LineDiffTotals;
};

const toolPartLineDiffCache = new WeakMap<object, CachedLineDiffEntry>();

const computeToolPartLineDiffTotals = (
    kind: DiffToolKind,
    metadata: Record<string, unknown> | undefined,
    input: Record<string, unknown> | undefined,
): LineDiffTotals => {
    const addedFromMeta = parseDiffCount(metadata?.additions);
    const removedFromMeta = parseDiffCount(metadata?.deletions);
    if (addedFromMeta !== null || removedFromMeta !== null) {
        const added = addedFromMeta ?? 0;
        const removed = removedFromMeta ?? 0;
        return added === 0 && removed === 0 ? ZERO_DIFF_TOTALS : { added, removed };
    }

    const filediff = isRecord(metadata?.filediff) ? metadata.filediff : undefined;
    if (filediff) {
        const addedFromFileDiff = parseDiffCount(filediff.additions);
        const removedFromFileDiff = parseDiffCount(filediff.deletions);
        if (addedFromFileDiff !== null || removedFromFileDiff !== null) {
            const added = addedFromFileDiff ?? 0;
            const removed = removedFromFileDiff ?? 0;
            return added === 0 && removed === 0 ? ZERO_DIFF_TOTALS : { added, removed };
        }
        if (typeof filediff.before === 'string' && typeof filediff.after === 'string' && filediff.before === filediff.after) {
            return ZERO_DIFF_TOTALS;
        }
    }

    const files = Array.isArray(metadata?.files) ? metadata.files : undefined;
    if (files && files.length > 0) {
        let fileAdded = 0;
        let fileRemoved = 0;
        let fileHasCounts = false;
        for (let index = 0; index < files.length; index += 1) {
            const file = files[index];
            if (!isRecord(file)) continue;
            const added = parseDiffCount(file.additions);
            const removed = parseDiffCount(file.deletions);
            if (added === null && removed === null) continue;
            fileHasCounts = true;
            fileAdded += added ?? 0;
            fileRemoved += removed ?? 0;
        }
        if (fileHasCounts) {
            return fileAdded === 0 && fileRemoved === 0 ? ZERO_DIFF_TOTALS : { added: fileAdded, removed: fileRemoved };
        }
    }

    const patch = getPatchText(metadata?.patch)
        ?? getPatchText(metadata?.diff)
        ?? (filediff ? (getPatchText(filediff.patch) ?? getPatchText(filediff.diff)) : undefined);
    if (patch) {
        const counts = countUnifiedDiffLines(patch);
        if (counts.added > 0 || counts.removed > 0) {
            return counts;
        }
    }

    if (files && files.length > 0) {
        let filePatchAdded = 0;
        let filePatchRemoved = 0;
        for (let index = 0; index < files.length; index += 1) {
            const file = files[index];
            if (!isRecord(file)) continue;
            const filePatch = getPatchText(file.patch) ?? getPatchText(file.diff);
            if (!filePatch) continue;
            const counts = countUnifiedDiffLines(filePatch);
            filePatchAdded += counts.added;
            filePatchRemoved += counts.removed;
        }
        if (filePatchAdded > 0 || filePatchRemoved > 0) {
            return { added: filePatchAdded, removed: filePatchRemoved };
        }
    }

    if (kind === 'write' || kind === 'unspecified') {
        const writeLines = countWriteContentLines(input);
        if (writeLines > 0) {
            return { added: writeLines, removed: 0 };
        }
    }

    return ZERO_DIFF_TOTALS;
};

/** Line totals for one tool part: metadata, filediff, per-file stats, patch body, or write content. */
export const getToolPartLineDiffTotals = (part: unknown): LineDiffTotals => {
    if (!isRecord(part)) {
        return ZERO_DIFF_TOTALS;
    }

    const rawTool = part.tool ?? part.name;
    const kind = classifyDiffTool(rawTool);
    if (kind === 'none') {
        return ZERO_DIFF_TOTALS;
    }

    const state = isRecord(part.state) ? part.state : undefined;
    const status = state?.status;
    if (isExcludedDiffToolStatus(status)) {
        return ZERO_DIFF_TOTALS;
    }

    const metadata = isRecord(state?.metadata)
        ? state.metadata
        : isRecord(part.metadata)
            ? part.metadata
            : undefined;
    const input = isRecord(state?.input) ? state.input : undefined;
    const filediff = metadata?.filediff;
    const files = metadata?.files;
    const filesLen = Array.isArray(files) ? files.length : -1;
    const patch = metadata?.patch;
    const diff = metadata?.diff;
    const content = input?.content;

    const cached = toolPartLineDiffCache.get(part);
    if (
        cached
        && cached.tool === rawTool
        && cached.state === state
        && cached.status === status
        && cached.metadata === metadata
        && cached.input === input
        && cached.filediff === filediff
        && cached.files === files
        && cached.filesLen === filesLen
        && cached.patch === patch
        && cached.diff === diff
        && cached.content === content
    ) {
        return cached.result;
    }

    const result = computeToolPartLineDiffTotals(kind, metadata, input);
    toolPartLineDiffCache.set(part, {
        tool: rawTool,
        state,
        status,
        metadata,
        input,
        filediff,
        files,
        filesLen,
        patch,
        diff,
        content,
        result,
    });
    return result;
};

export const aggregateToolPartLineDiffTotals = (parts: readonly unknown[]): LineDiffTotals => {
    let added = 0;
    let removed = 0;
    for (let index = 0; index < parts.length; index += 1) {
        const totals = getToolPartLineDiffTotals(parts[index]);
        added += totals.added;
        removed += totals.removed;
    }
    return added === 0 && removed === 0 ? ZERO_DIFF_TOTALS : { added, removed };
};
