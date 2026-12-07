
import React from 'react';
import { useEvent } from '@reactuses/core';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { PatchDiff } from '@pierre/diffs/react';
import { cn } from '@/lib/utils';
import { SimpleMarkdownRenderer } from '../../MarkdownRenderer';
import { resolveToolDisplayName } from '@/lib/toolHelpers';
import type { ToolPart as ToolPartType, ToolState as ToolStateUnion } from '@/lib/opencode/v2-types';
import { toolDisplayStyles } from '@/lib/typography';
import { WorkerHighlightedCode } from '@/components/code/WorkerHighlightedCode';
import { useOptionalThemeSystem } from '@/contexts/useThemeSystem';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSession, useSessionMessageRecords, useEnsureSessionMessages, useGlobalSessionStatus, useSessionStatus, useSessionStatusObservedAt, useSessionStatusSnapshotAt } from '@/sync/sync-context';
import { useUIStore } from '@/stores/useUIStore';
import { sessionEvents } from '@/lib/sessionEvents';
import { ScrollShadow } from '@/components/ui/ScrollShadow';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { toast } from '@/components/ui';
import { Text } from '@/components/ui/text';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import type { ContentChangeHandler } from '@/hooks/useChatAutoFollow';
import { cancelPanelReveal, playPanelReveal } from './panelReveal';
import type { ToolPopupContent } from '../types';
import { ensurePierreThemeRegistered } from '@/lib/shiki/appThemeRegistry';
import { getDefaultTheme } from '@/lib/theme/themes';
import { ensureOutsideFileGrantForDesktop } from '@/lib/outsideFileGrants';
import { getDirectoryForFilePath, isFilePathWithinDirectory, toAbsoluteFilePath } from '@/lib/path-utils';

import { TOOL_ROW_CHIP_CLASS, TOOL_ROW_INTERACTIVE_CHROME_CLASS } from './toolRowChrome';
import {
    formatEditOutput,
    detectLanguageFromOutput,
    formatInputForDisplay,
    renderTodoOutput,
    tryParseJsonOutput,
    coerceToText,
} from '../toolRenderers';
import { ToolJsonOutput } from './ToolJsonOutput';
import { ShellExitBadge, ShellOutputInspector } from './ShellOutputInspector';
import {
    formatShellCommandFirstLinePreview,
    isMultiLineOrLongCommand,
    parseShellOutput,
    readMetadataExitCode,
    type ParsedShellOutput,
} from './shellOutputModel';
import { copyTextToClipboard } from '@/lib/clipboard';
import { Icon } from "@/components/icon/Icon";
import { AgentAvatar } from '@/components/chat/AgentAvatar';
import { type DiffViewMode } from '../DiffViewToggle';
import { getToolIcon } from './toolPresentation';
import { TodoCount, TodoProgressMark } from '@/components/chat/todo/TodoList';
import { useDurationTickerNow } from './useDurationTicker';
import {
    buildTaskSummaryEntriesFromSession,
    isBackgroundableToolName,
    isShellToolName,
    isTaskToolName,
    normalizeTaskSummaryEntries,
    parseTaskMetadataBlock,
    readTaskRunningFromOutput,
    readTaskSessionIdFromOutput,
    readTaskSessionIdFromRecord,
    readTaskStatusFromRecord,
    resolveTaskRowChrome,
    resolveTaskAgentName,
    prepareTaskOutputForDisplay,
    type TaskToolSummaryEntry,
} from './taskToolModel';
import {
    collectBackgroundCompletions,
    hasSettledBackgroundRunningHint,
    isBlockingForegroundToolPart,
    moveSessionBlockingWorkToBackground,
    readShellBackgroundIdentity,
    resolveBackgroundToolActivity,
} from './sessionBackgroundModel';
import { shouldSuppressTaskLoading } from './shouldSuppressTaskLoading';
import { opencodeClient } from '@/lib/opencode/client';
import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import { areRenderRelevantPartsEqual } from '../renderCompare';
import { useI18n } from '@/lib/i18n';
import { findMetadataPatchFile, getDiffPatchEntries, getPatchText, getToolNavigationDiffEntries, getToolPartLineDiffTotals, patchFilePath } from './toolDiffUtils';
import { useDeferredToolHydration } from './deferredToolHydrationContext';
import { scheduleAfterPaintTask } from '@/lib/afterPaintTaskQueue';
import { DualLimitLru } from '@/lib/dualLimitLru';
import { isEmbeddedSessionChat } from '@/components/layout/contextPanelEmbeddedChat';
import { useMobileAppActions } from '@/apps/mobileAppContext';
import { todoToolListClassName, todoToolScrollOptions } from '@/components/chat/statusBarPopover';
import {
    getToolExpandedContentClassName,
    getToolScrollableSectionPaddingClassName,
    MOBILE_SHELL_CODE_LINE_HEIGHT,
    TOOL_EXPANDED_TIMELINE_CLASS_NAME,
} from './toolExpandedLayout';
import { navigateNestedSession, useSessionSurface } from '../../SessionSurfaceContext';
import { pushPhoneNestedSession } from '@/mobile/useMobileNavigationStore';
import { LatticeOrb } from './LatticeOrb';
import { isToolPartSettled } from './toolRenderUtils';
import {
    diagnosticsSessionStatusType,
    taskRowDiagnosticsSignature,
    type TaskClickSource,
    type TaskDiagnosticsFacts,
} from '@/sync/transcript-diagnostics';
import {
    recordTaskClickDiagnostics,
    recordTaskRowDiagnostics,
} from '@/sync/transcript-diagnostics-runtime';

const TOOL_ROW_TEXT_CLASS = '!text-[length:var(--text-meta)] !leading-5 sm:!leading-6 tracking-normal';
const TOOL_ROW_TITLE_CLASS = cn('typography-meta font-medium', TOOL_ROW_TEXT_CLASS);
const TOOL_ROW_DESCRIPTION_CLASS = cn('typography-meta', TOOL_ROW_TEXT_CLASS);
/** Agent Task 内部摘要行：比工具标题小一号，行高与行距保持匀称 */
const TASK_SUMMARY_TEXT_CLASS = 'typography-micro !text-[length:calc(var(--text-meta)-0.0625rem)] !leading-5 tracking-normal';
const TASK_SUMMARY_LIST_CLASS = 'flex w-full min-w-0 flex-col gap-1';

/** 与 MessageHeader / Agent 选择器一致的昵称首字母大写 */
const formatAgentDisplayName = (name: string): string =>
    name.length > 0 ? name.charAt(0).toUpperCase() + name.slice(1) : name;
const hydratedHistoricalToolIds = new DualLimitLru<string, true>({
    maxEntries: 2000,
    maxBytes: 256 * 1024,
});

type ToolStateWithMetadata = ToolStateUnion & { metadata?: Record<string, unknown>; input?: Record<string, unknown>; output?: string; error?: string; time?: { start: number; end?: number } };

interface ToolPartProps {
    part: ToolPartType;
    messageId?: string;
    isExpanded: boolean;
    onToggle: (toolId: string) => void;
    isMobile: boolean;
    alwaysShowActions?: boolean;
    onContentChange?: ContentChangeHandler;
    onShowPopup?: (content: ToolPopupContent) => void;
    animateTailText?: boolean;
}

const getMultiFileDescription = (
    metadata: Record<string, unknown> | undefined,
    animate = true,
    showFileIcons = true,
): React.ReactNode => {
    const files = Array.isArray(metadata?.files) ? metadata?.files : [];
    if (files.length <= 1) return null;

    const parseCount = (value: unknown): number | null => {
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

    const combineCounts = (base: number | null, incoming: number | null): number | null => {
        if (base === null) return incoming;
        if (incoming === null) return base;
        return base + incoming;
    };

    const entriesByPath = new Map<string, { path: string; name: string; added: number | null; removed: number | null }>();

    for (const file of files) {
        const fileObj = file as { additions?: unknown; deletions?: unknown };
        const filePath = patchFilePath(file);
        if (!filePath) continue;
        const fileName = filePath.split('/').pop() || filePath;
        const added = parseCount(fileObj.additions);
        const removed = parseCount(fileObj.deletions);

        const existing = entriesByPath.get(filePath);
        if (existing) {
            existing.added = combineCounts(existing.added, added);
            existing.removed = combineCounts(existing.removed, removed);
            continue;
        }

        entriesByPath.set(filePath, { path: filePath, name: fileName, added, removed });
    }

    const entries = Array.from(entriesByPath.values());

    return (
        <>
            {entries.map((entry) => {
                const hasPerFileDiff = entry.added !== null || entry.removed !== null;
                return (
                    <span key={entry.path} className={cn('inline-flex min-w-0 max-w-full items-center gap-1', TOOL_ROW_DESCRIPTION_CLASS)} style={{ color: 'var(--tools-description)' }}>
                        {showFileIcons ? <FileTypeIcon filePath={entry.path} className="h-3.5 w-3.5" /> : null}
                        <Text
                            variant={animate ? 'generate-effect' : 'static'}
                            className={cn('min-w-0 max-w-full truncate', TOOL_ROW_DESCRIPTION_CLASS)}
                            style={{ color: 'var(--tools-description)' }}
                            title={entry.path}
                        >
                            {entry.name}
                        </Text>
                        {hasPerFileDiff ? (
                            <span className="flex-shrink-0 inline-flex items-center gap-0 typography-meta">
                                <span style={{ color: 'var(--status-success)' }}>+{entry.added ?? 0}</span>
                                <span style={{ color: 'var(--tools-description)' }}>/</span>
                                <span style={{ color: 'var(--status-error)' }}>-{entry.removed ?? 0}</span>
                            </span>
                        ) : null}
                    </span>
                );
            })}
        </>
    );
};

const normalizeToolName = (toolName: string | undefined | null): string => {
    if (typeof toolName !== 'string') {
        return '';
    }

    const trimmed = toolName.trim().toLowerCase();
    if (!trimmed) {
        return '';
    }

    const last = trimmed.includes('.')
        ? (trimmed.split('.').filter(Boolean).pop() ?? trimmed)
        : trimmed;
    // OpenCode 2 names the shell tool `shell`. Display and command rendering key on `bash`.
    if (last === 'shell' || last === 'cmd' || last === 'terminal') return 'bash';
    // OpenCode 2 names the multi-file patch tool `patch`. Diff rendering keys on `apply_patch`.
    if (last === 'patch') return 'apply_patch';
    return last;
};

const GIT_REFRESH_MUTATING_TOOLS = new Set([
    'bash',
    'edit',
    'multiedit',
    'write',
    'create',
    'file_write',
    'apply_patch',
    'patch',
    'task',
]);
/** Edit/write 类：不展开，点击在右侧打开改动行（与 Read 同属导航工具） */
const FILE_NAV_TOOL_NAMES = new Set([
    'edit',
    'multiedit',
    'apply_patch',
    'write',
    'create',
    'file_write',
]);

const isFileNavToolName = (toolName: string): boolean => FILE_NAV_TOOL_NAMES.has(toolName);

const isWriteLikeNavTool = (toolName: string): boolean => (
    toolName === 'write' || toolName === 'create' || toolName === 'file_write'
);

const formatDuration = (start: number, end?: number, now: number = Date.now()) => {
    const duration = Math.max(0, (end ?? now) - start);
    const seconds = duration / 1000;

    if (seconds >= 60) {
        return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
    }

    const displaySeconds = seconds < 0.05 && end !== undefined ? 0.1 : seconds;
    return `${displaySeconds.toFixed(1)}s`;
};

const LiveDuration: React.FC<{ start: number; end?: number; active: boolean }> = ({ start, end, active }) => {
    const now = useDurationTickerNow(active, 250);

    return <>{formatDuration(start, end, now)}</>;
};

const parseDiffStats = (metadata?: Record<string, unknown>): { added: number; removed: number } | null => {
    const totals = getToolPartLineDiffTotals({ state: { metadata } });
    if (totals.added === 0 && totals.removed === 0) return null;
    return totals;
};

const parseWriteLineCount = (input?: Record<string, unknown>): number | null => {
    if (!input?.content || typeof input.content !== 'string') return null;
    let lines = 1;
    for (let index = 0; index < input.content.length; index += 1) {
        if (input.content.charCodeAt(index) === 10) {
            lines += 1;
        }
    }
    return lines;
};

const extractFirstChangedLineFromDiff = (diffText: string): number | undefined => {
    if (!diffText || typeof diffText !== 'string') {
        return undefined;
    }

    const lines = diffText.split('\n');
    let currentNewLine: number | undefined;
    let firstHunkStart: number | undefined;

    for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '');
        const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
        if (hunkMatch) {
            const parsed = Number.parseInt(hunkMatch[1] ?? '', 10);
            if (Number.isFinite(parsed)) {
                currentNewLine = Math.max(1, parsed);
                if (!Number.isFinite(firstHunkStart)) {
                    firstHunkStart = currentNewLine;
                }
            }
            continue;
        }

        if (currentNewLine === undefined || !Number.isFinite(currentNewLine)) {
            continue;
        }

        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) {
            continue;
        }

        if (line.startsWith('+')) {
            return currentNewLine;
        }

        if (line.startsWith(' ')) {
            currentNewLine += 1;
            continue;
        }

        if (line.startsWith('-') || line.startsWith('\\')) {
            continue;
        }
    }

    return firstHunkStart;
};

const buildWritePreviewPatch = (filePath: string | undefined, content: string): string | undefined => {
    const normalizedContent = content.replace(/\r\n/g, '\n');
    if (!normalizedContent.trim()) {
        return undefined;
    }

    const normalizedPath = (() => {
        const candidate = (filePath ?? '').trim();
        if (!candidate) {
            return 'new-file';
        }
        return candidate.startsWith('/') ? candidate.slice(1) : candidate;
    })();

    const lines = normalizedContent.split('\n');
    const hunkSize = lines.length;
    const body = lines.map((line) => `+${line}`).join('\n');

    return [
        '--- /dev/null',
        `+++ b/${normalizedPath}`,
        `@@ -0,0 +1,${hunkSize} @@`,
        body,
    ].join('\n');
};

const getFirstChangedLineFromMetadata = (
    tool: string,
    metadata?: Record<string, unknown>,
    preferredPath?: string,
): number | undefined => {
    if (!metadata || (tool !== 'edit' && tool !== 'multiedit' && tool !== 'apply_patch')) {
        return undefined;
    }

    const primaryDiff = getPrimaryDiffFromMetadata(tool, metadata, preferredPath);
    if (primaryDiff) {
        const line = extractFirstChangedLineFromDiff(primaryDiff);
        if (Number.isFinite(line)) {
            return line;
        }
    }

    return undefined;
};

