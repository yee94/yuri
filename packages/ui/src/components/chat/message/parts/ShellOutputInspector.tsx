import React from 'react';
import { useEvent } from '@reactuses/core';
import { WorkerHighlightedCode } from '@/components/code/WorkerHighlightedCode';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { MobileResizableSheet } from '@/components/ui/MobileResizableSheet';
import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
    isShellErrorContextLine,
    isShellErrorLine,
    type ParsedShellOutput,
    type ShellMixedSegment,
} from './shellOutputModel';

type InspectorViewMode = 'fields' | 'tree' | 'events' | 'raw' | 'log';

export const ShellExitBadge: React.FC<{
    code: number | null;
    showZero?: boolean;
    className?: string;
}> = ({ code, showZero = false, className }) => {
    const { t } = useI18n();
    if (code === null || (code === 0 && !showZero)) {
        return null;
    }

    const isSuccess = code === 0;
    return (
        <span
            data-shell-exit-badge={String(code)}
            aria-label={t('chat.toolPart.shell.exitCodeAria', { code })}
            className={cn(
                'inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-px font-mono text-[11px] font-medium leading-4 tabular-nums',
                className,
            )}
            style={
                isSuccess
                    ? {
                        backgroundColor: 'var(--status-success-background)',
                        color: 'var(--status-success)',
                    }
                    : {
                        backgroundColor: 'var(--status-error-background)',
                        color: 'var(--status-error)',
                    }
            }
        >
            {!isSuccess ? <Icon name="alert" className="size-3 shrink-0" /> : null}
            <span>{t('chat.toolPart.shell.exitCode', { code })}</span>
        </span>
    );
};

const formatValueForCopy = (value: unknown): string => {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value, null, 2) ?? String(value);
    } catch {
        return String(value);
    }
};

const matchesQuery = (text: string, normalizedQuery: string): boolean => {
    if (!normalizedQuery) return false;
    return text.toLowerCase().includes(normalizedQuery);
};

const jsonValueMatchesQuery = (value: unknown, normalizedQuery: string): boolean => {
    if (!normalizedQuery) return true;
    if (value === null || value === undefined) {
        return 'null'.includes(normalizedQuery);
    }
    if (typeof value !== 'object') {
        return String(value).toLowerCase().includes(normalizedQuery);
    }
    if (Array.isArray(value)) {
        return value.some((item) => jsonValueMatchesQuery(item, normalizedQuery));
    }
    return Object.entries(value as Record<string, unknown>).some(
        ([key, child]) => key.toLowerCase().includes(normalizedQuery) || jsonValueMatchesQuery(child, normalizedQuery),
    );
};

