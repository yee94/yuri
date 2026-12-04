import type { Part } from '../../../lib/opencode/v2-types';
import type { I18nKey } from '../../../lib/i18n/messages/en';
import { isFullySyntheticMessage } from '../../../lib/messages/synthetic';
import { canonicalizeBuiltInToolName } from '../../../lib/toolHelpers';
import { isBackgroundShellToolPart } from '../message/parts/sessionBackgroundModel';

type Translate = (key: I18nKey, params?: Record<string, string | number>) => string;

export const STATUS_DISPLAY_TIME_MS = 1200;
export const STATUS_CLEAR_LINGER_MS = 600;
export const STATUS_FADE_OUT_MS = 250;
export const STATUS_FADE_IN_MS = 350;

const EDITING_TOOLS = new Set(['edit', 'write', 'apply_patch']);
const TOOL_STATUS_KEYS: Record<string, I18nKey> = {
    read: 'chat.assistantStatus.readingFile',
    bash: 'chat.assistantStatus.runningCommand',
    grep: 'chat.assistantStatus.searchingContent',
    glob: 'chat.assistantStatus.findingFiles',
    list: 'chat.assistantStatus.listingDirectory',
    task: 'chat.assistantStatus.delegatingTask',
    webfetch: 'chat.assistantStatus.fetchingUrl',
    websearch: 'chat.assistantStatus.searchingWeb',
    codesearch: 'chat.assistantStatus.webCodeSearch',
    todowrite: 'chat.assistantStatus.updatingTodos',
    todoread: 'chat.assistantStatus.readingTodos',
    skill: 'chat.assistantStatus.learningSkill',
    question: 'chat.assistantStatus.askingQuestion',
    execute: 'chat.assistantStatus.executing',
    session_rename: 'chat.assistantStatus.renamingSession',
    session_move: 'chat.assistantStatus.movingSession',
    browser: 'chat.assistantStatus.usingBrowser',
};
const WORKING_PHRASE_KEYS: I18nKey[] = [
    'chat.assistantStatus.working',
    'chat.assistantStatus.processing',
    'chat.assistantStatus.preparing',
    'chat.assistantStatus.warmingUp',
    'chat.assistantStatus.gearsTurning',
    'chat.assistantStatus.computing',
    'chat.assistantStatus.calculating',
    'chat.assistantStatus.analyzing',
    'chat.assistantStatus.wheelsSpinning',
    'chat.assistantStatus.calibrating',
    'chat.assistantStatus.synthesizing',
    'chat.assistantStatus.connectingDots',
    'chat.assistantStatus.inspectingLogic',
    'chat.assistantStatus.weighingOptions',
];

export type ParsedStatusResult = {
    activePartType?: 'text' | 'tool' | 'reasoning' | 'editing';
    activeToolName?: string;
    statusText: string;
    isGenericStatus: boolean;
};

export function createParsedStatus(parts: readonly (Part & { streamEnded?: boolean })[], genericKey: string, t: Translate): ParsedStatusResult {
    if (!isFullySyntheticMessage(parts)) {
        for (let index = parts.length - 1; index >= 0; index -= 1) {
            const part = parts[index];
            if (!part) continue;
            if (part.type === 'reasoning' && !part.streamEnded && part.time?.end === undefined) {
                return { activePartType: 'reasoning', statusText: t('chat.assistantStatus.thinking'), isGenericStatus: false };
            }
            if (part.type === 'text' && !part.streamEnded && part.time?.end === undefined && typeof part.text === 'string' && part.text.trim()) {
                return { activePartType: 'text', statusText: t('chat.assistantStatus.composing'), isGenericStatus: false };
            }
            if (part.type !== 'tool' || (part.state?.status !== 'running' && part.state?.status !== 'pending') || isBackgroundShellToolPart(part)) continue;
            const legacyName = (part as { name?: unknown }).name;
            const activeToolName = canonicalizeBuiltInToolName(part.tool || (typeof legacyName === 'string' ? legacyName : 'tool'));
            if (EDITING_TOOLS.has(activeToolName)) {
                return { activePartType: 'editing', activeToolName, statusText: t('chat.assistantStatus.editingFile'), isGenericStatus: false };
            }
            const key = Object.hasOwn(TOOL_STATUS_KEYS, activeToolName) ? TOOL_STATUS_KEYS[activeToolName] : undefined;
            return { activePartType: 'tool', activeToolName, statusText: key ? t(key) : t('chat.assistantStatus.usingTool', { tool: activeToolName }), isGenericStatus: false };
        }
    }

    // A stable phrase for the current assistant step, shared across surfaces.
    let hash = 0;
    for (let index = 0; index < genericKey.length; index += 1) {
        hash = ((hash << 5) - hash + genericKey.charCodeAt(index)) | 0;
    }
    const phrase = WORKING_PHRASE_KEYS[Math.abs(hash) % WORKING_PHRASE_KEYS.length] ?? 'chat.assistantStatus.working';
    return { statusText: t(phrase), isGenericStatus: true };
}

export type AssistantRetryInfo = { attempt?: number; next?: number; message?: string };

export function formatAssistantRetryLabel(retry: AssistantRetryInfo, seconds: number, locale: string, t: Translate): string {
    const duration = seconds > 0
        ? (typeof Intl.RelativeTimeFormat === 'function'
            ? new Intl.RelativeTimeFormat(locale, { numeric: 'always', style: 'short' }).format(seconds, 'second')
            : `${seconds}s`)
        : null;
    const attempt = retry.attempt && retry.attempt > 0 ? retry.attempt : null;
    const label = duration
        ? (attempt ? t('chat.assistantStatus.retryingInAttempt', { duration, attempt }) : t('chat.assistantStatus.retryingIn', { duration }))
        : (attempt ? t('chat.assistantStatus.retryingAttempt', { attempt }) : t('chat.assistantStatus.retrying'));
    return retry.message ? `${label} · ${retry.message}` : label;
}