const getPrimaryDiffFromMetadata = (
    tool: string,
    metadata?: Record<string, unknown>,
    preferredPath?: string,
): string | undefined => {
    if (!metadata || (tool !== 'edit' && tool !== 'multiedit' && tool !== 'apply_patch')) {
        return undefined;
    }

    const files = Array.isArray(metadata.files) ? metadata.files : [];
    if (files.length > 0) {
        const preferred = typeof preferredPath === 'string' && preferredPath.length > 0
            ? preferredPath
            : undefined;
        const matched = findMetadataPatchFile(files, preferred);

        if (matched && typeof matched === 'object') {
            const patch = getPatchText((matched as { patch?: unknown; diff?: unknown }).patch)
                ?? getPatchText((matched as { patch?: unknown; diff?: unknown }).diff);
            if (patch) {
                return patch;
            }
        }
    }

    const fileDiff = metadata.filediff;
    if (fileDiff && typeof fileDiff === 'object') {
        const patch = getPatchText((fileDiff as { patch?: unknown }).patch)
            ?? getPatchText((fileDiff as { diff?: unknown }).diff);
        if (patch) {
            return patch;
        }
    }

    const topLevelPatch = getPatchText((metadata as { patch?: unknown }).patch) ?? getPatchText(metadata.diff);
    if (topLevelPatch) {
        return topLevelPatch;
    }

    return undefined;
};

const normalizeDisplayPath = (value: string): string => {
    const trimmed = value.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    if (!trimmed || trimmed === '/') {
        return trimmed;
    }
    return trimmed.replace(/\/+$/, '');
};

const getRelativePath = (absolutePath: string, currentDirectory: string): string => {
    const normalizedAbsolutePath = normalizeDisplayPath(absolutePath);
    const normalizedCurrentDirectory = normalizeDisplayPath(currentDirectory);

    if (!normalizedAbsolutePath) {
        return '';
    }

    if (!normalizedCurrentDirectory) {
        return normalizedAbsolutePath;
    }

    if (normalizedAbsolutePath === normalizedCurrentDirectory) {
        return '.';
    }

    const prefix = `${normalizedCurrentDirectory}/`;
    if (normalizedAbsolutePath.startsWith(prefix)) {
        return normalizedAbsolutePath.slice(prefix.length);
    }

    return normalizedAbsolutePath;
};

type ToolDiagnostic = {
    message: string;
    line: number;
    character: number;
};

type ToolDiagnosticSection = {
    displayPath: string;
    diagnostics: ToolDiagnostic[];
    remaining: number;
};

const TOOL_DIAGNOSTICS_MAX_PER_FILE = 5;

const isRecord = (value: unknown): value is Record<string, unknown> => {
    return typeof value === 'object' && value !== null;
};

const normalizeToolDiagnostic = (value: unknown): ToolDiagnostic | null => {
    if (!isRecord(value)) {
        return null;
    }

    const message = typeof value.message === 'string' ? value.message.trim() : '';
    if (!message) {
        return null;
    }

    const severity = typeof value.severity === 'number' && Number.isFinite(value.severity) ? Math.trunc(value.severity) : undefined;
    if (severity !== undefined && severity !== 1) {
        return null;
    }

    const range = isRecord(value.range) ? value.range : undefined;
    const start = range && isRecord(range.start) ? range.start : undefined;
    const rawLine = typeof start?.line === 'number' && Number.isFinite(start.line) ? Math.max(0, Math.trunc(start.line)) : 0;
    const rawCharacter = typeof start?.character === 'number' && Number.isFinite(start.character)
        ? Math.max(0, Math.trunc(start.character))
        : 0;

    return {
        message,
        line: rawLine + 1,
        character: rawCharacter + 1,
    };
};

const getPrimaryToolPath = (
    toolName: string,
    input: Record<string, unknown> | undefined,
    metadata: Record<string, unknown> | undefined,
): string | null => {
    const fileDiff = isRecord(metadata?.filediff) ? metadata.filediff : undefined;
    const fileDiffPath = isRecord(fileDiff) && typeof fileDiff.file === 'string' ? fileDiff.file : null;

    if (toolName === 'apply_patch') {
        const files = Array.isArray(metadata?.files) ? metadata.files : [];
        const first = files.find((entry) => patchFilePath(entry).length > 0);
        const firstPath = patchFilePath(first);
        if (firstPath) return firstPath;
        const fallbackDiff = getPatchText(metadata?.patch) ?? getPatchText(metadata?.diff);
        const firstPatchEntry = fallbackDiff
            ? getDiffPatchEntries(undefined, fallbackDiff, (path) => path)
                .find((entry) => entry.renderMode === 'diff')
            : undefined;
        if (firstPatchEntry?.title) {
            return firstPatchEntry.title;
        }
        return fileDiffPath;
    }

    if (toolName === 'edit' || toolName === 'multiedit') {
        if (fileDiffPath) {
            return fileDiffPath;
        }
        return typeof input?.filePath === 'string'
            ? input.filePath
            : typeof input?.file_path === 'string'
                ? input.file_path
                : typeof input?.path === 'string'
                    ? input.path
                    : null;
    }

    if (toolName === 'write') {
        return typeof input?.filePath === 'string'
            ? input.filePath
            : typeof input?.file_path === 'string'
                ? input.file_path
                : typeof input?.path === 'string'
                    ? input.path
                    : null;
    }

    return null;
};

const getToolDiagnosticSection = (
    toolName: string,
    input: Record<string, unknown> | undefined,
    metadata: Record<string, unknown> | undefined,
    currentDirectory: string,
): ToolDiagnosticSection | null => {
    if (!['edit', 'multiedit', 'write', 'apply_patch'].includes(toolName)) {
        return null;
    }

    const primaryPath = getPrimaryToolPath(toolName, input, metadata);
    if (!primaryPath || !metadata || !isRecord(metadata.diagnostics)) {
        return null;
    }

    const normalizedPath = normalizeDisplayPath(primaryPath);
    const absolutePath = normalizedPath.startsWith('/')
        ? normalizedPath
        : `${normalizeDisplayPath(currentDirectory)}/${normalizedPath}`.replace(/\/+/g, '/');

    const rawDiagnostics = (metadata.diagnostics as Record<string, unknown>)[normalizedPath]
        ?? (metadata.diagnostics as Record<string, unknown>)[absolutePath];
    if (!Array.isArray(rawDiagnostics)) {
        return null;
    }

    const diagnostics = rawDiagnostics
        .map((entry) => normalizeToolDiagnostic(entry))
        .filter((entry): entry is ToolDiagnostic => !!entry);
    if (diagnostics.length === 0) {
        return null;
    }

    const visible = diagnostics.slice(0, TOOL_DIAGNOSTICS_MAX_PER_FILE);
    return {
        displayPath: normalizedPath.startsWith('/') ? getRelativePath(normalizedPath, currentDirectory) : normalizedPath,
        diagnostics: visible,
        remaining: Math.max(0, diagnostics.length - visible.length),
    };
};

const usePierreThemeConfig = () => {
    const themeSystem = useOptionalThemeSystem();
    const fallbackLightTheme = React.useMemo(() => getDefaultTheme(false), []);
    const fallbackDarkTheme = React.useMemo(() => getDefaultTheme(true), []);

    const availableThemes = React.useMemo(
        () => themeSystem?.availableThemes ?? [fallbackLightTheme, fallbackDarkTheme],
        [fallbackDarkTheme, fallbackLightTheme, themeSystem?.availableThemes],
    );
    const lightThemeId = themeSystem?.lightThemeId ?? fallbackLightTheme.metadata.id;
    const darkThemeId = themeSystem?.darkThemeId ?? fallbackDarkTheme.metadata.id;

    const lightTheme = React.useMemo(
        () => availableThemes.find((theme) => theme.metadata.id === lightThemeId) ?? fallbackLightTheme,
        [availableThemes, fallbackLightTheme, lightThemeId],
    );
    const darkTheme = React.useMemo(
        () => availableThemes.find((theme) => theme.metadata.id === darkThemeId) ?? fallbackDarkTheme,
        [availableThemes, darkThemeId, fallbackDarkTheme],
    );

    React.useEffect(() => {
        ensurePierreThemeRegistered(lightTheme);
        ensurePierreThemeRegistered(darkTheme);
    }, [darkTheme, lightTheme]);

    const currentVariant = themeSystem?.currentTheme.metadata.variant ?? 'light';

    return {
        pierreTheme: { light: lightTheme.metadata.id, dark: darkTheme.metadata.id },
        pierreThemeType: currentVariant === 'dark' ? ('dark' as const) : ('light' as const),
    };
};

// Parse question tool output: "User has answered your questions: "Q1"="A1", "Q2"="A2". You can now..."
const parseQuestionOutput = (output: string): Array<{ question: string; answer: string }> | null => {
    const match = output.match(/^User has answered your questions:\s*(.+?)\.\s*You can now/s);
    if (!match) return null;

    const pairs: Array<{ question: string; answer: string }> = [];
    const content = match[1];

    // Match "question"="answer" pairs, handling multiline answers
    const pairRegex = /"([^"]+)"="([^"]*(?:[^"\\]|\\.)*)"/g;
    let pairMatch;
    while ((pairMatch = pairRegex.exec(content)) !== null) {
        pairs.push({
            question: pairMatch[1],
            answer: pairMatch[2],
        });
    }

    return pairs.length > 0 ? pairs : null;
};

const getToolDescriptionPath = (part: ToolPartType, state: ToolStateUnion, currentDirectory: string): string | null => {
    const stateWithData = state as ToolStateWithMetadata;
    const metadata = stateWithData.metadata;
    const input = stateWithData.input;

    if (part.tool === 'apply_patch') {
        const files = Array.isArray(metadata?.files) ? metadata?.files : [];
        const filePath = patchFilePath(files[0]);
        if (files.length > 1) return null;
        if (filePath) {
            return getRelativePath(filePath, currentDirectory);
        }
        return null;
    }

    if ((part.tool === 'edit' || part.tool === 'multiedit') && input) {
        const filePath = input?.filePath || input?.file_path || input?.path || metadata?.filePath || metadata?.file_path || metadata?.path;
        if (typeof filePath === 'string') {
            return getRelativePath(filePath, currentDirectory);
        }
    }

    if (part.tool === 'read' && input) {
        const filePath = input?.filePath || input?.file_path || input?.path || metadata?.filePath || metadata?.file_path || metadata?.path;
        if (typeof filePath === 'string') {
            return getRelativePath(filePath, currentDirectory);
        }
    }

    if (['write', 'create', 'file_write'].includes(part.tool) && input) {
        const filePath = input?.filePath || input?.file_path || input?.path;
        if (typeof filePath === 'string') {
            return getRelativePath(filePath, currentDirectory);
        }
    }

    if (part.tool === 'lsp' && input) {
        const filePath = input?.filePath || input?.file_path || input?.path;
        if (typeof filePath === 'string') {
            return getRelativePath(filePath, currentDirectory);
        }
    }

    return null;
};

const getLspToolDescription = (input: Record<string, unknown> | undefined, currentDirectory: string): string => {
    if (!input) {
        return '';
    }

    const operation = typeof input.operation === 'string' ? input.operation : 'lsp';
    if (operation === 'workspaceSymbol') {
        const query = typeof input.query === 'string' && input.query.trim().length > 0
            ? ` "${input.query.trim()}"`
            : '';
        return `${operation}${query}`;
    }

    const filePath = typeof input.filePath === 'string'
        ? input.filePath
        : typeof input.file_path === 'string'
            ? input.file_path
            : typeof input.path === 'string'
                ? input.path
                : '';
    const displayPath = filePath ? getRelativePath(filePath, currentDirectory) : '';

    if (operation === 'documentSymbol') {
        return displayPath ? `${operation} ${displayPath}` : operation;
    }

    const line = typeof input.line === 'number' && Number.isFinite(input.line) ? Math.trunc(input.line) : undefined;
    const character = typeof input.character === 'number' && Number.isFinite(input.character) ? Math.trunc(input.character) : undefined;
    const position = line !== undefined && character !== undefined ? `:${line}:${character}` : '';

    return displayPath ? `${operation} ${displayPath}${position}` : operation;
};

const getToolDescription = (part: ToolPartType, state: ToolStateUnion, currentDirectory: string): string => {
    const stateWithData = state as ToolStateWithMetadata;
    const metadata = stateWithData.metadata;
    const input = stateWithData.input;

    const filePathLabel = getToolDescriptionPath(part, state, currentDirectory);
    if (filePathLabel) {
        return filePathLabel;
    }

    if (part.tool === 'apply_patch') {
        const files = Array.isArray(metadata?.files) ? metadata?.files : [];
        if (files.length > 1) {
            return `${files.length} files`;
        }
        return '';
    }

    // Question tool: show "Asked N question(s)"
    if (part.tool === 'question' && input?.questions && Array.isArray(input.questions)) {
        const count = input.questions.length;
        return `Asked ${count} question${count !== 1 ? 's' : ''}`;
    }

    if (part.tool === 'bash' && input?.command && typeof input.command === 'string') {
        return formatShellCommandFirstLinePreview(input.command, 100);
    }

    if (
        (part.tool === 'task' || part.tool === 'subagent')
        && input?.description
        && typeof input.description === 'string'
    ) {
        return input.description.substring(0, 80);
    }

    if (part.tool === 'lsp') {
        return getLspToolDescription(input, currentDirectory);
    }

    const desc = input?.description || metadata?.description || ('title' in state && state.title) || '';
    return typeof desc === 'string' ? desc : '';
};

interface ToolScrollableSectionProps {
    children: React.ReactNode;
    isMobile?: boolean;
    maxHeightClass?: string;
    className?: string;
    outerClassName?: string;
    disableHorizontal?: boolean;
}

const ToolScrollableSection: React.FC<ToolScrollableSectionProps> = ({
    children,
    isMobile = false,
    maxHeightClass = 'max-h-[60vh]',
    className,
    outerClassName,
    disableHorizontal = false,
}) => (
    <div className={cn('w-full min-w-0 flex-none overflow-hidden', outerClassName)}>
        <ScrollShadow
            className={cn(
                'tool-output-surface rounded-xl w-full min-w-0',
                getToolScrollableSectionPaddingClassName(isMobile),
                maxHeightClass,
                disableHorizontal ? 'overflow-y-auto overflow-x-hidden' : 'overflow-auto',
                className,
                isMobile && getToolScrollableSectionPaddingClassName(true),
            )}
        >
            <div className="w-full min-w-0">
                {children}
            </div>
        </ScrollShadow>
    </div>
);

const getToolOutputLanguage = (
    output: string,
    part: ToolPartType,
    metadata: Record<string, unknown> | undefined,
    input: Record<string, unknown> | undefined,
): string => {
    if (part.tool === 'bash') {
        return 'bash';
    }

    return detectLanguageFromOutput(formatEditOutput(output, part.tool, metadata), part.tool, input);
};

const getToolOutputText = (
    output: string,
    part: ToolPartType,
    metadata: Record<string, unknown> | undefined,
): string => {
    if (part.tool === 'bash') {
        return output;
    }

    return formatEditOutput(output, part.tool, metadata);
};

const ToolScrollableTextOutput: React.FC<{
    output: string;
    part: ToolPartType;
    metadata: Record<string, unknown> | undefined;
    input: Record<string, unknown> | undefined;
    isMobile?: boolean;
}> = ({ output, part, metadata, input, isMobile = false }) => {
    const renderedOutput = getToolOutputText(output, part, metadata);
    const displayOutput = React.useMemo(
        () => part.tool === 'bash' ? renderedOutput.replace(/[\r\n]+$/, '') : renderedOutput,
        [part.tool, renderedOutput],
    );
    const outputLanguage = getToolOutputLanguage(output, part, metadata, input);
    const jsonResult = React.useMemo(() => tryParseJsonOutput(renderedOutput), [renderedOutput]);

    if (jsonResult.isJson) {
        return (
            <ToolJsonOutput output={renderedOutput} isMobile={isMobile} />
        );
    }

    return (
        <div className={part.tool === 'bash' ? 'typography-code text-muted-foreground/90' : undefined}>
            <WorkerHighlightedCode
                language={outputLanguage}
                code={displayOutput}
                style={{
                    ...TOOL_COLLAPSED_CUSTOM_STYLE,
                    ...(isMobile && part.tool === 'bash' ? { lineHeight: MOBILE_SHELL_CODE_LINE_HEIGHT } : {}),
                }}
                codeStyle={CODE_TAG_PROPS.style}
                wrap
            />
        </div>
    );
};