const JsonTreeNode: React.FC<{
    path: string;
    keyName?: string;
    value: unknown;
    depth: number;
    normalizedQuery: string;
    expandedPaths: Record<string, boolean>;
    onTogglePath: (path: string, currentlyExpanded: boolean) => void;
    onCopyValue: (value: unknown) => void;
}> = ({
    path,
    keyName,
    value,
    depth,
    normalizedQuery,
    expandedPaths,
    onTogglePath,
    onCopyValue,
}) => {
    const { t } = useI18n();
    const isObject = value !== null && typeof value === 'object';
    const isArray = Array.isArray(value);

    const renderPrimitive = (primitive: unknown) => {
        if (typeof primitive === 'string') {
            const hit = matchesQuery(primitive, normalizedQuery);
            return (
                <span
                    className="rounded-xs px-0.5"
                    style={{
                        color: 'var(--syntax-string)',
                        backgroundColor: hit ? 'var(--chat-findMatch, var(--status-warning-background))' : undefined,
                    }}
                >
                    &quot;{primitive}&quot;
                </span>
            );
        }
        if (typeof primitive === 'number') {
            const text = String(primitive);
            const hit = matchesQuery(text, normalizedQuery);
            return (
                <span
                    className="rounded-xs px-0.5"
                    style={{
                        color: 'var(--syntax-number)',
                        backgroundColor: hit ? 'var(--chat-findMatch, var(--status-warning-background))' : undefined,
                    }}
                >
                    {text}
                </span>
            );
        }
        if (typeof primitive === 'boolean') {
            const text = String(primitive);
            const hit = matchesQuery(text, normalizedQuery);
            return (
                <span
                    className="rounded-xs px-0.5"
                    style={{
                        color: 'var(--syntax-boolean)',
                        backgroundColor: hit ? 'var(--chat-findMatch, var(--status-warning-background))' : undefined,
                    }}
                >
                    {text}
                </span>
            );
        }
        return <span style={{ color: 'var(--syntax-null)' }}>null</span>;
    };

    if (!isObject) {
        const keyHit = keyName !== undefined && matchesQuery(keyName, normalizedQuery);
        return (
            <div
                className="group/node flex items-start gap-1.5 rounded px-1 py-0.5 hover:bg-interactive-hover"
                style={{ paddingLeft: `${depth * 14 + 4}px` }}
            >
                {keyName !== undefined ? (
                    <span
                        className="shrink-0 rounded-xs px-0.5"
                        style={{
                            color: 'var(--syntax-variable-property)',
                            backgroundColor: keyHit ? 'var(--chat-findMatch, var(--status-warning-background))' : undefined,
                        }}
                    >
                        {keyName}
                        <span className="text-muted-foreground">:</span>
                    </span>
                ) : null}
                <span className="min-w-0 flex-1 break-all">{renderPrimitive(value)}</span>
                <Button
                    variant="ghost"
                    size="xs"
                    className="h-5 shrink-0 px-1 opacity-100 sm:opacity-0 sm:group-hover/node:opacity-100 sm:focus-visible:opacity-100 text-muted-foreground"
                    onClick={() => onCopyValue(value)}
                    aria-label={t('chat.toolPart.shell.copyValue')}
                    title={t('chat.toolPart.shell.copyValue')}
                >
                    <Icon name="file-copy" className="size-3" />
                </Button>
            </div>
        );
    }

    const entries = isArray
        ? (value as unknown[]).map((item, idx) => [String(idx), item] as const)
        : Object.entries(value as Record<string, unknown>);

    const explicitState = expandedPaths[path];
    const hasChildMatch = Boolean(normalizedQuery) && jsonValueMatchesQuery(value, normalizedQuery);
    const expanded = explicitState !== undefined ? explicitState : (depth < 1 || hasChildMatch);

    const previewSummary = isArray
        ? `[ ${entries.length === 1
            ? t('chat.toolPart.shell.arraySummarySingle', { count: 1 })
            : t('chat.toolPart.shell.arraySummaryPlural', { count: entries.length })} ]`
        : `{ ${entries.slice(0, 3).map(([k]) => k).join(', ')}${entries.length > 3 ? ', …' : ''} }`;

    const keyHit = keyName !== undefined && matchesQuery(keyName, normalizedQuery);

    return (
        <div>
            <button
                type="button"
                onClick={() => onTogglePath(path, expanded)}
                aria-expanded={expanded}
                className="flex w-full items-center gap-1 rounded px-1 py-0.5 text-left hover:bg-interactive-hover"
                style={{ paddingLeft: `${depth * 14}px` }}
            >
                <Icon
                    name={expanded ? 'arrow-down-s' : 'arrow-right-s'}
                    className="size-3 shrink-0 text-muted-foreground"
                />
                {keyName !== undefined ? (
                    <span
                        className="shrink-0 rounded-xs px-0.5"
                        style={{
                            color: 'var(--syntax-variable-property)',
                            backgroundColor: keyHit ? 'var(--chat-findMatch, var(--status-warning-background))' : undefined,
                        }}
                    >
                        {keyName}
                        <span className="text-muted-foreground">:</span>
                    </span>
                ) : null}
                <span className="truncate text-[11px] text-muted-foreground">
                    {expanded ? (isArray ? `[ (${entries.length})` : '{') : previewSummary}
                </span>
            </button>
            {expanded ? (
                <div>
                    {entries.map(([childKey, childValue]) => (
                        <JsonTreeNode
                            key={childKey}
                            path={isArray ? `${path}[${childKey}]` : `${path}.${childKey}`}
                            keyName={isArray ? `[${childKey}]` : childKey}
                            value={childValue}
                            depth={depth + 1}
                            normalizedQuery={normalizedQuery}
                            expandedPaths={expandedPaths}
                            onTogglePath={onTogglePath}
                            onCopyValue={onCopyValue}
                        />
                    ))}
                    <div
                        className="text-[11px] text-muted-foreground"
                        style={{ paddingLeft: `${depth * 14 + 16}px` }}
                    >
                        {isArray ? ']' : '}'}
                    </div>
                </div>
            ) : null}
        </div>
    );
};