ToolScrollableTextOutput.displayName = 'ToolScrollableTextOutput';


const getTaskSummaryLabel = (entry: TaskToolSummaryEntry): string => {
    const title = entry.state?.title;
    if (typeof title === 'string' && title.trim().length > 0) {
        return title;
    }

    const input = entry.state?.input;
    if (input && typeof input === 'object') {
        const pathCandidate = input.filePath ?? input.file_path ?? input.path;
        if (typeof pathCandidate === 'string' && pathCandidate.trim().length > 0) {
            return pathCandidate.trim();
        }

        const urlCandidate = input.url;
        if (typeof urlCandidate === 'string' && urlCandidate.trim().length > 0) {
            return urlCandidate.trim();
        }
    }

    return '';
};

const FILE_PATH_LABEL_TOOLS = new Set([
    'read',
    'view',
    'file_read',
    'cat',
    'write',
    'create',
    'file_write',
    'edit',
    'multiedit',
    'apply_patch',
]);

const shouldRenderGitPathLabel = (toolName: string, label: string): boolean => {
    if (!FILE_PATH_LABEL_TOOLS.has(toolName.toLowerCase())) {
        return false;
    }

    const trimmed = label.trim();
    if (!trimmed || trimmed === 'Patch' || /^\d+\s+files$/.test(trimmed)) {
        return false;
    }

    if (trimmed.includes('/') || trimmed.includes('\\')) {
        return true;
    }

    const baseName = trimmed.split(/[\\/]/).pop() || trimmed;
    if (baseName.startsWith('.') || baseName.includes('.')) {
        return true;
    }

    return /^[A-Za-z0-9_-]+$/.test(baseName);
};

const getTaskSummaryEntryRenderSignature = (entry: TaskToolSummaryEntry): string => {
    const toolName = normalizeToolName(entry.tool);
    const status = entry.state?.status ?? '';
    const label = getTaskSummaryLabel(entry);
    return `${entry.id ?? ''}\u0001${toolName}\u0001${status}\u0001${label}`;
};

const areTaskSummaryEntriesRenderEqual = (
    prevEntries: TaskToolSummaryEntry[],
    nextEntries: TaskToolSummaryEntry[],
): boolean => {
    if (prevEntries === nextEntries) return true;
    if (prevEntries.length !== nextEntries.length) return false;
    for (let index = 0; index < prevEntries.length; index += 1) {
        if (getTaskSummaryEntryRenderSignature(prevEntries[index]) !== getTaskSummaryEntryRenderSignature(nextEntries[index])) {
            return false;
        }
    }
    return true;
};

const TaskSummaryEntryRow = React.memo(({
    entry,
    isMobile,
    animateTailText,
    showToolFileIcons,
}: {
    entry: TaskToolSummaryEntry;
    isMobile: boolean;
    animateTailText: boolean;
    showToolFileIcons: boolean;
}) => {
    const { t } = useI18n();
    const normalizedToolName = normalizeToolName(entry.tool);
    const toolName = normalizedToolName.length > 0 ? normalizedToolName : 'tool';
    const label = getTaskSummaryLabel(entry);
    const hasLabel = label.trim().length > 0;
    const status = entry.state?.status;
    const displayName = resolveToolDisplayName(toolName, t);

    return (
        <div className={cn('flex gap-1.5 min-w-0 w-full py-px', isMobile ? 'items-start' : 'items-center')}>
                <span className="flex-shrink-0 scale-90 text-foreground/80">{getToolIcon(toolName)}</span>
                <span
                    className={cn(TASK_SUMMARY_TEXT_CLASS, 'text-foreground/80 flex-shrink-0')}
                    style={{ color: 'var(--tools-title)' }}
                    title={displayName}
                >
                    {displayName}
                </span>
                {hasLabel ? (
                    status !== 'error' && shouldRenderGitPathLabel(toolName, label) ? (
                        renderAnimatedPathWithIcon(label, animateTailText, true, showToolFileIcons, TASK_SUMMARY_TEXT_CLASS)
                    ) : (
                        status === 'error' ? (
                            <span className={cn(
                                TASK_SUMMARY_TEXT_CLASS,
                                'flex-1 min-w-0 text-[var(--status-error)]',
                                isMobile ? 'whitespace-normal break-words' : 'truncate',
                            )}>
                                {label}
                            </span>
                        ) : (
                            <Text
                                variant={animateTailText ? 'generate-effect' : 'static'}
                                className={cn(
                                    TASK_SUMMARY_TEXT_CLASS,
                                    'flex-1 min-w-0 text-muted-foreground/70',
                                    isMobile ? 'whitespace-normal break-words' : 'truncate',
                                )}
                                style={{ color: 'var(--tools-description)' }}
                                title={label}
                            >
                                {label}
                            </Text>
                        )
                    )
                ) : null}
        </div>
    );
}, (prev, next) => {
    return prev.isMobile === next.isMobile
        && prev.animateTailText === next.animateTailText
        && prev.showToolFileIcons === next.showToolFileIcons
        && getTaskSummaryEntryRenderSignature(prev.entry) === getTaskSummaryEntryRenderSignature(next.entry);
});

TaskSummaryEntryRow.displayName = 'TaskSummaryEntryRow';

const TaskSummaryEntriesList = React.memo(({
    entries,
    isExpanded,
    isMobile,
    animateTailText,
    showToolFileIcons,
}: {
    entries: TaskToolSummaryEntry[];
    isExpanded: boolean;
    isMobile: boolean;
    animateTailText: boolean;
    showToolFileIcons: boolean;
}) => {
    const visibleEntries = isExpanded ? entries : entries.slice(-6);
    const hiddenCount = Math.max(0, entries.length - visibleEntries.length);
    const visibleStartIndex = entries.length - visibleEntries.length;

    return (
        <ToolScrollableSection maxHeightClass={isExpanded ? 'max-h-[40vh]' : 'max-h-56'} disableHorizontal>
            <div className={TASK_SUMMARY_LIST_CLASS}>
                {hiddenCount > 0 ? (
                    <div className={cn(TASK_SUMMARY_TEXT_CLASS, 'text-muted-foreground/70')}>+{hiddenCount} more…</div>
                ) : null}

                {visibleEntries.map((entry, idx) => {
                    const absoluteIndex = isExpanded ? idx : visibleStartIndex + idx;
                    const rowKey = entry.id ?? `${getTaskSummaryEntryRenderSignature(entry)}:${absoluteIndex}`;
                    return (
                        <TaskSummaryEntryRow
                            key={rowKey}
                            entry={entry}
                            isMobile={isMobile}
                            animateTailText={animateTailText}
                            showToolFileIcons={showToolFileIcons}
                        />
                    );
                })}
            </div>
        </ToolScrollableSection>
    );
}, (prev, next) => {
    return prev.isExpanded === next.isExpanded
        && prev.isMobile === next.isMobile
        && prev.animateTailText === next.animateTailText
        && prev.showToolFileIcons === next.showToolFileIcons
        && areTaskSummaryEntriesRenderEqual(prev.entries, next.entries);
});

TaskSummaryEntriesList.displayName = 'TaskSummaryEntriesList';

const TaskToolSummary: React.FC<{
    entries: TaskToolSummaryEntry[];
    isExpanded: boolean;
    isMobile: boolean;
    output?: string;
    sessionId?: string;
    onShowPopup?: (content: ToolPopupContent) => void;
    input?: Record<string, unknown>;
    animateTailText?: boolean;
    isActive?: boolean;
}> = ({ entries, isExpanded, isMobile, output, sessionId, onShowPopup, input, animateTailText = true, isActive = false }) => {
    const { t } = useI18n();
    const effectiveDirectory = useEffectiveDirectory();
    const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);
    const openContextPanelTab = useUIStore((state) => state.openContextPanelTab);
    const showToolFileIcons = useUIStore((state) => state.showToolFileIcons);
    const runtime = React.useContext(RuntimeAPIContext);
    const sessionSurface = useSessionSurface();
    const currentDirectory = sessionSurface.directory || effectiveDirectory;

    const trimmedOutput = typeof output === 'string'
        ? prepareTaskOutputForDisplay(output)
        : '';
    const hasOutput = trimmedOutput.length > 0;
    const [isOutputExpanded, setIsOutputExpanded] = React.useState(false);
    const agentType = resolveTaskAgentName(input) ?? 'subagent';
    const agentDisplayName = formatAgentDisplayName(agentType);

    const handleOpenSession = (event: React.MouseEvent) => {
        event.stopPropagation();
        if (sessionId && currentDirectory) {
            navigateNestedSession(sessionSurface, sessionId, currentDirectory, () => {
                // In contexts with no ContextPanel (embedded session-chat iframe)
                // or single-surface layouts (mobile, VS Code), navigate in place.
                // Otherwise open a new side-panel tab.
                if (pushPhoneNestedSession({ sessionId, directory: currentDirectory })) {
                    return;
                }
                if (isEmbeddedSessionChat() || isMobile || runtime?.runtime.isVSCode) {
                    setCurrentSession(sessionId, currentDirectory);
                    return;
                }

                openContextPanelTab(currentDirectory, {
                    mode: 'chat',
                    dedupeKey: `session:${sessionId}`,
                    label: agentDisplayName,
                    readOnly: true,
                });
            });
        }
    };

    if (entries.length === 0 && !hasOutput && !sessionId) {
        return (
            <div className="relative flex flex-col gap-1 pr-2 pb-1.5 pt-0.5 pl-[1.4375rem]">
                <div className={cn(TASK_SUMMARY_TEXT_CLASS, 'text-muted-foreground/70')}>
                    {isActive ? 'Waiting for subagent activity...' : 'No subagent session id on task metadata.'}
                </div>
            </div>
        );
    }

    return (
        <div
            className={cn(
                'relative flex flex-col gap-1 pr-2 pb-1.5 pt-0.5 pl-[1.4375rem]',
                'before:absolute before:left-[0.4375rem] before:w-px before:bg-border/80 before:content-[""]',
                'before:top-0 before:bottom-0'
            )}
        >
            {entries.length > 0 ? (
                <TaskSummaryEntriesList
                    entries={entries}
                    isExpanded={isExpanded}
                    isMobile={isMobile}
                    animateTailText={animateTailText}
                    showToolFileIcons={showToolFileIcons}
                />
            ) : null}

            {sessionId && sessionSurface.capabilities.navigateNestedSession && (
                <button
                    type="button"
                    className={cn('flex items-center gap-1.5 text-primary hover:text-primary/80 w-full', TASK_SUMMARY_TEXT_CLASS)}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={handleOpenSession}
                >
                    <Icon name="external-link" className="h-3 w-3 flex-shrink-0" />
                    <span className={cn(TASK_SUMMARY_TEXT_CLASS, 'text-primary font-medium')}>{t('chat.toolPart.openSubtask', { type: agentDisplayName })}</span>
                </button>
            )}

            {hasOutput ? (
                <div className={cn('flex flex-col gap-1', (entries.length > 0 || sessionId) && 'pt-1')}
                >
                    <button
                        type="button"
                        className={cn('flex items-center gap-1.5 text-foreground/80 hover:text-foreground w-full', TASK_SUMMARY_TEXT_CLASS)}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                            event.stopPropagation();
                            setIsOutputExpanded((prev) => !prev);
                        }}
                    >
                        {isOutputExpanded ? (
                            <Icon name="arrow-down-s" className="h-3 w-3 flex-shrink-0" />
                        ) : (
                            <Icon name="arrow-right-s" className="h-3 w-3 flex-shrink-0" />
                        )}
                        <span className={cn(TASK_SUMMARY_TEXT_CLASS, 'text-foreground/80 font-medium')}>{t('chat.toolPart.output')}</span>
                    </button>
                    {isOutputExpanded ? (
                        <ToolScrollableSection maxHeightClass="max-h-[50vh]">
                            <div className="w-full min-w-0">
                                <SimpleMarkdownRenderer content={trimmedOutput} variant="tool" onShowPopup={onShowPopup} />
                            </div>
                        </ToolScrollableSection>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
};

interface DiffPreviewProps {
    diff: string;
    pierreTheme: { light: string; dark: string };
    pierreThemeType: 'light' | 'dark';
    diffViewMode: DiffViewMode;
}

const TOOL_DIFF_UNSAFE_CSS = `
  [data-diff-header],
  [data-diff] {
    [data-separator] {
      height: 24px !important;
    }
  }
`;

const TOOL_DIFF_METRICS = {
    hunkLineCount: 50,
    lineHeight: 24,
    diffHeaderHeight: 44,
    hunkSeparatorHeight: 24,
    spacing: 0,
};

const TOOL_COLLAPSED_CUSTOM_STYLE: React.CSSProperties = {
    ...toolDisplayStyles.getCollapsedStyles(),
    padding: 0,
    overflow: 'visible',
};

const CODE_TAG_PROPS = { style: { background: 'transparent', backgroundColor: 'transparent' } };

const TOOL_ERROR_ICON_STYLE: React.CSSProperties = { color: 'var(--status-error)' };
const TOOL_NORMAL_ICON_STYLE: React.CSSProperties = { color: 'var(--tools-icon)' };
const TOOL_ERROR_TITLE_STYLE: React.CSSProperties = { color: 'var(--status-error)' };
const TOOL_NORMAL_TITLE_STYLE: React.CSSProperties = { color: 'var(--tools-title)' };

const renderPathLikeGitChanges = (path: string, grow = true) => {
    const lastSlash = path.lastIndexOf('/');
    if (lastSlash === -1) {
        return (
            <span
                className={cn('min-w-0 truncate typography-ui-label text-foreground', grow && 'flex-1')}
                style={{ direction: 'rtl', textAlign: 'left', unicodeBidi: 'plaintext' }}
                title={path}
            >
                {path}
            </span>
        );
    }

    const dir = path.slice(0, lastSlash);
    const name = path.slice(lastSlash + 1);
    const hasAbsoluteRoot = dir.startsWith('/');
    const displayDir = hasAbsoluteRoot ? dir.slice(1) : dir;

    return (
        <span className={cn('min-w-0 flex items-baseline overflow-hidden typography-ui-label', grow && 'flex-1')} title={path}>
            {hasAbsoluteRoot ? <span className="flex-shrink-0 text-muted-foreground">/</span> : null}
            <span className="min-w-0 truncate text-muted-foreground" style={{ direction: 'rtl', textAlign: 'left', unicodeBidi: 'plaintext' }}>
                {displayDir}
            </span>
            <span className="flex-shrink-0">
                <span className="text-muted-foreground">/</span>
                <span className="text-muted-foreground">{name}</span>
            </span>
        </span>
    );
};

const renderAnimatedPathWithIcon = (
    path: string,
    animate = true,
    grow = true,
    showFileIcons = true,
    textClassName: string = TOOL_ROW_DESCRIPTION_CLASS,
) => {
    const lastSlash = path.lastIndexOf('/');
    const iconClass = textClassName === TASK_SUMMARY_TEXT_CLASS ? 'h-3 w-3 flex-shrink-0' : 'h-3.5 w-3.5 flex-shrink-0';

    if (lastSlash === -1) {
        return (
            <span className={cn('min-w-0 inline-flex items-center gap-1 overflow-hidden', grow && 'flex-1')} title={path}>
                {showFileIcons ? <FileTypeIcon filePath={path} className={iconClass} /> : null}
                <Text
                    variant={animate ? 'generate-effect' : 'static'}
                    className={cn('min-w-0 truncate whitespace-nowrap', textClassName, grow && 'flex-1')}
                    style={{ color: 'var(--tools-description)' }}
                >
                    {path}
                </Text>
            </span>
        );
    }

    const dir = path.slice(0, lastSlash);
    const name = path.slice(lastSlash + 1);
    const hasAbsoluteRoot = dir.startsWith('/');
    const displayDir = hasAbsoluteRoot ? dir.slice(1) : dir;

    return (
        <span className={cn('min-w-0 inline-flex items-center gap-1 overflow-hidden', grow && 'flex-1')} title={path}>
            {showFileIcons ? <FileTypeIcon filePath={path} className={iconClass} /> : null}
            <span className={cn('min-w-0 inline-flex max-w-full items-baseline overflow-hidden', textClassName, grow && 'flex-1')}>
                {hasAbsoluteRoot ? <span className="flex-shrink-0" style={{ color: 'var(--tools-description)' }}>/</span> : null}
                <span
                    className="min-w-0 shrink truncate whitespace-nowrap"
                    style={{
                        color: 'var(--tools-description)',
                        direction: 'rtl',
                        textAlign: 'left',
                        unicodeBidi: 'plaintext',
                    }}
                >
                    {displayDir}
                </span>
                <span className="flex-shrink-0" style={{ color: 'var(--tools-description)' }}>/</span>
                <Text
                    variant={animate ? 'generate-effect' : 'static'}
                    className="flex-shrink-0"
                    style={{ color: 'var(--tools-description)' }}
                >
                    {name}
                </Text>
            </span>
        </span>
    );
};

const PlainDiffFallback: React.FC<{ diff: string }> = ({ diff }) => (
    <pre
        className="m-0 overflow-auto whitespace-pre-wrap break-words rounded-lg p-2 typography-code"
        style={{
            backgroundColor: 'var(--syntax-base-background)',
            color: 'var(--syntax-base-foreground)',
        }}
    >
        {diff}
    </pre>
);

class DiffPreviewErrorBoundary extends React.Component<{
    resetKey: string;
    fallback: React.ReactNode;
    children: React.ReactNode;
}, { hasError: boolean }> {
    state = { hasError: false };

    static getDerivedStateFromError(): { hasError: boolean } {
        return { hasError: true };
    }

    componentDidUpdate(prevProps: { resetKey: string }) {
        if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
            this.setState({ hasError: false });
        }
    }

    componentDidCatch(error: Error) {
        if (process.env.NODE_ENV === 'development') {
            console.warn('Tool diff preview failed; rendering raw patch instead.', error);
        }
    }

    render() {
        if (this.state.hasError) {
            return this.props.fallback;
        }
        return this.props.children;
    }
}

const DiffPreview: React.FC<DiffPreviewProps> = React.memo(({ diff, pierreTheme, pierreThemeType, diffViewMode }) => {
    const options = React.useMemo(
        () => ({
            diffStyle: diffViewMode === 'side-by-side' ? 'split' as const : 'unified' as const,
            diffIndicators: 'none' as const,
            hunkSeparators: 'line-info-basic' as const,
            lineDiffType: 'none' as const,
            disableFileHeader: true,
            maxLineDiffLength: 1000,
            expansionLineCount: 20,
            overflow: 'wrap' as const,
            theme: pierreTheme,
            themeType: pierreThemeType,
            unsafeCSS: TOOL_DIFF_UNSAFE_CSS,
        }),
        [diffViewMode, pierreTheme, pierreThemeType]
    );

    const fallback = <PlainDiffFallback diff={diff} />;

    return (
        <div className="typography-code px-1 pb-1 pt-0">
            <DiffPreviewErrorBoundary resetKey={diff} fallback={fallback}>
                <PatchDiff
                    patch={diff}
                    metrics={TOOL_DIFF_METRICS}
                    options={options}
                    className="block w-full"
                />
            </DiffPreviewErrorBoundary>
        </div>
    );
});

DiffPreview.displayName = 'DiffPreview';

interface ShellExpandedPeekProps {
    command: string;
    parsed: ParsedShellOutput;
    state: ToolStateUnion;
    isMobile: boolean;
    inspectorOpen: boolean;
    onOpenInspector: () => void;
}

const ShellExpandedPeek: React.FC<ShellExpandedPeekProps> = ({
    command,
    parsed,
    state,
    isMobile,
    inspectorOpen,
    onOpenInspector,
}) => {
    const { t } = useI18n();
    const [copiedCommand, setCopiedCommand] = React.useState(false);
    const copiedTimerRef = React.useRef<number | null>(null);

    React.useEffect(() => () => {
        if (copiedTimerRef.current !== null) {
            window.clearTimeout(copiedTimerRef.current);
        }
    }, []);

    const handleCopyCommand = useEvent(async (event: React.MouseEvent) => {
        event.stopPropagation();
        const result = await copyTextToClipboard(command);
        if (result.ok) {
            setCopiedCommand(true);
            toast.success(t('chat.toolPart.shell.copiedCommand'));
            if (copiedTimerRef.current !== null) {
                window.clearTimeout(copiedTimerRef.current);
            }
            copiedTimerRef.current = window.setTimeout(() => {
                copiedTimerRef.current = null;
                setCopiedCommand(false);
            }, 1200);
        } else {
            toast.error(t('chat.toolPart.shell.copyCommandFailed'));
        }
    });

    const handleOpenInspector = useEvent((event: React.MouseEvent) => {
        event.stopPropagation();
        onOpenInspector();
    });

    const showCommandBlock = command.trim().length > 0 && isMultiLineOrLongCommand(command);
    const hasOutput = parsed.cleanBody.trim().length > 0;
    const showFooter = hasOutput || showCommandBlock;
    const showNonZeroExit = parsed.exitCode !== null && parsed.exitCode !== 0;
    const showInlineSummary = Boolean(parsed.summaryHint) && !(parsed.isJson && parsed.isFlatObject);
    const footerCountLabel = parsed.truncatedLineCount > 0
        ? (parsed.truncatedLineCount === 1
            ? t('chat.toolPart.shell.moreLinesSingle', { count: 1 })
            : t('chat.toolPart.shell.moreLinesPlural', { count: parsed.truncatedLineCount }))
        : parsed.lineCount > 0
            ? (parsed.lineCount === 1
                ? t('chat.toolPart.shell.lineCountSingle', { count: 1 })
                : t('chat.toolPart.shell.lineCountPlural', { count: parsed.lineCount }))
            : null;

    const renderFlatValue = (key: string, value: unknown) => {
        const text = value === null ? 'null' : String(value);
        const lowerKey = key.toLowerCase();
        if ((lowerKey === 'state' || lowerKey === 'status') && typeof value === 'string') {
            const isRunning = /running|busy|pending|queued/i.test(text);
            const isErr = /fail|error|stopped|aborted|timeout/i.test(text);
            const color = isErr
                ? 'var(--status-error)'
                : isRunning
                    ? 'var(--status-warning)'
                    : 'var(--status-success)';
            return <span className="font-medium break-all" style={{ color }}>{text}</span>;
        }
        if (typeof value === 'boolean') {
            return <span style={{ color: 'var(--syntax-boolean)' }}>{text}</span>;
        }
        if (typeof value === 'number') {
            return <span style={{ color: 'var(--syntax-number)' }}>{text}</span>;
        }
        if (value === null) {
            return <span style={{ color: 'var(--syntax-null)' }}>null</span>;
        }
        return <span className="break-all text-foreground">{text}</span>;
    };

    return (
        <div
            className={getToolExpandedContentClassName(isMobile, 'default', true)}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="tool-output-surface min-w-0 space-y-1.5 rounded-xl bg-[color-mix(in_srgb,var(--surface-foreground)_3%,transparent)] px-2.5 py-2">
                {showCommandBlock ? (
                    <div className="group/cmd flex items-start gap-2 rounded-lg bg-[color-mix(in_srgb,var(--surface-foreground)_4%,transparent)] px-2 py-1.5 typography-code">
                        <span className="select-none font-semibold text-muted-foreground">$</span>
                        <pre
                            className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-all text-foreground"
                            style={isMobile ? { lineHeight: MOBILE_SHELL_CODE_LINE_HEIGHT } : undefined}
                        >
                            {command}
                        </pre>
                        <Button
                            variant="ghost"
                            size="xs"
                            className="h-5 shrink-0 px-1 opacity-100 sm:opacity-0 sm:group-hover/cmd:opacity-100 sm:focus-visible:opacity-100 text-muted-foreground"
                            onClick={handleCopyCommand}
                            aria-label={t('chat.toolPart.shell.copyCommand')}
                            title={t('chat.toolPart.shell.copyCommand')}
                        >
                            <Icon name={copiedCommand ? 'check' : 'file-copy'} className="size-3" />
                        </Button>
                    </div>
                ) : null}

                {hasOutput ? (
                    parsed.isJson && parsed.isFlatObject ? (
                        <div
                            data-shell-peek="flat-json"
                            className="flex flex-wrap gap-x-3 gap-y-1 typography-code"
                            style={isMobile ? { lineHeight: MOBILE_SHELL_CODE_LINE_HEIGHT } : undefined}
                        >
                            {Object.entries(parsed.parsedJson as Record<string, unknown>).map(([key, value]) => (
                                <span key={key} className="inline-flex min-w-0 items-baseline gap-0.5">
                                    <span className="shrink-0 text-muted-foreground">{key}=</span>
                                    {renderFlatValue(key, value)}
                                </span>
                            ))}
                        </div>
                    ) : (
                        <pre
                            data-shell-peek="lines"
                            className="m-0 typography-code whitespace-pre-wrap break-words text-muted-foreground"
                            style={isMobile ? { lineHeight: MOBILE_SHELL_CODE_LINE_HEIGHT } : undefined}
                        >
                            {parsed.previewLines.join('\n')}
                        </pre>
                    )
                ) : state.status === 'completed' || showNonZeroExit ? (
                    <div data-shell-peek="empty" className="flex items-center justify-between gap-2 typography-micro text-muted-foreground">
                        <span>
                            {!showFooter && !showNonZeroExit && parsed.exitCode !== null
                                ? t('chat.toolPart.shell.noOutputWithExitCode', { code: parsed.exitCode })
                                : t('chat.toolPart.noOutputProduced')}
                        </span>
                        {!showFooter && showNonZeroExit ? <ShellExitBadge code={parsed.exitCode} /> : null}
                    </div>
                ) : null}

                {showFooter ? (
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-0.5">
                        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 empty:hidden">
                            {showNonZeroExit ? <ShellExitBadge code={parsed.exitCode} /> : null}
                            {showInlineSummary ? (
                                <span
                                    data-shell-peek-summary
                                    className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-[color-mix(in_srgb,var(--surface-foreground)_6%,transparent)] px-1.5 py-px font-mono typography-code leading-4 text-foreground/85 sm:max-w-72"
                                >
                                    {parsed.isJson ? (
                                        <Icon
                                            name="code-box"
                                            className="size-3 shrink-0"
                                            style={{ color: 'var(--syntax-variable-property)' }}
                                        />
                                    ) : null}
                                    <span className="truncate">{parsed.summaryHint}</span>
                                </span>
                            ) : null}
                        </div>
                        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-1">
                            {footerCountLabel ? (
                                <span className="min-w-0 text-end typography-code leading-4 tabular-nums text-muted-foreground">
                                    {footerCountLabel}
                                </span>
                            ) : null}
                            <Button
                                variant="default"
                                size="xs"
                                data-shell-open-inspector
                                onClick={handleOpenInspector}
                                aria-haspopup="dialog"
                                aria-expanded={inspectorOpen}
                                className="shrink-0"
                            >
                                <Icon name="expand-diagonal" className="size-3" />
                                <span>
                                    {parsed.isJson
                                        ? t('chat.toolPart.shell.viewFullJson')
                                        : t('chat.toolPart.shell.viewFullOutput')}
                                </span>
                            </Button>
                        </div>
                    </div>
                ) : null}
            </div>

            {state.status === 'error' && 'error' in state ? (
                <div className="flex flex-col gap-1">
                    <div className="typography-meta font-medium text-muted-foreground/80">{t('chat.toolPart.error')}</div>
                    <div
                        className="typography-meta p-2 rounded-xl border max-h-60 overflow-auto whitespace-pre-wrap break-words min-w-0"
                        style={{
                            backgroundColor: 'var(--status-error-background)',
                            color: 'var(--status-error)',
                            borderColor: 'var(--status-error-border)',
                        }}
                    >
                        {coerceToText(state.error)}
                    </div>
                </div>
            ) : null}
        </div>
    );
};

interface ToolExpandedContentProps {
    part: ToolPartType;
    state: ToolStateUnion;
    currentDirectory: string;
    isExpanded: boolean;
    isMobile: boolean;
    onShowPopup?: (content: ToolPopupContent) => void;
    parsedShell?: ParsedShellOutput | null;
    shellCommand?: string;
    shellInspectorOpen?: boolean;
    onOpenShellInspector?: () => void;
}

const ToolExpandedContent: React.FC<ToolExpandedContentProps> = React.memo(({
    part,
    state,
    currentDirectory,
    isExpanded,
    isMobile,
    onShowPopup,
    parsedShell,
    shellCommand,
    shellInspectorOpen,
    onOpenShellInspector,
}) => {
    const { t } = useI18n();
    const { pierreTheme, pierreThemeType } = usePierreThemeConfig();
    const [diffViewMode, setDiffViewMode] = React.useState<DiffViewMode>('unified');
    const stateWithData = state as ToolStateWithMetadata;
    const metadata = stateWithData.metadata;
    const input = stateWithData.input;
    const rawOutput = stateWithData.output;
    const hasStringOutput = typeof rawOutput === 'string' && rawOutput.length > 0;
    const outputString = typeof rawOutput === 'string' ? rawOutput : '';

    const fileDiff = isRecord(metadata?.filediff) ? metadata.filediff : undefined;
    const diffContent = getPatchText((metadata as { patch?: unknown } | undefined)?.patch)
        ?? getPatchText(metadata?.diff)
        ?? getPatchText(fileDiff?.patch)
        ?? getPatchText(fileDiff?.diff)
        ?? null;
    const diffEntries = React.useMemo(
        () => getDiffPatchEntries(metadata, diffContent ?? undefined, (path) => getRelativePath(path, currentDirectory)),
        [currentDirectory, diffContent, metadata]
    );
    const hideToolInputPreview = part.tool === 'apply_patch'
        || part.tool === 'edit'
        || part.tool === 'multiedit';
    const diagnosticSection = React.useMemo(
        () => getToolDiagnosticSection(part.tool, input, metadata, currentDirectory),
        [currentDirectory, input, metadata, part.tool],
    );

    const inputTextContent = React.useMemo(() => {
        if (!input || typeof input !== 'object' || Object.keys(input).length === 0) {
            return '';
        }

        if ('command' in input && typeof input.command === 'string' && part.tool === 'bash') {
            return formatInputForDisplay(input, part.tool);
        }

        if (typeof (input as { content?: unknown }).content === 'string') {
            return (input as { content?: string }).content ?? '';
        }

        return formatInputForDisplay(input, part.tool);
    }, [input, part.tool]);
    const hasInputText = !hideToolInputPreview && inputTextContent.trim().length > 0;
    const isWriteLikeTool = part.tool === 'write' || part.tool === 'create' || part.tool === 'file_write';
    const isTodoTool = part.tool === 'todowrite' || part.tool === 'todoread';
    const todoContent = React.useMemo(() => {
        if (Array.isArray(input?.todos)) {
            return JSON.stringify(input.todos);
        }
        return outputString;
    }, [input?.todos, outputString]);
    const writeLikeInputPatch = React.useMemo(() => {
        if (!isWriteLikeTool || !hasInputText) {
            return undefined;
        }
        const filePath = typeof input?.filePath === 'string'
            ? input.filePath
            : typeof input?.file_path === 'string'
                ? input.file_path
                : typeof input?.path === 'string'
                    ? input.path
                    : undefined;
        return buildWritePreviewPatch(filePath, inputTextContent);
    }, [hasInputText, input?.filePath, input?.file_path, input?.path, inputTextContent, isWriteLikeTool]);

    React.useEffect(() => {
        setDiffViewMode('unified');
    }, [part.id]);

    const renderScrollableBlock = (
        content: React.ReactNode,
        options?: { maxHeightClass?: string; className?: string; disableHorizontal?: boolean; outerClassName?: string }
    ) => (
        <ToolScrollableSection
            isMobile={isMobile}
            maxHeightClass={options?.maxHeightClass}
            className={options?.className}
            disableHorizontal={options?.disableHorizontal}
            outerClassName={options?.outerClassName}
        >
            {content}
        </ToolScrollableSection>
    );

    const renderResultContent = () => {
        const renderDiagnosticsSection = () => {
            if (!diagnosticSection) {
                return null;
            }

            return (
                <div
                    className="tool-output-surface flex flex-col gap-2 rounded-xl border p-2"
                    style={{
                        borderColor: 'var(--status-error-border)',
                        backgroundColor: 'var(--status-error-background)',
                    }}
                >
                    <div className="typography-meta font-medium" style={{ color: 'var(--status-error)' }}>
                        {t('chat.toolPart.lspErrors')}
                    </div>
                    <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1 min-w-0">
                            {renderPathLikeGitChanges(diagnosticSection.displayPath, false)}
                        </div>
                        <div className="flex flex-col gap-1">
                            {diagnosticSection.diagnostics.map((diagnostic, index) => (
                                <div key={`${diagnosticSection.displayPath}:${diagnostic.line}:${diagnostic.character}:${index}`} className="rounded-md border px-2 py-1" style={{ borderColor: 'var(--status-error-border)', backgroundColor: 'var(--surface-elevated)' }}>
                                    <div className="flex items-start gap-2 min-w-0">
                                        <span className="typography-micro shrink-0" style={{ color: 'var(--status-error)' }}>
                                            [{diagnostic.line}:{diagnostic.character}]
                                        </span>
                                        <span className="typography-meta text-foreground whitespace-pre-wrap break-words">
                                            {diagnostic.message}
                                        </span>
                                    </div>
                                </div>
                            ))}
                        </div>
                        {diagnosticSection.remaining > 0 ? (
                            <div className="typography-micro text-muted-foreground">
                                {t('chat.toolPart.moreErrors', { count: diagnosticSection.remaining })}
                            </div>
                        ) : null}
                    </div>
                </div>
            );
        };

        // Question tool: show parsed Q&A summary or question content from input
        if (part.tool === 'question') {
            if (state.status === 'completed' && hasStringOutput) {
                const parsedQA = parseQuestionOutput(outputString);
                if (parsedQA && parsedQA.length > 0) {
                    return renderScrollableBlock(
                        <div className="flex flex-col gap-2">
                            {parsedQA.map((qa, index) => (
                                <div key={index} className="flex flex-col gap-0.5">
                                    <div className="typography-micro text-muted-foreground">{qa.question}</div>
                                    <div className="typography-meta text-foreground whitespace-pre-wrap">{qa.answer}</div>
                                </div>
                            ))}
                        </div>,
                        { maxHeightClass: 'max-h-[40vh]' }
                    );
                }
            }

            if (state.status === 'error' && 'error' in state) {
                return (
                    <div className="flex flex-col gap-1">
                        <div className="typography-meta font-medium text-muted-foreground">{t('chat.toolPart.error')}</div>
                        <div className="typography-meta p-2 rounded-xl border max-h-60 overflow-auto whitespace-pre-wrap break-words min-w-0" style={{
                            backgroundColor: 'var(--status-error-background)',
                            color: 'var(--status-error)',
                            borderColor: 'var(--status-error-border)',
                        }}>
                            {coerceToText(state.error)}
                        </div>
                    </div>
                );
            }

            // Show question content from input whenever available, whether the tool is
            // pending/running or completed without parseable output. This ensures question
            // text persists across refreshes even if the QuestionCard store data is lost.
            const questionInput = input as { questions?: Array<{ question?: string; header?: string; options?: Array<{ label: string; description: string }>; multiple?: boolean }> } | undefined;
            if (questionInput?.questions && Array.isArray(questionInput.questions) && questionInput.questions.length > 0) {
                return renderScrollableBlock(
                    <div className="flex flex-col gap-2">
                        {questionInput.questions.map((q, index) => (
                            <div key={index} className="flex flex-col gap-0.5">
                                {q.header ? (
                                    <div className="typography-micro text-muted-foreground">{coerceToText(q.header)}</div>
                                ) : null}
                                <div className="typography-meta text-foreground">{coerceToText(q.question)}</div>
                                {Array.isArray(q.options) && q.options.length > 0 ? (
                                    <div className="flex flex-wrap gap-1 mt-0.5">
                                        {q.options.map((opt) => (
                                            <span key={coerceToText(opt.label)} className="typography-micro px-1.5 py-0.5 rounded bg-muted/30 border border-border/30 text-muted-foreground">
                                                {coerceToText(opt.label)}
                                            </span>
                                        ))}
                                    </div>
                                ) : null}
                            </div>
                        ))}
                    </div>,
                    { maxHeightClass: 'max-h-[40vh]' }
                );
            }

            return <div className="typography-meta text-muted-foreground">{t('chat.toolPart.awaitingResponse')}</div>;
        }

        if ((part.tool === 'task' || part.tool === 'subagent') && hasStringOutput) {
            return renderScrollableBlock(
                <div className="w-full min-w-0">
                    <SimpleMarkdownRenderer content={coerceToText(outputString)} variant="tool" onShowPopup={onShowPopup} />
                </div>
            );
        }

        if ((part.tool === 'edit' || part.tool === 'multiedit' || part.tool === 'apply_patch' || part.tool === 'write') && (diffEntries.length > 0 || !!diagnosticSection)) {
            return renderScrollableBlock(
                <div className="flex flex-col gap-3">
                    {diffEntries.map((entry) => (
                        <div key={entry.id} className="w-full min-w-0">
                            {entry.renderMode === 'diff' ? (
                                <DiffPreview
                                    diff={entry.patch}
                                    pierreTheme={pierreTheme}
                                    pierreThemeType={pierreThemeType}
                                    diffViewMode={diffViewMode}
                                />
                            ) : (
                                <PlainDiffFallback diff={entry.patch} />
                            )}
                        </div>
                    ))}
                    {renderDiagnosticsSection()}
                </div>,
                { className: 'p-1' }
            );
        }

        if (part.tool === 'write' && diagnosticSection) {
            return renderScrollableBlock(
                <div className="flex flex-col gap-3">
                    {renderDiagnosticsSection()}
                </div>,
                { className: 'p-1' },
            );
        }

        if (isWriteLikeTool) {
            return null;
        }

        if (hasStringOutput && outputString.trim()) {
            return renderScrollableBlock(
                <ToolScrollableTextOutput
                    output={coerceToText(outputString)}
                    part={part}
                    metadata={metadata}
                    input={input}
                    isMobile={isMobile}
                />,
                {
                    className: part.tool === 'bash' ? 'p-1 rounded-none' : 'p-1',
                    maxHeightClass: part.tool === 'bash' ? 'max-h-[46vh]' : undefined,
                }
            );
        }

        return renderScrollableBlock(
            <div className="typography-meta text-muted-foreground/70">{t('chat.toolPart.noOutputProduced')}</div>,
            { maxHeightClass: 'max-h-60' }
        );
    };

    if (isTodoTool) {
        if (state.status === 'error' && 'error' in state) {
            return (
                <div className={getToolExpandedContentClassName(isMobile, 'todo-error')}>
                    <div className="typography-meta font-medium text-muted-foreground/80">{t('chat.toolPart.error')}</div>
                    <div className="typography-meta p-2 rounded-none border max-h-60 overflow-auto whitespace-pre-wrap break-words min-w-0" style={{
                        backgroundColor: 'var(--status-error-background)',
                        color: 'var(--status-error)',
                        borderColor: 'var(--status-error-border)',
                    }}>
                        {state.error}
                    </div>
                </div>
            );
        }

        const todoOutput = renderTodoOutput(todoContent, undefined, { listClassName: todoToolListClassName });

        return (
            <div className={getToolExpandedContentClassName(isMobile, 'todo')}>
                {renderScrollableBlock(
                    todoOutput ?? (
                        <ToolScrollableTextOutput
                            output={todoContent}
                            part={part}
                            metadata={metadata}
                            input={input}
                            isMobile={isMobile}
                        />
                    ),
                    todoToolScrollOptions,
                )}
            </div>
        );
    }

    if (part.tool === 'bash' && parsedShell && onOpenShellInspector) {
        return (
            <ShellExpandedPeek
                command={shellCommand ?? ''}
                parsed={parsedShell}
                state={state}
                isMobile={isMobile}
                inspectorOpen={Boolean(shellInspectorOpen)}
                onOpenInspector={onOpenShellInspector}
            />
        );
    }

    return (
        <div
            className={getToolExpandedContentClassName(isMobile, 'default', part.tool === 'bash')}
        >
            {part.tool === 'question' ? (
                renderResultContent()
            ) : (
                <>
                    {hasInputText ? (
                        <div>
                            {renderScrollableBlock(
                                part.tool === 'bash' ? (
                                    <pre
                                        className="tool-input-text whitespace-pre-wrap break-words typography-code text-muted-foreground/90 m-0 p-0"
                                        style={isMobile ? { lineHeight: MOBILE_SHELL_CODE_LINE_HEIGHT } : undefined}
                                    >
                                        {inputTextContent}
                                    </pre>
                                ) : isWriteLikeTool && writeLikeInputPatch ? (
                                    <DiffPreview
                                        diff={writeLikeInputPatch}
                                        pierreTheme={pierreTheme}
                                        pierreThemeType={pierreThemeType}
                                        diffViewMode={diffViewMode}
                                    />
                                ) : (
                                    <blockquote className="tool-input-text m-0 whitespace-pre-wrap break-words typography-meta italic text-muted-foreground/70">
                                        {inputTextContent}
                                    </blockquote>
                                ),
                                {
                                    maxHeightClass: isWriteLikeTool && writeLikeInputPatch && isExpanded ? 'max-h-[50vh]' : 'max-h-60',
                                    className: part.tool === 'bash' ? 'tool-input-surface p-0 rounded-none' : 'tool-input-surface',
                                }
                            )}
                        </div>
                    ) : null}

                    {state.status === 'completed' && 'output' in state && (
                        <div>
                            {renderResultContent()}
                        </div>
                    )}

                    {state.status === 'error' && 'error' in state && (
                        <div className="flex flex-col gap-1">
                            <div className="typography-meta font-medium text-muted-foreground/80">{t('chat.toolPart.error')}</div>
                            <div className="typography-meta p-2 rounded-xl border max-h-60 overflow-auto whitespace-pre-wrap break-words min-w-0" style={{
                                backgroundColor: 'var(--status-error-background)',
                                color: 'var(--status-error)',
                                borderColor: 'var(--status-error-border)',
                            }}>
                                {coerceToText(state.error)}
                            </div>
                        </div>
                    )}
                </>
            )}
        </div>
    );
});

ToolExpandedContent.displayName = 'ToolExpandedContent';

const ToolPartContent: React.FC<ToolPartProps> = ({
    part,
    messageId,
    isExpanded,
    onToggle,
    isMobile,
    onContentChange,
    onShowPopup,
    animateTailText = true,
}) => {
    const state = part.state;
    const showToolFileIcons = useUIStore((s) => s.showToolFileIcons);
    // Settings → Visual：「显示子智能体工作详情」；默认关闭，保持紧凑单行
    const showSubagentTaskDetails = useUIStore((s) => s.showSubagentTaskDetails);
    const openContextPanelTab = useUIStore((s) => s.openContextPanelTab);
    const openContextDiff = useUIStore((s) => s.openContextDiff);
    const openContextToolDiff = useUIStore((s) => s.openContextToolDiff);
    const navigateToDiff = useUIStore((s) => s.navigateToDiff);
    const { t } = useI18n();
    const effectiveDirectory = useEffectiveDirectory();
    const setCurrentSession = useSessionUIStore((s) => s.setCurrentSession);
    const mobileActions = useMobileAppActions();
    const sessionSurface = useSessionSurface();
    // Nested/embedded surfaces own their directory; primary falls back to the effective directory.
    const currentDirectory = sessionSurface.directory || effectiveDirectory || '';

    const normalizedPartTool = normalizeToolName(part.tool);
    // Plugin `task` + native OpenCode `subagent` share the task-row chrome.
    const isTaskTool = isTaskToolName(normalizedPartTool || part.tool);
    const isShellTool = isShellToolName(normalizedPartTool || part.tool);
    const isBackgroundableTool = isBackgroundableToolName(normalizedPartTool || part.tool);
    const isTodoTool = normalizedPartTool === 'todowrite' || normalizedPartTool === 'todoread';
    // Edit/Write：单行导航，不展开详情
    const isFileNavTool = isFileNavToolName(normalizedPartTool);

    const status = state?.status as string | undefined;
    const isFinalized = isToolPartSettled(part);
    const isError = status === 'error' || status === 'failed';

    const [activeLatched, setActiveLatched] = React.useState<boolean>(!isFinalized);
    const [shellInspectorOpen, setShellInspectorOpen] = React.useState<boolean>(false);
    const previousPartIdRef = React.useRef<string | undefined>(part.id);
    const lastGitRefreshSignatureRef = React.useRef<string>('');

    React.useEffect(() => {
        if (previousPartIdRef.current === part.id) {
            return;
        }
        previousPartIdRef.current = part.id;
        lastGitRefreshSignatureRef.current = '';
        // Reset latch only when tool identity changes.
        setActiveLatched(!isFinalized);
        setShellInspectorOpen(false);
    }, [isFinalized, part.id]);

    React.useEffect(() => {
        if (!isFinalized) {
            setActiveLatched(true);
        }
    }, [isFinalized]);

    React.useEffect(() => {
        if (!isFinalized || isError || !currentDirectory) {
            return;
        }
        if (!GIT_REFRESH_MUTATING_TOOLS.has(normalizedPartTool)) {
            return;
        }

        const signature = `${part.id}:${status ?? 'unknown'}`;
        if (lastGitRefreshSignatureRef.current === signature) {
            return;
        }
        lastGitRefreshSignatureRef.current = signature;
        sessionEvents.requestGitRefresh({ directory: currentDirectory });
    }, [currentDirectory, isError, isFinalized, normalizedPartTool, part.id, status]);

    const shouldNotifyStructuralChange = isFinalized || isTaskTool;

    const onContentChangeRef = React.useRef(onContentChange);
    onContentChangeRef.current = onContentChange;
    const expandedContentRef = React.useRef<HTMLDivElement>(null);

    // Closed → open after mount: layout is already final, so only paint animates
    // and the scroll owner eases the viewport once. A row that mounts open
    // (virtualizer recycle, history load) stays static.
    const wasExpandedRef = React.useRef(isExpanded);
    const revealAnimationRef = React.useRef<ReturnType<typeof playPanelReveal>>(null);
    React.useLayoutEffect(() => {
        const opened = isExpanded && !wasExpandedRef.current;
        wasExpandedRef.current = isExpanded;
        const element = expandedContentRef.current;
        cancelPanelReveal(revealAnimationRef.current);
        revealAnimationRef.current = null;
        if (!opened || !element || isTaskTool || isFileNavTool) return;
        revealAnimationRef.current = playPanelReveal(element);
        onContentChangeRef.current?.('reveal', { revealElement: element });
    }, [isExpanded, isFileNavTool, isTaskTool]);
    React.useEffect(() => () => cancelPanelReveal(revealAnimationRef.current), []);

    React.useLayoutEffect(() => {
        if (isTaskTool || isFileNavTool) {
            return;
        }

        const element = expandedContentRef.current;
        if (!element) {
            if (shouldNotifyStructuralChange) {
                onContentChangeRef.current?.('structural');
            }
            return;
        }

        element.style.height = isExpanded ? 'auto' : '0px';
        element.style.overflow = isExpanded ? 'visible' : 'hidden';

        if (shouldNotifyStructuralChange) {
            onContentChangeRef.current?.('structural');
        }
    }, [isExpanded, isFileNavTool, isTaskTool, shouldNotifyStructuralChange]);

    const stateWithData = state as ToolStateWithMetadata;
    const metadata = stateWithData.metadata;
    const partMetadata = (part as unknown as { metadata?: unknown }).metadata;
    const input = stateWithData.input;
    const time = stateWithData.time;

    const todoProgress = React.useMemo(() => {
        const raw = (input as { todos?: unknown } | undefined)?.todos;
        if (!isTodoTool || !Array.isArray(raw)) return null;
        const items = raw.filter((todo): todo is { status: string } => (
            !!todo && typeof todo === 'object' && typeof (todo as { status?: unknown }).status === 'string'
        ));
        if (items.length === 0) return null;
        return { done: items.filter((todo) => todo.status === 'completed').length, total: items.length };
    }, [input, isTodoTool]);

    // Execution timing belongs to the server and survives row/session remounts.
    const effectiveTimeStart = typeof time?.start === 'number' && Number.isFinite(time.start) ? time.start : undefined;

    const taskOutputString = React.useMemo(() => {
        return typeof stateWithData.output === 'string' ? stateWithData.output : undefined;
    }, [stateWithData.output]);

    const parsedTaskMetadata = React.useMemo(() => {
        return parseTaskMetadataBlock(taskOutputString);
    }, [taskOutputString]);

    const metadataTaskSummaryEntries = React.useMemo<TaskToolSummaryEntry[]>(() => {
        if (!isTaskTool) {
            return [];
        }
        const candidateSummary = (metadata as { summary?: unknown; entries?: unknown; tools?: unknown; calls?: unknown } | undefined);
        const normalized = normalizeTaskSummaryEntries(
            candidateSummary?.summary ?? candidateSummary?.entries ?? candidateSummary?.tools ?? candidateSummary?.calls
        );

        if (normalized.length > 0) {
            return normalized;
        }

        return parsedTaskMetadata.summaryEntries;
    }, [isTaskTool, metadata, parsedTaskMetadata.summaryEntries]);

    const hasFinalMetadataTaskSummary = isFinalized && metadataTaskSummaryEntries.length > 0;

    const explicitTaskSessionId = React.useMemo<string | undefined>(() => {
        if (!isTaskTool) {
            return undefined;
        }

        // Current OpenCode publishes this authoritative join while the Task is
        // running. The remaining sources only support older persisted parts.
        const metadataSessionId = readTaskSessionIdFromRecord(metadata);
        if (metadataSessionId) {
            return metadataSessionId;
        }

        const stateSessionId = readTaskSessionIdFromRecord(stateWithData);
        if (stateSessionId) {
            return stateSessionId;
        }

        const inputSessionId = readTaskSessionIdFromRecord(input);
        if (inputSessionId) {
            return inputSessionId;
        }

        const partLevelSessionId = readTaskSessionIdFromRecord(partMetadata);
        if (partLevelSessionId) {
            return partLevelSessionId;
        }

        if (parsedTaskMetadata.sessionId) {
            return parsedTaskMetadata.sessionId;
        }
        return readTaskSessionIdFromOutput(taskOutputString);
    }, [input, isTaskTool, metadata, parsedTaskMetadata.sessionId, partMetadata, stateWithData, taskOutputString]);

    const taskSessionId = explicitTaskSessionId;
    // Background subagent / shell：tool part 立即终结（success），但 metadata/output
    // 仍可标记 status=running。该历史 hint 只表示曾转后台，不是永久 live。
    // 权威来源：子会话 status（subagent）、父会话 synthetic shell/subagent 完成通知。
    // 子会话按列表的实时状态持续订阅；同一个 session 可以在 idle 后继续运行。
    // Shell 没有独立 session 状态，仍由完成通知结束观察。
    const settledRunningHint = React.useMemo(() => {
        if (!isFinalized || !isBackgroundableTool) return false;
        if (hasSettledBackgroundRunningHint(part)) return true;
        if (readTaskStatusFromRecord(metadata) === 'running') return true;
        if (readTaskStatusFromRecord(stateWithData) === 'running') return true;
        if (readTaskStatusFromRecord(partMetadata) === 'running') return true;
        if (isTaskTool && (
            parsedTaskMetadata.status === 'running'
            || readTaskRunningFromOutput(taskOutputString)
        )) {
            return true;
        }
        return false;
    }, [
        isBackgroundableTool,
        isFinalized,
        isTaskTool,
        metadata,
        parsedTaskMetadata.status,
        part,
        partMetadata,
        stateWithData,
        taskOutputString,
    ]);
    const taskOutputRunning = Boolean(isTaskTool && settledRunningHint);
    const shellBackgroundRunningHint = Boolean(isShellTool && settledRunningHint);
    const [backgroundObserveActive, setBackgroundObserveActive] = React.useState(true);
    const childSessionStatus = useGlobalSessionStatus(isTaskTool ? taskSessionId ?? '' : '');
    const parentSessionIdForBackground = typeof part.sessionID === 'string' ? part.sessionID.trim() : '';
    // Shell 完成后官方不 patch tool metadata；需要父会话消息上的 synthetic 通知。
    // 仅在仍有 background hint 且观察未闩断时订阅，避免历史行常驻拉取。
    const wantsParentCompletionProjection = Boolean(
        isBackgroundableTool
        && settledRunningHint
        && (isTaskTool ? !childSessionStatus : backgroundObserveActive)
        && parentSessionIdForBackground,
    );
    const parentSessionMessagesForBackground = useSessionMessageRecords(
        wantsParentCompletionProjection ? parentSessionIdForBackground : '',
        currentDirectory,
    );
    const backgroundCompletions = React.useMemo(
        () => (wantsParentCompletionProjection
            ? collectBackgroundCompletions(parentSessionMessagesForBackground as Array<{
                role?: unknown;
                info?: { role?: unknown };
                parts?: unknown;
                content?: unknown;
                metadata?: unknown;
            }>)
            : undefined),
        [parentSessionMessagesForBackground, wantsParentCompletionProjection],
    );
    const wantsTaskChildStatus = isTaskTool
        && !isFinalized && activeLatched;
    const activeTaskStatusSessionId = wantsTaskChildStatus ? taskSessionId : undefined;
    const activeTaskParentSessionId = wantsTaskChildStatus && !taskSessionId ? part.sessionID : undefined;
    const observedTaskSessionId = activeTaskStatusSessionId ?? activeTaskParentSessionId;
    const parentSessionStatus = useSessionStatus(activeTaskParentSessionId ?? '', currentDirectory);
    const statusObservedAt = useSessionStatusObservedAt(observedTaskSessionId ?? '', currentDirectory);
    const statusSnapshotAt = useSessionStatusSnapshotAt(currentDirectory, wantsTaskChildStatus);
    const backgroundActivity = React.useMemo(
        () => resolveBackgroundToolActivity({
            part,
            completions: backgroundCompletions,
            childSessionStatusType: childSessionStatus?.type,
        }),
        [backgroundCompletions, childSessionStatus?.type, part],
    );
    React.useEffect(() => {
        if (isShellTool && backgroundActivity.kind === 'terminal') {
            setBackgroundObserveActive(false);
        }
    }, [backgroundActivity.kind, isShellTool]);
    const taskBackgroundRunning = Boolean(
        isTaskTool
        && !isError
        && (childSessionStatus?.type === 'busy' || childSessionStatus?.type === 'retry'
            || (taskOutputRunning && backgroundActivity.kind === 'background-running'))
        && taskSessionId
    );
    // Shell 后台：live 仅当权威投影仍为 background-running；完成通知/终态后停止 busy。
    const shellBackgroundRunning = Boolean(
        isShellTool
        && shellBackgroundRunningHint
        && backgroundObserveActive
        && !isError
        && backgroundActivity.kind === 'background-running'
        && Boolean(readShellBackgroundIdentity(part)?.workID)
    );
    const isBlockingForeground = isBlockingForegroundToolPart(part);
    const [backgroundMovePending, setBackgroundMovePending] = React.useState(false);
    const hostRuntime = useHostRuntime();
    const hostScope = hostRuntime?.entry.location.hostId ? hostRuntime.entry : undefined;
    const handleMoveToBackground = useEvent(async () => {
        if (!isBlockingForeground || backgroundMovePending) return;
        const sessionID = typeof part.sessionID === 'string' ? part.sessionID.trim() : '';
        if (!sessionID) {
            toast.error(t('chat.sessionBackground.moveFailed'));
            return;
        }
        setBackgroundMovePending(true);
        try {
            const result = await moveSessionBlockingWorkToBackground(
                sessionID,
                (hostRuntime?.entry.location.hostId ? hostRuntime.entry.sdk() : opencodeClient.getSdkClient()) as { session: { background: (input: { sessionID: string }) => Promise<unknown> } },
            );
            if (!result.ok) {
                toast.error(t('chat.sessionBackground.moveFailed'), {
                    description: result.error,
                });
            }
        } finally {
            setBackgroundMovePending(false);
        }
    });
    // 关闭详情时不必为竖线摘要拉取子会话消息
    const childSessionLookupId = (!showSubagentTaskDetails || hasFinalMetadataTaskSummary) ? '' : (taskSessionId ?? '');

    const childSessionMessages = useSessionMessageRecords(childSessionLookupId, currentDirectory);
    useEnsureSessionMessages(childSessionLookupId, currentDirectory);

    const childSessionTaskSummaryEntries = React.useMemo<TaskToolSummaryEntry[]>(() => {
        if (!isTaskTool || !taskSessionId) {
            return [];
        }
        if (!Array.isArray(childSessionMessages) || childSessionMessages.length === 0) {
            return [];
        }
        return buildTaskSummaryEntriesFromSession(childSessionMessages);
    }, [childSessionMessages, isTaskTool, taskSessionId]);

    const effectiveTimeEnd = isFinalized && typeof time?.end === 'number' && Number.isFinite(time.end) ? time.end : undefined;
    const isActive = !isFinalized && activeLatched;
    const suppressTaskLoading = shouldSuppressTaskLoading({
        isTaskTool,
        isFinalized,
        taskSessionId,
        childSessionStatus,
        parentSessionStatus,
        statusObservedAt,
        taskStartedAt: effectiveTimeStart,
        statusSnapshotAt,
    });
    const effectiveActive = (isActive && !suppressTaskLoading) || taskBackgroundRunning || shellBackgroundRunning;
    const taskBusy = Boolean(isTaskTool && effectiveActive && !isError);
    React.useEffect(() => {
        if (suppressTaskLoading) setActiveLatched(false);
    }, [suppressTaskLoading]);
    const shouldTreatAsFinalized = isFinalized;

    const taskSummaryEntries = React.useMemo<TaskToolSummaryEntry[]>(() => {
        if (childSessionTaskSummaryEntries.length > 0) {
            return childSessionTaskSummaryEntries;
        }
        return metadataTaskSummaryEntries;
    }, [childSessionTaskSummaryEntries, metadataTaskSummaryEntries]);
    const taskSummaryRenderSignature = React.useMemo(() => {
        return taskSummaryEntries.map(getTaskSummaryEntryRenderSignature).join('\u0000');
    }, [taskSummaryEntries]);
    const lastTaskSummaryRenderSignatureRef = React.useRef<string | null>(null);

    React.useEffect(() => {
        if (!isTaskTool) {
            lastTaskSummaryRenderSignatureRef.current = null;
            return;
        }

        const previous = lastTaskSummaryRenderSignatureRef.current;
        lastTaskSummaryRenderSignatureRef.current = taskSummaryRenderSignature;
        if (previous === null || previous === taskSummaryRenderSignature || taskSummaryEntries.length === 0) {
            return;
        }

        onContentChangeRef.current?.('structural');
    }, [isTaskTool, taskSummaryEntries.length, taskSummaryRenderSignature]);

    const diffStats = React.useMemo(() => {
        return (normalizedPartTool === 'edit' || normalizedPartTool === 'multiedit' || normalizedPartTool === 'apply_patch')
            ? parseDiffStats(metadata)
            : null;
    }, [metadata, normalizedPartTool]);
    const writeLineCount = React.useMemo(() => {
        return normalizedPartTool === 'write' ? parseWriteLineCount(input) : null;
    }, [input, normalizedPartTool]);
    const isMultiFileApplyPatch = normalizedPartTool === 'apply_patch' && Array.isArray(metadata?.files) && (metadata?.files as []).length > 1;
    const normalizedPart = normalizedPartTool !== part.tool ? ({ ...part, tool: normalizedPartTool } as ToolPartType) : part;
    const isBashDisplayTool = normalizedPartTool === 'bash';
    const shellCommand = isBashDisplayTool && typeof input?.command === 'string' ? input.command : '';
    const shellRawOutput = isBashDisplayTool && typeof stateWithData.output === 'string' ? stateWithData.output : '';
    const shellMetadataExitCode = isBashDisplayTool ? readMetadataExitCode(metadata) : null;
    const shouldParseShellOutput = isBashDisplayTool && (isExpanded || shellInspectorOpen);
    const parsedShellOutput = React.useMemo(
        () => (shouldParseShellOutput ? parseShellOutput(shellRawOutput, shellMetadataExitCode) : null),
        [shouldParseShellOutput, shellMetadataExitCode, shellRawOutput],
    );
    const handleOpenShellInspector = useEvent(() => {
        setShellInspectorOpen(true);
    });
    const descriptionPath = getToolDescriptionPath(normalizedPart, state, currentDirectory);
    const description = getToolDescription(normalizedPart, state, currentDirectory);
    const displayName = resolveToolDisplayName(normalizedPartTool || part.tool, t);
    const childTaskSessionInDirectory = useSession(isTaskTool ? taskSessionId : undefined, currentDirectory);
    const childTaskSessionLive = useSession(isTaskTool ? taskSessionId : undefined);
    const childTaskSession = childTaskSessionInDirectory ?? childTaskSessionLive;
    // Task 工具：用子 Agent 昵称替换通用 “Agent Task” 文案
    const taskAgentName = isTaskTool
        ? resolveTaskAgentName(input, metadata, partMetadata, childTaskSession)
        : undefined;
    const taskRowChrome = resolveTaskRowChrome({
        isTaskTool,
        isFinalized,
        taskSessionId,
        taskAgentName,
        displayName,
        delegatingLabel: t('chat.assistantStatus.delegatingTask'),
        formatName: formatAgentDisplayName,
    });
    const isDelegatingTask = isTaskTool && taskRowChrome.isDelegating;
    const taskTitle = taskRowChrome.title;
    const parentSessionID = typeof part.sessionID === 'string' ? part.sessionID.trim() : '';
    const taskDiagnosticsFacts = React.useMemo((): TaskDiagnosticsFacts | null => {
        if (!isTaskTool || !parentSessionID) return null;
        const childSessionID = typeof taskSessionId === 'string' && taskSessionId.trim().length > 0
            ? taskSessionId.trim()
            : undefined;
        const partID = typeof part.id === 'string' && part.id.trim().length > 0 ? part.id.trim() : undefined;
        const resolvedMessageID = typeof part.messageID === 'string' && part.messageID.trim().length > 0
            ? part.messageID.trim()
            : (typeof messageId === 'string' && messageId.trim().length > 0 ? messageId.trim() : undefined);
        return {
            sessionID: parentSessionID,
            ...(partID ? { partID } : {}),
            ...(resolvedMessageID ? { messageID: resolvedMessageID } : {}),
            ...(currentDirectory ? { directory: currentDirectory } : {}),
            directoryPresent: Boolean(currentDirectory),
            childSessionPresent: Boolean(childSessionID),
            ...(childSessionID ? { childSessionID } : {}),
            ...(status ? { toolStatus: status } : {}),
            finalized: isFinalized,
            backgroundRunning: taskBackgroundRunning,
            effectiveActive,
            suppressLoading: suppressTaskLoading,
            delegating: isDelegatingTask,
            childStatus: diagnosticsSessionStatusType(childSessionStatus),
            parentStatus: diagnosticsSessionStatusType(parentSessionStatus),
            idleConfirmed: childSessionStatus?.type === 'idle',
            navigateCapability: sessionSurface.capabilities.navigateNestedSession,
            surfaceKind: sessionSurface.kind,
            ...(typeof effectiveTimeStart === 'number' ? { taskStartedAt: effectiveTimeStart } : {}),
            ...(typeof statusObservedAt === 'number' ? { statusObservedAt } : {}),
            ...(typeof statusSnapshotAt === 'number' ? { statusSnapshotAt } : {}),
        };
    }, [
        childSessionStatus,
        currentDirectory,
        effectiveActive,
        effectiveTimeStart,
        isDelegatingTask,
        isFinalized,
        isTaskTool,
        messageId,
        parentSessionID,
        parentSessionStatus,
        part.id,
        part.messageID,
        sessionSurface.capabilities.navigateNestedSession,
        sessionSurface.kind,
        status,
        statusObservedAt,
        statusSnapshotAt,
        suppressTaskLoading,
        taskBackgroundRunning,
        taskSessionId,
    ]);
    const taskDiagnosticsSignature = taskDiagnosticsFacts
        ? taskRowDiagnosticsSignature(taskDiagnosticsFacts)
        : '';
    const taskDiagnosticsFactsRef = React.useRef(taskDiagnosticsFacts);
    taskDiagnosticsFactsRef.current = taskDiagnosticsFacts;
    React.useEffect(() => {
        const facts = taskDiagnosticsFactsRef.current;
        if (!facts || !taskDiagnosticsSignature) return;
        recordTaskRowDiagnostics(facts);
    }, [taskDiagnosticsSignature]);
    const recordTaskOpenAttempt = useEvent((opened: boolean, clickSource: TaskClickSource) => {
        const facts = taskDiagnosticsFactsRef.current;
        if (!facts) return;
        recordTaskClickDiagnostics({ ...facts, opened, clickSource });
    });
    // 委派中的任务行：root 层暴露 data 属性，供测试与诊断用，不影响渲染
    const delegatingDataAttr = isDelegatingTask ? { 'data-delegating': 'true' } : undefined;
    
    // Tool title/description — shown inline as context
    const justificationText = React.useMemo(() => {
        if (normalizedPartTool === 'bash') {
            return null;
        }
        if (normalizedPartTool === 'apply_patch') {
            return null;
        }
        if (normalizedPartTool === 'lsp') {
            return null;
        }
        if (
            descriptionPath
            && (normalizedPartTool === 'apply_patch' || normalizedPartTool === 'edit' || normalizedPartTool === 'multiedit' || normalizedPartTool === 'write')
        ) {
            return null;
        }
        const title = (stateWithData as { title?: string }).title;
        if (typeof title === 'string' && title.trim().length > 0) {
            return title;
        }
        const inputDesc = input?.description;
        if (typeof inputDesc === 'string' && inputDesc.trim().length > 0) {
            return inputDesc;
        }
        return null;
    }, [descriptionPath, normalizedPartTool, stateWithData, input]);
    const runtime = React.useContext(RuntimeAPIContext);
    const pendingOpenTaskSessionRef = React.useRef(false);

    /** 打开子 Agent 会话（context panel / 移动端切会话）；成功返回 true */
    const openTaskSession = useEvent((sessionIdOverride?: string): boolean => {
        const sessionId = sessionIdOverride ?? taskSessionId;
        if (!sessionId || !currentDirectory) {
            return false;
        }
        pendingOpenTaskSessionRef.current = false;
        return navigateNestedSession(sessionSurface, sessionId, currentDirectory, () => {
            if (pushPhoneNestedSession({ sessionId, directory: currentDirectory })) {
                return;
            }
            if (isMobile || runtime?.runtime.isVSCode) {
                setCurrentSession(sessionId, currentDirectory);
                return;
            }
            openContextPanelTab(currentDirectory, {
                mode: 'chat',
                dedupeKey: `session:${sessionId}`,
                label: taskTitle,
                readOnly: true,
            });
        });
    });

    // loading 时点了但 id 尚未到位：等 sessionId 一到就打开
    React.useEffect(() => {
        if (!pendingOpenTaskSessionRef.current || !taskSessionId) {
            return;
        }
        recordTaskOpenAttempt(openTaskSession(taskSessionId), 'queued-effect');
    }, [taskSessionId]);

    const handleMainClick = (e: { stopPropagation: () => void }) => {
        // Task：整行始终打开子会话（含 loading）；详情展开只走图标位箭头
        if (isTaskTool) {
            e.stopPropagation();
            const canNavigate = sessionSurface.capabilities.navigateNestedSession;
            const opened = canNavigate ? openTaskSession() : false;
            recordTaskOpenAttempt(opened, 'row');
            if (canNavigate && !opened) {
                // 子会话 id 还在路上：记下意图，id 到达后自动打开
                pendingOpenTaskSessionRef.current = true;
            }
            return;
        }

        if (isFileNavTool && !currentDirectory) {
            return;
        }

        let filePath: unknown;
        let targetLine: number | undefined;
        let toolDiff: string | undefined;
        if (normalizedPartTool === 'edit' || normalizedPartTool === 'multiedit' || normalizedPartTool === 'apply_patch') {
            filePath = getPrimaryToolPath(normalizedPartTool, input, metadata);
            targetLine = getFirstChangedLineFromMetadata(
                normalizedPartTool,
                metadata,
                typeof filePath === 'string' ? filePath : undefined,
            );
            if (typeof filePath === 'string') {
                toolDiff = getPrimaryDiffFromMetadata(normalizedPartTool, metadata, filePath);
            }
        } else if (['write', 'create', 'file_write'].includes(normalizedPartTool)) {
            filePath = input?.filePath || input?.file_path || input?.path || metadata?.filePath || metadata?.file_path || metadata?.path;
            targetLine = 1;
            if (typeof filePath === 'string' && typeof input?.content === 'string') {
                toolDiff = buildWritePreviewPatch(filePath, input.content);
            }
        } else if (normalizedPartTool === 'lsp') {
            filePath = input?.filePath || input?.file_path || input?.path;
            const line = input?.line;
            targetLine = typeof line === 'number' && Number.isFinite(line) ? Math.trunc(line) : undefined;
        }

        if (typeof filePath === 'string') {
            e.stopPropagation();
            const absolutePath = toAbsoluteFilePath(currentDirectory, filePath) || (
                filePath.startsWith('/')
                    ? filePath
                    : (currentDirectory.endsWith('/') ? currentDirectory + filePath : `${currentDirectory}/${filePath}`)
            );

            if (isFileNavTool) {
                const relativePath = getRelativePath(absolutePath, currentDirectory);
                const insideWorkspace = isFilePathWithinDirectory(absolutePath, currentDirectory);
                // /tmp 这类工作区外路径没有相对路径；更改视图用绝对路径寻址。
                const navigationPath = insideWorkspace ? relativePath : absolutePath;
                const selectedToolDiffs = toolDiff
                    ? getToolNavigationDiffEntries(
                        normalizedPartTool,
                        metadata,
                        toolDiff,
                        navigationPath,
                        (path) => getRelativePath(path, currentDirectory),
                    )
                    : [];
                // 单文件补丁按点击目标寻址。工作区外文件同样改写成绝对路径，
                // 避免 metadata 里的另一套路径让更改视图找不到该文件。
                const toolPatches = (isWriteLikeNavTool(normalizedPartTool)
                    || !insideWorkspace)
                    && selectedToolDiffs.length === 1
                    && selectedToolDiffs[0]
                    ? [{ path: navigationPath, patch: selectedToolDiffs[0].patch }]
                    : selectedToolDiffs.map((entry) => ({ path: entry.title, patch: entry.patch }));

                if (!hostScope && runtime?.runtime.isVSCode && runtime.editor && toolDiff) {
                    const label = `${navigationPath} (changes)`;
                    void runtime.editor.openDiff('', absolutePath, label, { line: targetLine, patch: toolDiff });
                    return;
                }

                // 补丁在会话里，不读磁盘。工作区外的 /tmp 编辑也能打开更改。
                // 没有补丁时，工作区外仍走下面的文件打开。
                if (toolPatches.length > 0 || insideWorkspace) {
                    if (mobileActions) {
                        if (toolPatches.length > 0) {
                            mobileActions.openToolDiff({
                                diffPath: navigationPath,
                                patches: toolPatches,
                                targetLine,
                            });
                        } else if (normalizedPartTool === 'apply_patch') {
                            mobileActions.openTurnDiff(messageId, sessionSurface.sessionId);
                        } else {
                            mobileActions.openChanges({ diffPath: relativePath, staged: false, targetLine });
                        }
                    } else if (isMobile && toolPatches.length === 0) {
                        navigateToDiff(relativePath, false, isWriteLikeNavTool(normalizedPartTool) ? 'working' : 'turn', targetLine);
                    } else if (toolPatches.length > 0) {
                        openContextToolDiff(
                            hostScope?.key ?? currentDirectory,
                            navigationPath,
                            toolPatches,
                            targetLine,
                            messageId,
                            sessionSurface.sessionId,
                        );
                    } else {
                        openContextDiff(hostScope?.key ?? currentDirectory, relativePath, false, isWriteLikeNavTool(normalizedPartTool) ? 'working' : 'turn', targetLine, messageId, sessionSurface.sessionId);
                    }
                    return;
                }

                if (!hostScope && runtime?.editor) {
                    void runtime.editor.openFile(absolutePath, targetLine);
                    return;
                }

                const openInContext = () => {
                    const uiStore = useUIStore.getState();
                    const contextDirectory = hostScope?.key ?? getDirectoryForFilePath(currentDirectory, absolutePath);
                    if (typeof targetLine === 'number' && Number.isFinite(targetLine)) {
                        uiStore.openContextFileAtLine(contextDirectory, absolutePath, Math.max(1, Math.trunc(targetLine)), 1);
                        return;
                    }
                    uiStore.openContextFile(contextDirectory, absolutePath);
                };

                if (hostScope) openInContext();
                else void ensureOutsideFileGrantForDesktop(absolutePath, currentDirectory).then(openInContext);
                return;
            }

            if (normalizedPartTool === 'lsp') {
                if (!hostScope && runtime?.editor) {
                    void runtime.editor.openFile(absolutePath, targetLine);
                    return;
                }

                const openInContext = () => {
                    const uiStore = useUIStore.getState();
                    const contextDirectory = hostScope?.key ?? getDirectoryForFilePath(currentDirectory, absolutePath);
                    if (typeof targetLine === 'number' && Number.isFinite(targetLine)) {
                        uiStore.openContextFileAtLine(contextDirectory, absolutePath, Math.max(1, Math.trunc(targetLine)), 1);
                        return;
                    }
                    uiStore.openContextFile(contextDirectory, absolutePath);
                };

                if (!hostScope && !isFilePathWithinDirectory(absolutePath, currentDirectory)) {
                    void ensureOutsideFileGrantForDesktop(absolutePath, currentDirectory).then(openInContext);
                    return;
                }
                openInContext();
                return;
            }

            if (!hostScope && runtime?.editor) {
                if (runtime.runtime.isVSCode && toolDiff && (part.tool === 'edit' || part.tool === 'multiedit' || part.tool === 'apply_patch')) {
                    const label = `${getRelativePath(absolutePath, currentDirectory)} (changes)`;
                    void runtime.editor.openDiff('', absolutePath, label, { line: targetLine, patch: toolDiff });
                    return;
                }
                runtime.editor.openFile(absolutePath, targetLine);
                return;
            }
        }

        if (normalizedPartTool === 'apply_patch' && mobileActions) {
            e.stopPropagation();
            mobileActions.openTurnDiff(messageId, sessionSurface.sessionId);
            return;
        }

        if (normalizedPartTool === 'apply_patch' && currentDirectory && !mobileActions && !isMobile && !runtime?.runtime.isVSCode) {
            e.stopPropagation();
            openContextPanelTab(hostScope?.key ?? currentDirectory, {
                mode: 'diff',
                diffScope: 'turn',
                diffTurnMessageId: messageId,
                diffSessionId: sessionSurface.sessionId,
            });
            return;
        }

        if (!isFileNavTool) {
            onToggle(part.id);
        }
    };

    const handleMainKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'Enter' && event.key !== ' ') {
            return;
        }
        event.preventDefault();
        handleMainClick(event);
    };

    const iconStyle = !isTaskTool && isError ? TOOL_ERROR_ICON_STYLE : TOOL_NORMAL_ICON_STYLE;
    const titleStyle = !isTaskTool && isError ? TOOL_ERROR_TITLE_STYLE : TOOL_NORMAL_TITLE_STYLE;
    // Expanded bodies render synchronously with `isExpanded`. A deferred mount
    // (double rAF + startTransition) painted an empty fold for a frame whenever
    // `isExpanded` dipped false, and default-open rows must report their real
    // height to the virtualizer on the first paint, not a frame later.
    const shouldRenderTaskSummary = isTaskTool
        && showSubagentTaskDetails
        && (taskSummaryEntries.length > 0 || effectiveActive || shouldTreatAsFinalized || !!taskSessionId);
    const shouldRenderExpandedContent = !isTaskTool && !isFileNavTool && isExpanded;

    if (!shouldTreatAsFinalized && !isActive && !isTaskTool) {
        return null;
    }

    return (
        <div>
            {}
            <div
                className={cn(
                'group/tool flex gap-1.5 cursor-pointer',
                TOOL_ROW_INTERACTIVE_CHROME_CLASS,
                // Task 干活中也要有明确 hover 洗底（与其它工具行一致）
                isTaskTool && 'hover:!bg-[color-mix(in_srgb,var(--surface-foreground)_6%,transparent)]',
                isMultiFileApplyPatch ? 'flex-wrap items-start' : 'items-center'
            )}
                // Full-width tool / subagent rows use soft press (default); never compact.
                data-mobile-press-feedback="soft"
                {...delegatingDataAttr}
                onClick={handleMainClick}
                onKeyDown={handleMainKeyDown}
                role="button"
                tabIndex={0}
            >
                <div className={cn('flex gap-1.5', isMultiFileApplyPatch ? 'w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5' : 'items-center flex-shrink-0')}>
                    {}
                    <div className={cn('relative flex-shrink-0', isMobile ? 'size-4' : 'size-3.5')}>
                        <div
                            className="absolute inset-0 flex items-center justify-center"
                            style={isTaskTool && taskRowChrome.showAvatar ? undefined : iconStyle}
                        >
                            {isTaskTool && taskRowChrome.showAvatar ? (
                                <AgentAvatar
                                    // 同一 Agent 在工具行、活动摘要和状态列使用相同的名字种子。
                                    name={taskSessionId || part.id}
                                    size={14}
                                    label={taskTitle}
                                />
                            ) : effectiveActive ? (
                                <LatticeOrb
                                    isMobile={isMobile}
                                    className="text-[var(--tools-icon)]"
                                    label={t('chat.assistantStatus.usingTool', { tool: taskTitle })}
                                />
                            ) : todoProgress ? (
                                <TodoProgressMark
                                    done={todoProgress.done}
                                    total={todoProgress.total}
                                    className="size-3.5 text-current"
                                />
                            ) : (
                                getToolIcon(normalizedPartTool || part.tool)
                            )}
                        </div>
                    </div>
                    {isMultiFileApplyPatch ? (
                        <>
                            <span
                                className={cn(TOOL_ROW_TITLE_CLASS, 'flex-shrink-0')}
                                style={titleStyle}
                                title={displayName}
                            >
                                {displayName}
                            </span>
                            {getMultiFileDescription(metadata, animateTailText, showToolFileIcons)}
                        </>
                    ) : (
                        <>
                            {taskBusy ? (
                                <span
                                    className={cn(TOOL_ROW_TITLE_CLASS, 'shrink-0 whitespace-nowrap animate-text-shimmer')}
                                    style={{
                                        color: 'var(--tools-title)',
                                        ['--yuri-text-shimmer-base' as string]: 'var(--tools-title)',
                                    }}
                                    title={taskTitle}
                                >
                                    {taskTitle}
                                </span>
                            ) : (
                                <span
                                    className={cn(TOOL_ROW_TITLE_CLASS, 'shrink-0 whitespace-nowrap')}
                                    style={titleStyle}
                                    title={taskTitle}
                                >
                                    {taskTitle}
                                </span>
                            )}
                            {(normalizedPartTool === 'bash' || isShellTool) && typeof effectiveTimeStart === 'number'
                                && (!isFinalized || typeof effectiveTimeEnd === 'number' || shellBackgroundRunning) ? (
                                <span className={cn('flex-shrink-0 tabular-nums text-muted-foreground/80', TOOL_ROW_DESCRIPTION_CLASS)}>
                                    <LiveDuration
                                        start={effectiveTimeStart}
                                        end={typeof effectiveTimeEnd === 'number' && !shellBackgroundRunning ? effectiveTimeEnd : undefined}
                                        active={Boolean(effectiveActive && (!effectiveTimeEnd || shellBackgroundRunning))}
                                    />
                                </span>
                            ) : null}
                        </>
                    )}
                </div>

                {!isMultiFileApplyPatch && (
                    <div className={cn('flex items-center gap-1 flex-1 min-w-0', TOOL_ROW_DESCRIPTION_CLASS)} style={{ color: 'var(--tools-description)' }}>
                        <div className="flex items-center gap-1 flex-1 min-w-0">
                            {justificationText && (
                                <span
                                    className={cn(
                                        'min-w-0 truncate',
                                        TOOL_ROW_DESCRIPTION_CLASS,
                                        taskBusy && 'animate-text-shimmer',
                                    )}
                                    style={
                                        taskBusy
                                            ? {
                                                // Same sweep as WorkingPlaceholder / thinking labels.
                                                ['--yuri-text-shimmer-base' as string]: 'var(--surface-muted-foreground)',
                                            }
                                            : { color: 'var(--tools-description)', opacity: 0.8 }
                                    }
                                    title={justificationText}
                                >
                                    {justificationText}
                                </span>
                            )}
                            {!justificationText && normalizedPartTool === 'lsp' && descriptionPath ? (
                                renderAnimatedPathWithIcon(descriptionPath, animateTailText, false, showToolFileIcons)
                            ) : null}
                            {!justificationText && normalizedPartTool !== 'lsp' && description && (
                                descriptionPath && description === descriptionPath ? (
                                    renderAnimatedPathWithIcon(descriptionPath, animateTailText, false, showToolFileIcons)
                                ) : (
                                    <Text
                                        variant={animateTailText ? 'generate-effect' : 'static'}
                                        className={cn('min-w-0 truncate', TOOL_ROW_DESCRIPTION_CLASS)}
                                        style={{ color: 'var(--tools-description)' }}
                                        title={description}
                                    >
                                        {description}
                                    </Text>
                                )
                            )}
                            {diffStats && (
                                <span className="flex-shrink-0 inline-flex items-center gap-0 typography-meta">
                                    <span style={{ color: 'var(--status-success)' }}>+{diffStats.added}</span>
                                    <span style={{ color: 'var(--tools-description)' }}>/</span>
                                    <span style={{ color: 'var(--status-error)' }}>-{diffStats.removed}</span>
                                </span>
                            )}
                            {writeLineCount && (
                                <span className="flex-shrink-0 inline-flex items-center gap-0 typography-meta">
                                    <span style={{ color: 'var(--status-success)' }}>+{writeLineCount}</span>
                                </span>
                            )}
                            {todoProgress && (
                                <TodoCount done={todoProgress.done} total={todoProgress.total} className="typography-meta" />
                            )}
                        </div>
                    </div>
                )}
                {isBlockingForeground ? (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                disabled={backgroundMovePending}
                                className="shrink-0 text-muted-foreground hover:text-foreground"
                                data-component="session-background-move"
                                aria-label={backgroundMovePending
                                    ? t('chat.sessionBackground.moving')
                                    : t('chat.sessionBackground.moveRunning')}
                                aria-busy={backgroundMovePending}
                                onKeyDown={(event) => event.stopPropagation()}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    void handleMoveToBackground();
                                }}
                            >
                                <Icon
                                    name={backgroundMovePending ? 'loader-4' : 'picture-in-picture-2'}
                                    className={cn('size-3.5', backgroundMovePending && 'animate-spin')}
                                />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top">
                            {backgroundMovePending
                                ? t('chat.sessionBackground.moving')
                                : t('chat.sessionBackground.moveRunning')}
                        </TooltipContent>
                    </Tooltip>
                ) : null}
                {!isFileNavTool && (!isTaskTool || showSubagentTaskDetails) ? (
                    <span
                        className="ml-auto inline-flex size-3.5 flex-shrink-0 items-center justify-center text-muted-foreground opacity-70"
                        onClick={isTaskTool ? (event) => {
                            event.stopPropagation();
                            onToggle(part.id);
                        } : undefined}
                    >
                        <Icon name={isExpanded ? 'arrow-down-s' : 'arrow-right-s'} className="size-3.5" />
                    </span>
                ) : null}
            </div>

            {}
            {shouldRenderTaskSummary ? (
                <TaskToolSummary
                    entries={taskSummaryEntries}
                    isExpanded={isExpanded}
                    isMobile={isMobile}
                    output={taskOutputString}
                    sessionId={taskSessionId}
                    onShowPopup={onShowPopup}
                    input={input}
                    animateTailText={animateTailText}
                    isActive={effectiveActive}
                />
            ) : null}

            {!isTaskTool && !isFileNavTool && isExpanded ? (
                <div
                    ref={expandedContentRef}
                    aria-hidden={false}
                    style={{
                        height: 'auto',
                        overflow: 'visible',
                        overflowAnchor: 'none',
                    }}
                >
                    {shouldRenderExpandedContent ? (
                        <div
                            className={isTodoTool ? 'relative ml-0.5 pl-1.5' : TOOL_EXPANDED_TIMELINE_CLASS_NAME}
                        >
                            <span
                                aria-hidden="true"
                                className="pointer-events-none absolute left-0 top-px bottom-0 w-px opacity-40"
                                style={{ backgroundColor: 'var(--tools-border)' }}
                            />
                            <ToolExpandedContent
                                part={normalizedPart}
                                state={state}
                                currentDirectory={currentDirectory}
                                isExpanded={isExpanded}
                                isMobile={isMobile}
                                onShowPopup={onShowPopup}
                                parsedShell={parsedShellOutput}
                                shellCommand={shellCommand}
                                shellInspectorOpen={shellInspectorOpen}
                                onOpenShellInspector={handleOpenShellInspector}
                            />
                        </div>
                    ) : null}
                </div>
            ) : null}

            {isBashDisplayTool && parsedShellOutput ? (
                <ShellOutputInspector
                    open={shellInspectorOpen}
                    onOpenChange={setShellInspectorOpen}
                    isMobile={isMobile}
                    title={description || displayName}
                    command={shellCommand}
                    parsed={parsedShellOutput}
                    durationLabel={
                        typeof effectiveTimeStart === 'number'
                        && (!isFinalized || typeof effectiveTimeEnd === 'number' || shellBackgroundRunning) ? (
                            <LiveDuration
                                start={effectiveTimeStart}
                                end={typeof effectiveTimeEnd === 'number' && !shellBackgroundRunning ? effectiveTimeEnd : undefined}
                                active={Boolean(effectiveActive && (!effectiveTimeEnd || shellBackgroundRunning))}
                            />
                        ) : undefined
                    }
                />
            ) : null}
        </div>
    );
};