const FlatJsonFieldsView: React.FC<{
    data: Record<string, unknown>;
    normalizedQuery: string;
    onCopyValue: (value: unknown) => void;
}> = ({ data, normalizedQuery, onCopyValue }) => {
    const { t } = useI18n();
    const entries = React.useMemo(() => {
        const all = Object.entries(data);
        if (!normalizedQuery) return all;
        return all.filter(
            ([key, val]) => matchesQuery(key, normalizedQuery) || matchesQuery(String(val), normalizedQuery),
        );
    }, [data, normalizedQuery]);

    if (entries.length === 0) {
        return (
            <div className="py-6 text-center typography-meta text-muted-foreground">
                {t('chat.toolPart.shell.noMatches')}
            </div>
        );
    }

    const renderSemanticValue = (key: string, val: unknown) => {
        const str = val === null ? 'null' : String(val);
        const lowerKey = key.toLowerCase();
        if ((lowerKey === 'state' || lowerKey === 'status') && typeof val === 'string') {
            const isRunning = /running|busy|pending|queued/i.test(str);
            const isErr = /fail|error|stopped|aborted|timeout/i.test(str);
            const color = isErr
                ? 'var(--status-error)'
                : isRunning
                    ? 'var(--status-warning)'
                    : 'var(--status-success)';
            const backgroundColor = isErr
                ? 'var(--status-error-background)'
                : isRunning
                    ? 'var(--status-warning-background)'
                    : 'var(--status-success-background)';
            return (
                <span
                    className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 typography-micro font-medium"
                    style={{ backgroundColor, color }}
                >
                    <span className="size-1.5 rounded-full" style={{ backgroundColor: color }} />
                    {str}
                </span>
            );
        }
        if (typeof val === 'boolean') {
            return <span className="typography-code" style={{ color: 'var(--syntax-boolean)' }}>{str}</span>;
        }
        if (typeof val === 'number') {
            return <span className="typography-code" style={{ color: 'var(--syntax-number)' }}>{str}</span>;
        }
        if (val === null) {
            return <span className="typography-code" style={{ color: 'var(--syntax-null)' }}>null</span>;
        }
        return <span className="typography-code break-all text-foreground">{str}</span>;
    };

    return (
        <div data-shell-inspector-view="fields">
            {entries.map(([key, val], index) => (
                <div
                    key={key}
                    className={cn(
                        'group/field flex items-baseline gap-3 px-1.5 py-1.5',
                        index > 0 && 'border-t border-[var(--form-row-divider)]',
                    )}
                >
                    <span className="w-24 shrink-0 select-none truncate font-mono text-[11.5px] text-muted-foreground">
                        {key}
                    </span>
                    <div className="min-w-0 flex-1">{renderSemanticValue(key, val)}</div>
                    <Button
                        variant="ghost"
                        size="xs"
                        className="h-5 shrink-0 px-1 opacity-100 sm:opacity-0 sm:group-hover/field:opacity-100 sm:focus-visible:opacity-100 text-muted-foreground"
                        onClick={() => onCopyValue(val)}
                        aria-label={t('chat.toolPart.shell.copyValue')}
                        title={t('chat.toolPart.shell.copyValue')}
                    >
                        <Icon name="file-copy" className="size-3" />
                    </Button>
                </div>
            ))}
        </div>
    );
};

const PRIORITY_EVENT_META_KEYS = [
    'state',
    'status',
    'level',
    'step_type',
    'tool_name',
    'name',
    'step_index',
    'duration_seconds',
    'message',
    'error',
    'ok',
    'detected',
];

const formatCompactInlineValue = (value: unknown): string => {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    if (Array.isArray(value)) {
        return `[${value.length}]`;
    }
    if (typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>);
        const scalars = entries
            .filter(([, child]) => child === null || typeof child !== 'object')
            .slice(0, 3)
            .map(([k, v]) => `${k}=${v === null ? 'null' : String(v)}`);
        if (scalars.length > 0) {
            return `{${scalars.join(', ')}${entries.length > scalars.length ? ', …' : ''}}`;
        }
        return `{${entries.length}}`;
    }
    return String(value);
};