class ToolPartErrorBoundary extends React.Component<{
    children: React.ReactNode;
    displayName: string;
    errorLabel: string;
    resetKey: unknown;
    toolName: string;
}, { hasError: boolean; error?: Error }> {
    state: { hasError: boolean; error?: Error } = { hasError: false };

    static getDerivedStateFromError(error: Error): { hasError: boolean; error: Error } {
        return { hasError: true, error };
    }

    componentDidUpdate(prevProps: { resetKey: unknown }) {
        if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
            this.setState({ hasError: false, error: undefined });
        }
    }

    componentDidCatch(error: Error) {
        if (process.env.NODE_ENV === 'development') {
            console.warn('Tool part failed to render; showing safe fallback.', error);
        }
    }

    render() {
        if (!this.state.hasError) {
            return this.props.children;
        }

        const message = this.state.error?.message;
        return (
            <div className={cn('flex items-center gap-1.5 min-w-0', TOOL_ROW_CHIP_CLASS)}>
                <div className="h-3.5 w-3.5 flex-shrink-0" style={TOOL_ERROR_ICON_STYLE}>
                    {getToolIcon(this.props.toolName)}
                </div>
                <span className={cn(TOOL_ROW_TITLE_CLASS, 'flex-shrink-0')} style={TOOL_ERROR_TITLE_STYLE}>
                    {this.props.displayName}
                </span>
                {message ? (
                    <span className={cn(TOOL_ROW_DESCRIPTION_CLASS, 'min-w-0 truncate')} style={{ color: 'var(--tools-description)' }} title={message}>
                        {this.props.errorLabel}: {message}
                    </span>
                ) : null}
            </div>
        );
    }
}

const ToolPart: React.FC<ToolPartProps> = (props) => {
    const { t } = useI18n();
    const deferHydration = useDeferredToolHydration();
    const toolName = normalizeToolName(props.part.tool) || 'tool';
    const displayName = resolveToolDisplayName(toolName, t);
    const [isHydrated, setIsHydrated] = React.useState(() => (
        !deferHydration || hydratedHistoricalToolIds.get(props.part.id) === true
    ));

    React.useEffect(() => {
        if (!deferHydration || isHydrated) {
            return;
        }
        return scheduleAfterPaintTask(() => {
            hydratedHistoricalToolIds.set(props.part.id, true, props.part.id.length * 2 + 8);
            React.startTransition(() => {
                setIsHydrated(true);
            });
        });
    }, [deferHydration, isHydrated, props.part.id]);

    if (!isHydrated) {
        return (
            <div className={cn('flex min-w-0 items-center gap-2', TOOL_ROW_CHIP_CLASS)}>
                <span className="h-3.5 w-3.5 shrink-0 rounded bg-muted/50" aria-hidden="true" />
                <span className={cn(TOOL_ROW_TITLE_CLASS, 'shrink-0 text-muted-foreground')}>
                    {displayName}
                </span>
                <span className="h-3 w-24 min-w-0 rounded bg-muted/40" aria-hidden="true" />
            </div>
        );
    }

    return (
        <ToolPartErrorBoundary
            displayName={displayName}
            errorLabel={t('chat.toolPart.error')}
            resetKey={props.part}
            toolName={toolName}
        >
            <ToolPartContent {...props} />
        </ToolPartErrorBoundary>
    );
};

export default React.memo(ToolPart, (prev, next) => {
    return areRenderRelevantPartsEqual([prev.part], [next.part])
        && prev.messageId === next.messageId
        && prev.isExpanded === next.isExpanded
        && prev.isMobile === next.isMobile
        && prev.alwaysShowActions === next.alwaysShowActions
        && prev.onContentChange === next.onContentChange
        && prev.onShowPopup === next.onShowPopup
        && prev.animateTailText === next.animateTailText;
});