const hasWarnEventField = (obj: Record<string, unknown>): boolean => (
    obj.detected === false
    || obj.ok === false
    || obj.level === 'error'
    || obj.level === 'warn'
    || obj.state === 'ERROR'
    || obj.state === 'FAILED'
    || obj.status === 'ERROR'
    || obj.status === 'FAILED'
    || obj.error != null
);

const formatJsonlEventInlineMeta = (
    record: Record<string, unknown>,
    labelKey: string | undefined,
    eventLabel: string,
): string => {
    const restEntries = Object.entries(record).filter(([key]) => key !== labelKey);
    let sourceEntries: Array<[string, unknown]> = restEntries;
    if (
        restEntries.length === 1
        && restEntries[0][0] === eventLabel
        && restEntries[0][1] !== null
        && typeof restEntries[0][1] === 'object'
        && !Array.isArray(restEntries[0][1])
    ) {
        sourceEntries = Object.entries(restEntries[0][1] as Record<string, unknown>);
    }

    const sorted = [...sourceEntries].sort(([a], [b]) => {
        const ai = PRIORITY_EVENT_META_KEYS.indexOf(a);
        const bi = PRIORITY_EVENT_META_KEYS.indexOf(b);
        if (ai !== -1 && bi !== -1) return ai - bi;
        if (ai !== -1) return -1;
        if (bi !== -1) return 1;
        return 0;
    });

    const scalarEntries = sorted.filter(([, value]) => value === null || typeof value !== 'object');
    const chosen = (scalarEntries.length > 0 ? scalarEntries : sorted).slice(0, 5);
    return chosen.map(([key, val]) => `${key}=${formatCompactInlineValue(val)}`).join(' · ');
};

const MixedJsonlEventsView: React.FC<{
    segments: ShellMixedSegment[];
    normalizedQuery: string;
    expandedPaths: Record<string, boolean>;
    onTogglePath: (path: string, currentlyExpanded: boolean) => void;
    onCopyValue: (value: unknown) => void;
}> = ({ segments, normalizedQuery, expandedPaths, onTogglePath, onCopyValue }) => {
    const { t } = useI18n();

    const visibleItems = React.useMemo(() => {
        const items: Array<{ index: number; segment: ShellMixedSegment; filteredText?: string }> = [];
        segments.forEach((segment, index) => {
            if (segment.type === 'text') {
                const lines = segment.text
                    .split('\n')
                    .filter((line) => !normalizedQuery || matchesQuery(line, normalizedQuery));
                if (lines.length > 0) {
                    items.push({ index, segment, filteredText: lines.join('\n') });
                }
                return;
            }
            if (!normalizedQuery || matchesQuery(segment.raw, normalizedQuery)) {
                items.push({ index, segment });
            }
        });
        return items;
    }, [normalizedQuery, segments]);

    if (visibleItems.length === 0) {
        return (
            <div className="py-6 text-center typography-meta text-muted-foreground">
                {t('chat.toolPart.shell.noMatches')}
            </div>
        );
    }

    return (
        <div data-shell-inspector-view="events" className="space-y-1.5 typography-code">
            {visibleItems.map(({ index, segment, filteredText }) => {
                if (segment.type === 'text') {
                    return (
                        <div key={index} className="whitespace-pre-wrap break-words px-1 text-muted-foreground">
                            {filteredText}
                        </div>
                    );
                }

                const record = segment.value;
                const rowKey = `jsonl:${index}`;
                const open = expandedPaths[rowKey] ?? false;
                const labelKey = ['target', 'event', 'type', 'name'].find((candidate) => record[candidate] != null);
                const eventLabel = labelKey ? String(record[labelKey]) : t('chat.toolPart.shell.eventFallback');
                const nestedPayload = record[eventLabel];
                const isWarn = hasWarnEventField(record) || (
                    nestedPayload !== null
                    && typeof nestedPayload === 'object'
                    && !Array.isArray(nestedPayload)
                    && hasWarnEventField(nestedPayload as Record<string, unknown>)
                );
                const inlineMeta = formatJsonlEventInlineMeta(record, labelKey, eventLabel);

                return (
                    <div
                        key={index}
                        className={cn(
                            'overflow-hidden rounded-lg transition-colors',
                            open
                                ? 'bg-[color-mix(in_srgb,var(--surface-foreground)_4.5%,transparent)]'
                                : 'bg-[color-mix(in_srgb,var(--surface-foreground)_3%,transparent)]',
                        )}
                    >
                        <button
                            type="button"
                            onClick={() => onTogglePath(rowKey, open)}
                            aria-expanded={open}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-interactive-hover"
                        >
                            <Icon
                                name={open ? 'arrow-down-s' : 'arrow-right-s'}
                                className="size-3 shrink-0 text-muted-foreground"
                            />
                            <span
                                className="size-1.5 shrink-0 rounded-full"
                                style={{
                                    backgroundColor: isWarn ? 'var(--status-warning)' : 'var(--status-success)',
                                }}
                            />
                            <span className="shrink-0 font-medium text-foreground">{eventLabel}</span>
                            {inlineMeta ? (
                                <span className="min-w-0 flex-1 truncate text-muted-foreground">{inlineMeta}</span>
                            ) : null}
                        </button>
                        {open ? (
                            <div className="border-t border-[var(--form-row-divider)] px-2.5 py-2">
                                <JsonTreeNode
                                    path={`${rowKey}:$`}
                                    value={record}
                                    depth={0}
                                    normalizedQuery={normalizedQuery}
                                    expandedPaths={expandedPaths}
                                    onTogglePath={onTogglePath}
                                    onCopyValue={onCopyValue}
                                />
                            </div>
                        ) : null}
                    </div>
                );
            })}
        </div>
    );
};

const LogLinesView: React.FC<{
    body: string;
    wrap: boolean;
    onlyErrors: boolean;
    normalizedQuery: string;
}> = ({ body, wrap, onlyErrors, normalizedQuery }) => {
    const { t } = useI18n();
    const filteredLines = React.useMemo(() => {
        const allLines = body.split(/\r?\n/);
        return allLines
            .map((line, index) => ({ line, num: index + 1 }))
            .filter(({ line }) => {
                if (onlyErrors && !isShellErrorContextLine(line)) {
                    return false;
                }
                if (normalizedQuery && !matchesQuery(line, normalizedQuery)) {
                    return false;
                }
                return true;
            });
    }, [body, normalizedQuery, onlyErrors]);

    if (filteredLines.length === 0) {
        return (
            <div className="py-6 text-center typography-meta text-muted-foreground">
                {t('chat.toolPart.shell.noMatches')}
            </div>
        );
    }

    return (
        <div data-shell-inspector-view="log" className="typography-code overflow-x-auto leading-relaxed">
            {filteredLines.map(({ line, num }) => {
                const isErr = isShellErrorLine(line);
                const isPass = /(✓|passed)/i.test(line) && !isErr;
                const isAdd = /^\s*\+\s+Received/.test(line);
                return (
                    <div
                        key={num}
                        className="flex items-start gap-2.5 rounded px-1.5 py-px"
                        style={{
                            backgroundColor: isErr
                                ? 'var(--status-error-background)'
                                : isAdd
                                    ? 'var(--status-warning-background)'
                                    : undefined,
                        }}
                    >
                        <span className="w-7 shrink-0 select-none text-right text-[11px] tabular-nums text-muted-foreground/70">
                            {num}
                        </span>
                        <span
                            className={wrap ? 'min-w-0 flex-1 whitespace-pre-wrap break-words' : 'whitespace-pre'}
                            style={{
                                color: isErr
                                    ? 'var(--status-error)'
                                    : isPass
                                        ? 'var(--status-success)'
                                        : isAdd
                                            ? 'var(--status-warning)'
                                            : 'var(--surface-foreground)',
                            }}
                        >
                            {line || ' '}
                        </span>
                    </div>
                );
            })}
        </div>
    );
};

const resolveDefaultViewMode = (parsed: ParsedShellOutput): InspectorViewMode => {
    if (parsed.isJson) {
        return parsed.isFlatObject ? 'fields' : 'tree';
    }
    if (parsed.hasMixedJson) {
        return 'events';
    }
    return 'log';
};

const ShellOutputInspectorBody: React.FC<{
    command: string;
    parsed: ParsedShellOutput;
}> = ({ command, parsed }) => {
    const { t } = useI18n();
    const defaultMode = resolveDefaultViewMode(parsed);
    const [mode, setMode] = React.useState<InspectorViewMode>(defaultMode);
    const [query, setQuery] = React.useState('');
    const [wrap, setWrap] = React.useState(true);
    const [onlyErrors, setOnlyErrors] = React.useState(false);
    const [expandedPaths, setExpandedPaths] = React.useState<Record<string, boolean>>({});
    const [copiedCommand, setCopiedCommand] = React.useState(false);
    const copiedTimerRef = React.useRef<number | null>(null);

    React.useEffect(() => {
        setMode(defaultMode);
        setOnlyErrors(false);
    }, [defaultMode]);

    React.useEffect(() => () => {
        if (copiedTimerRef.current !== null) {
            window.clearTimeout(copiedTimerRef.current);
        }
    }, []);

    const normalizedQuery = query.trim().toLowerCase();
    const hasOutput = parsed.cleanBody.trim().length > 0;
    const showWrapToggle = hasOutput && (mode === 'raw' || mode === 'log');

    const handleTogglePath = useEvent((path: string, currentlyExpanded: boolean) => {
        setExpandedPaths((prev) => ({
            ...prev,
            [path]: !currentlyExpanded,
        }));
    });

    const handleCopyCommand = useEvent(async () => {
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

    const handleCopyValue = useEvent(async (value: unknown) => {
        const result = await copyTextToClipboard(formatValueForCopy(value));
        if (result.ok) {
            toast.success(t('chat.toolPart.shell.copiedValue'));
        } else {
            toast.error(t('chat.toolPart.shell.copyValueFailed'));
        }
    });

    const renderSegmentedTab = (
        targetMode: InspectorViewMode,
        icon: React.ComponentProps<typeof Icon>['name'],
        label: string,
    ) => {
        const active = mode === targetMode;
        return (
            <button
                key={targetMode}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setMode(targetMode)}
                className={cn(
                    'relative inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium transition-colors',
                    active ? 'text-foreground dark:text-interactive-selection-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
            >
                {active ? (
                    <span className="yuri-segmented-selected-pill absolute inset-0 rounded-md" aria-hidden="true" />
                ) : null}
                <span className="relative z-[1] inline-flex items-center gap-1">
                    <Icon name={icon} className="size-3" />
                    {label}
                </span>
            </button>
        );
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
            {command.trim().length > 0 ? (
                <div className="group/cmd flex shrink-0 items-start gap-2 rounded-lg bg-[color-mix(in_srgb,var(--surface-foreground)_4%,transparent)] px-3 py-2 typography-code">
                    <span className="select-none font-semibold text-muted-foreground">$</span>
                    <pre className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-all text-foreground">{command}</pre>
                    <Button
                        variant="ghost"
                        size="xs"
                        className="shrink-0 text-muted-foreground"
                        onClick={handleCopyCommand}
                        aria-label={t('chat.toolPart.shell.copyCommand')}
                        title={t('chat.toolPart.shell.copyCommand')}
                    >
                        <Icon name={copiedCommand ? 'check' : 'file-copy'} className="size-3.5" />
                    </Button>
                </div>
            ) : null}

            {hasOutput ? (
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                        {parsed.isJson ? (
                            <div
                                role="tablist"
                                className="inline-flex items-center gap-0.5 rounded-lg bg-[color-mix(in_srgb,var(--surface-foreground)_5%,var(--surface-muted))] p-0.5"
                            >
                                {parsed.isFlatObject
                                    ? renderSegmentedTab('fields', 'align-justify', t('chat.toolPart.shell.view.fields'))
                                    : null}
                                {renderSegmentedTab('tree', 'node-tree', t('chat.toolPart.shell.view.tree'))}
                                {renderSegmentedTab('raw', 'code', t('chat.toolPart.shell.view.raw'))}
                            </div>
                        ) : parsed.hasMixedJson ? (
                            <div
                                role="tablist"
                                className="inline-flex items-center gap-0.5 rounded-lg bg-[color-mix(in_srgb,var(--surface-foreground)_5%,var(--surface-muted))] p-0.5"
                            >
                                {renderSegmentedTab('events', 'sparkling', t('chat.toolPart.shell.view.events'))}
                                {renderSegmentedTab('raw', 'file-text', t('chat.toolPart.shell.view.raw'))}
                            </div>
                        ) : null}

                        {!parsed.isJson && !parsed.hasMixedJson && parsed.errorLineCount > 0 ? (
                            <Button
                                type="button"
                                variant="chip"
                                size="xs"
                                aria-pressed={onlyErrors}
                                onClick={() => setOnlyErrors((prev) => !prev)}
                                className="h-7 rounded-lg px-2.5 text-[11.5px]"
                                style={
                                    onlyErrors
                                        ? {
                                            backgroundColor: 'var(--status-error-background)',
                                            color: 'var(--status-error)',
                                        }
                                        : undefined
                                }
                            >
                                <Icon name="alert" className="size-3" />
                                {t('chat.toolPart.shell.onlyErrors', { count: parsed.errorLineCount })}
                            </Button>
                        ) : null}
                    </div>

                    <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:flex-initial">
                        {mode !== 'raw' ? (
                            <div className="relative min-w-0 flex-1 sm:w-56 sm:flex-initial">
                                <Icon
                                    name="search"
                                    className="pointer-events-none absolute left-2.5 top-1/2 z-[1] size-3.5 -translate-y-1/2 text-muted-foreground"
                                />
                                <Input
                                    type="text"
                                    bordered
                                    value={query}
                                    onChange={(event) => setQuery(event.target.value)}
                                    placeholder={t('chat.toolPart.shell.searchPlaceholder')}
                                    aria-label={t('chat.toolPart.shell.searchPlaceholder')}
                                    className={cn(
                                        'h-7.5 rounded-lg bg-[var(--surface-muted)] pl-8 text-xs',
                                        !query && 'pe-2.5',
                                    )}
                                    endAdornment={query ? (
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="xs"
                                            onClick={() => setQuery('')}
                                            aria-label={t('chat.toolPart.shell.clearSearchAria')}
                                            className="mr-0.5 size-6 px-0 text-muted-foreground"
                                        >
                                            <Icon name="close" className="size-3" />
                                        </Button>
                                    ) : null}
                                />
                            </div>
                        ) : null}

                        {showWrapToggle ? (
                            <Button
                                variant="chip"
                                size="xs"
                                aria-pressed={wrap}
                                aria-label={t('chat.toolPart.shell.wrapToggleAria')}
                                title={t('chat.toolPart.shell.wrapToggleAria')}
                                onClick={() => setWrap((prev) => !prev)}
                            >
                                <Icon name="text-wrap" className="size-3.5" />
                            </Button>
                        ) : null}
                    </div>
                </div>
            ) : null}

            <div
                data-shell-inspector-body
                className="tool-output-surface overlay-scrollbar-container min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--form-surface-border)] bg-[color-mix(in_srgb,var(--surface-foreground)_2.5%,transparent)] p-3"
            >
                {!hasOutput ? (
                    <div className="flex items-center justify-between py-2 typography-meta text-muted-foreground">
                        <span>{t('chat.toolPart.noOutputProduced')}</span>
                        <ShellExitBadge code={parsed.exitCode} showZero />
                    </div>
                ) : parsed.isJson && mode === 'fields' && parsed.isFlatObject ? (
                    <FlatJsonFieldsView
                        data={parsed.parsedJson as Record<string, unknown>}
                        normalizedQuery={normalizedQuery}
                        onCopyValue={handleCopyValue}
                    />
                ) : parsed.isJson && mode === 'tree' ? (
                    <div data-shell-inspector-view="tree" className="typography-code leading-relaxed">
                        <JsonTreeNode
                            path="$"
                            value={parsed.parsedJson}
                            depth={0}
                            normalizedQuery={normalizedQuery}
                            expandedPaths={expandedPaths}
                            onTogglePath={handleTogglePath}
                            onCopyValue={handleCopyValue}
                        />
                    </div>
                ) : parsed.hasMixedJson && mode === 'events' ? (
                    <MixedJsonlEventsView
                        segments={parsed.mixedSegments}
                        normalizedQuery={normalizedQuery}
                        expandedPaths={expandedPaths}
                        onTogglePath={handleTogglePath}
                        onCopyValue={handleCopyValue}
                    />
                ) : mode === 'raw' ? (
                    <div data-shell-inspector-view="raw">
                        <WorkerHighlightedCode
                            language={parsed.isJson ? 'json' : 'text'}
                            code={parsed.cleanBody}
                            wrap={wrap}
                        />
                    </div>
                ) : (
                    <LogLinesView
                        body={parsed.cleanBody}
                        wrap={wrap}
                        onlyErrors={onlyErrors}
                        normalizedQuery={normalizedQuery}
                    />
                )}
            </div>
        </div>
    );
};

export interface ShellOutputInspectorProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    isMobile: boolean;
    title: string;
    command: string;
    parsed: ParsedShellOutput;
    durationLabel?: React.ReactNode;
}

export const ShellOutputInspector: React.FC<ShellOutputInspectorProps> = ({
    open,
    onOpenChange,
    isMobile,
    title,
    command,
    parsed,
    durationLabel,
}) => {
    const { t } = useI18n();
    const id = React.useId();
    const resolvedTitle = title.trim().length > 0 ? title : t('chat.toolPart.shell.inspectorTitle');

    const copyCleanOutput = useEvent(async () => {
        const result = await copyTextToClipboard(parsed.cleanBody);
        if (result.ok) {
            toast.success(t('chat.toolPart.copiedOutput'));
        } else {
            toast.error(t('chat.toolPart.copyOutputFailed'));
        }
    });

    const copyAction = (
        <Button
            variant="ghost"
            size="icon"
            onClick={copyCleanOutput}
            aria-label={t('chat.toolPart.copyOutput')}
            title={t('chat.toolPart.copyOutput')}
            disabled={parsed.cleanBody.length === 0}
        >
            <Icon name="file-copy" className="size-4" />
        </Button>
    );

    const content = open ? (
        <ShellOutputInspectorBody command={command} parsed={parsed} />
    ) : null;

    return (
        <div onClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
            {isMobile ? (
                <MobileResizableSheet
                    id={`shell-inspector-${id}`}
                    open={open}
                    onOpenChange={onOpenChange}
                    leading={<Icon name="terminal" className="size-4 text-muted-foreground" />}
                    title={(
                        <div className="flex min-w-0 items-center gap-1.5">
                            <span className="typography-ui-header truncate font-semibold">{resolvedTitle}</span>
                            {durationLabel ? (
                                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                                    {durationLabel}
                                </span>
                            ) : null}
                            <ShellExitBadge code={parsed.exitCode} showZero />
                        </div>
                    )}
                    ariaLabel={resolvedTitle}
                    closeAriaLabel={t('dialog.common.actions.close')}
                    resizeAriaLabel={t('chat.toolPart.shell.resizeSheetAria')}
                    trailing={copyAction}
                    bodyClassName="flex min-h-0 flex-1 flex-col px-3 pb-3"
                >
                    {content}
                </MobileResizableSheet>
            ) : (
                <Dialog open={open} onOpenChange={onOpenChange}>
                    <DialogContent
                        className="h-[85dvh] max-w-4xl gap-2.5 overflow-hidden border-[var(--form-surface-border)] p-3.5 sm:p-4"
                        showCloseButton={false}
                    >
                        <div className="flex shrink-0 items-center gap-2">
                            <Icon name="terminal" className="size-4 shrink-0 text-muted-foreground" />
                            <DialogTitle className="min-w-0 flex-1 truncate">{resolvedTitle}</DialogTitle>
                            {durationLabel ? (
                                <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                                    {durationLabel}
                                </span>
                            ) : null}
                            <ShellExitBadge code={parsed.exitCode} showZero />
                            {copyAction}
                            <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => onOpenChange(false)}
                                aria-label={t('dialog.common.actions.close')}
                            >
                                <Icon name="close" className="size-4" />
                            </Button>
                        </div>
                        {content}
                    </DialogContent>
                </Dialog>
            )}
        </div>
    );
};
