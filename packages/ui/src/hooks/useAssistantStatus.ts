import React from 'react';
import type { Part } from '@/lib/opencode/v2-types';

import type { MessageStreamPhase } from '@/stores/types/sessionTypes';
import { useSessionUIStore } from '@/sync/session-ui-store';
import {
    useDirectorySync,
    useSessionMessages,
    useSessionParts,
    useSessionPermissions,
    useSessionQuestions,
    useSessionStatus,
} from '@/sync/sync-context';
import { isCompactionCommandParts } from '@/components/chat/lib/messageDisplayNormalization';
import { hasConfirmedFinalBody } from '@/components/chat/lib/turns/assistantMessageLifecycle';
import { isNativeSyntheticMessage } from '@/sync/session-projection-api';
import { useI18n } from '@/lib/i18n';
import { createParsedStatus, type ParsedStatusResult } from '@/components/chat/lib/assistantStatusLabel';
import { useSessionActivity } from './useSessionActivity';

type AssistantActivity = 'idle' | 'streaming' | 'tooling' | 'cooldown' | 'permission';

interface WorkingSummary {
    isRecovering?: boolean;
    activity: AssistantActivity;
    hasWorkingContext: boolean;
    hasActiveTools: boolean;
    isWorking: boolean;
    isStreaming: boolean;
    isCooldown: boolean;
    lifecyclePhase: MessageStreamPhase | null;
    statusText: string | null;
    isGenericStatus: boolean;
    isWaitingForPermission: boolean;
    canAbort: boolean;
    compactionDeadline: number | null;
    activePartType?: 'text' | 'tool' | 'reasoning' | 'editing';
    activeToolName?: string;
    wasAborted: boolean;
    abortActive: boolean;
    lastCompletionId: string | null;
    isComplete: boolean;
    /**
     * Last assistant has a confirmed final body (same authority as Changes
     * chrome). When true the working hint must hide immediately — no step-gap
     * linger after the turn has settled.
     */
    isTurnSettled: boolean;
    retryInfo: { attempt?: number; next?: number; message?: string } | null;
    turnStartedAt?: number;
}

interface FormingSummary {
    isActive: boolean;
    characterCount: number;
}

export interface AssistantStatusSnapshot {
    forming: FormingSummary;
    working: WorkingSummary;
}

const DEFAULT_WORKING: WorkingSummary = {
    activity: 'idle',
    hasWorkingContext: false,
    hasActiveTools: false,
    isWorking: false,
    isStreaming: false,
    isCooldown: false,
    lifecyclePhase: null,
    statusText: null,
    isGenericStatus: true,
    isWaitingForPermission: false,
    canAbort: false,
    compactionDeadline: null,
    activePartType: undefined,
    activeToolName: undefined,
    wasAborted: false,
    abortActive: false,
    lastCompletionId: null,
    isComplete: false,
    isTurnSettled: false,
    retryInfo: null,
    turnStartedAt: undefined,
};

const EMPTY_PARTS: Part[] = [];
const STATUS_SIGNATURE_SEPARATOR = '\u0000';

const encodeParsedStatus = (status: ParsedStatusResult): string => {
    return [
        status.activePartType ?? '',
        status.activeToolName ?? '',
        status.statusText,
        status.isGenericStatus ? '1' : '0',
    ].join(STATUS_SIGNATURE_SEPARATOR);
};

const decodeParsedStatus = (signature: string): ParsedStatusResult => {
    const [activePartType, activeToolName, statusText = 'working', isGenericStatus] = signature.split(STATUS_SIGNATURE_SEPARATOR);
    return {
        activePartType: activePartType === 'text' || activePartType === 'tool' || activePartType === 'reasoning' || activePartType === 'editing'
            ? activePartType
            : undefined,
        activeToolName: activeToolName || undefined,
        statusText,
        isGenericStatus: isGenericStatus === '1',
    };
};

export function useAssistantStatus(
    sessionId?: string | null,
    directory?: string | null,
): AssistantStatusSnapshot {
    const { t } = useI18n();
    const primarySessionId = useSessionUIStore((state) => state.currentSessionId);
    const primarySessionDirectory = useSessionUIStore((state) => state.currentSessionDirectory);
    const currentSessionId = sessionId ?? primarySessionId;
    const currentSessionDirectory = directory ?? primarySessionDirectory;
    const isRecovering = useDirectorySync(
        (state) => Boolean(currentSessionId && state.session_execution_recovery[currentSessionId]),
        currentSessionDirectory ?? undefined,
    );
    const pendingSendMessageIDSelector = React.useMemo(() => (
        state: ReturnType<typeof useSessionUIStore.getState>
    ) => (
        currentSessionId ? state.pendingSendMessageIDs.get(currentSessionId) ?? null : null
    ), [currentSessionId]);
    const pendingSendMessageID = useSessionUIStore(
        pendingSendMessageIDSelector,
    );

    // Ticket 02: messages via repository observer (useSessionMessages).
    const rawSessionMessages = useSessionMessages(
        currentSessionId ?? '',
        currentSessionDirectory ?? undefined,
    );

    // Only subscribe to parts for the last assistant message — avoids re-render
    // on every part delta for earlier messages.
    const lastAssistant = React.useMemo(() => {
        for (let i = rawSessionMessages.length - 1; i >= 0; i--) {
            const message = rawSessionMessages[i];
            if (message.role === 'assistant') {
                return {
                    id: message.id,
                    index: i,
                    finish: (message as { finish?: unknown }).finish,
                    error: (message as { error?: unknown }).error,
                    isCompaction: message.clientRole === 'compaction',
                    startedAt: Number.isFinite(message.time.created) ? message.time.created : undefined,
                };
            }
        }
        return { id: null as string | null, index: -1, finish: undefined as unknown, error: undefined as unknown, isCompaction: false, startedAt: undefined };
    }, [rawSessionMessages]);
    const lastAssistantId = lastAssistant.id;

    const lastUser = React.useMemo(() => {
        for (let i = rawSessionMessages.length - 1; i >= 0; i--) {
            const message = rawSessionMessages[i];
            if (message.role === 'user' && !isNativeSyntheticMessage(message)) {
                return {
                    id: message.id,
                    index: i,
                    turnStartedAt: Number.isFinite(message.time.created) ? message.time.created : undefined,
                };
            }
        }
        return { id: null, index: -1, turnStartedAt: undefined };
    }, [rawSessionMessages]);
    const lastUserId = lastUser.id;

    // Ticket 02: parts via repository; session-scoped subscription when known.
    const lastAssistantParts = useSessionParts(
        lastAssistantId ?? '',
        currentSessionDirectory ?? undefined,
        currentSessionId ?? undefined,
    );
    const lastUserParts = useSessionParts(
        lastUserId ?? '',
        currentSessionDirectory ?? undefined,
        currentSessionId ?? undefined,
    );
    const lastUserIsCompaction = Boolean(lastUserId) && isCompactionCommandParts(lastUserParts);
    const compaction = lastAssistant.isCompaction && lastAssistant.index > lastUser.index
        ? lastAssistantParts.find((part) => part.type === 'compaction')
        : undefined;
    // Manual inbox controls own their clock while running. Automatic/overflow
    // checkpoints belong to the current runner loop and keep its user clock.
    const turnStartedAt = compaction?.reason === 'manual'
        ? lastAssistant.startedAt
        : lastUser.turnStartedAt;
    // A user row after the last assistant opens a new turn; the previous
    // assistant's final body must not settle it before the reply arrives.
    const isTurnSettled = Boolean(
        lastAssistantId
        && lastAssistant.index > lastUser.index
        && (compaction
            ? compaction.status === 'failed' || (compaction.reason === 'manual' && compaction.status === 'completed')
            : hasConfirmedFinalBody(lastAssistant.finish, lastAssistantParts, lastAssistant.error)),
    );
    const lastAssistantStatusSignature = React.useMemo(() => {
        const genericKey = `${currentSessionId ?? ''}:${lastAssistantId ?? ''}`;
        const parts = lastAssistantId && !lastAssistant.error && lastAssistant.index > lastUser.index ? lastAssistantParts : EMPTY_PARTS;
        return encodeParsedStatus(createParsedStatus(parts, genericKey, t));
    }, [currentSessionId, lastAssistantId, lastAssistant.error, lastAssistant.index, lastUser.index, lastAssistantParts, t]);

    const sessionPermissionRequests = useSessionPermissions(currentSessionId ?? '', currentSessionDirectory ?? undefined);
    const sessionQuestionRequests = useSessionQuestions(currentSessionId ?? '', currentSessionDirectory ?? undefined);

    const sessionAbortRecordSelector = React.useMemo(() => (
        state: ReturnType<typeof useSessionUIStore.getState>
    ) => {
            if (!currentSessionId) {
                return null;
            }
            return state.sessionAbortFlags?.get(currentSessionId) ?? null;
    }, [currentSessionId]);
    const sessionAbortRecord = useSessionUIStore(sessionAbortRecordSelector);

    const { phase: activityPhase, isWorking: isPhaseWorking } = useSessionActivity(
        currentSessionId,
        currentSessionDirectory ?? undefined,
    );
    const hasTerminalError = Boolean(lastAssistant.error && lastAssistant.index > lastUser.index);

    const currentSessionStatus = useSessionStatus(currentSessionId ?? '', currentSessionDirectory ?? undefined);

    const sessionRetryAttempt = currentSessionStatus?.type === 'retry'
        ? (currentSessionStatus as { type: 'retry'; attempt?: number }).attempt
        : undefined;

    const sessionRetryNext = currentSessionStatus?.type === 'retry'
        ? (currentSessionStatus as { type: 'retry'; next?: number }).next
        : undefined;

    const parsedStatus = React.useMemo<ParsedStatusResult>(() => {
        return decodeParsedStatus(lastAssistantStatusSignature);
    }, [lastAssistantStatusSignature]);

    const abortState = React.useMemo(() => {
        const hasActiveAbort = Boolean(sessionAbortRecord && !sessionAbortRecord.acknowledged);
        return { wasAborted: hasActiveAbort, abortActive: hasActiveAbort };
    }, [sessionAbortRecord]);

    const baseWorking = React.useMemo<WorkingSummary>(() => {

        // Recovery owns the feedback while the retained busy claim is awaiting
        // confirmation. An errored step's unfinished parts are never live work.
        if (isRecovering) {
            return { ...DEFAULT_WORKING, isRecovering: true, canAbort: isPhaseWorking };
        }
        if (hasTerminalError && activityPhase !== 'retry') {
            return { ...DEFAULT_WORKING, isTurnSettled: true, canAbort: isPhaseWorking };
        }

        if (abortState.wasAborted) {
            return {
                ...DEFAULT_WORKING,
                wasAborted: true,
                abortActive: abortState.abortActive,
                activity: 'idle',
                hasWorkingContext: false,
                isWorking: false,
                isStreaming: false,
                isCooldown: false,
                statusText: null,
                canAbort: false,
                retryInfo: null,
            };
        }

        // Same authority as Changes chrome: once the last assistant has a
        // confirmed final body, the working hint must not stay painted or
        // linger — session.status can still be busy for a frame (or flap)
        // after the turn has already settled.
        if (isTurnSettled) {
            return {
                ...DEFAULT_WORKING,
                isComplete: compaction?.status !== 'failed',
                isTurnSettled: true,
                turnStartedAt,
            };
        }

        const isWorking = isPhaseWorking;
        const isStreaming = activityPhase === 'busy';
        const isCooldown = false;
        const isRetry = activityPhase === 'retry';
        const preferCompactionStatus = isWorking && (lastUserIsCompaction || compaction?.status === 'running');

        let activity: AssistantActivity = 'idle';
        if (isWorking) {
            if (!preferCompactionStatus && (parsedStatus.activePartType === 'tool' || parsedStatus.activePartType === 'editing')) {
                activity = 'tooling';
            } else {
                activity = isCooldown ? 'cooldown' : 'streaming';
            }
        }

        const retryInfo = isRetry
            ? { attempt: sessionRetryAttempt, next: sessionRetryNext, message: currentSessionStatus?.type === 'retry' ? currentSessionStatus.message : undefined }
            : null;

        return {
            activity,
            hasWorkingContext: isWorking,
            hasActiveTools: !preferCompactionStatus && (parsedStatus.activePartType === 'tool' || parsedStatus.activePartType === 'editing'),
            isWorking,
            isStreaming,
            isCooldown,
            lifecyclePhase: isStreaming ? 'streaming' : isCooldown ? 'cooldown' : null,
            statusText: isWorking
                ? (preferCompactionStatus ? t('chat.assistantStatus.compacting') : parsedStatus.statusText)
                : null,
            isGenericStatus: isWorking ? (preferCompactionStatus ? false : parsedStatus.isGenericStatus) : true,
            isWaitingForPermission: false,
            canAbort: isWorking,
            compactionDeadline: null,
            activePartType: isWorking && !preferCompactionStatus ? parsedStatus.activePartType : undefined,
            activeToolName: isWorking && !preferCompactionStatus ? parsedStatus.activeToolName : undefined,
            wasAborted: false,
            abortActive: false,
            lastCompletionId: null,
            isComplete: false,
            isTurnSettled: false,
            retryInfo,
            turnStartedAt,
        };
    }, [isRecovering, hasTerminalError, activityPhase, isPhaseWorking, isTurnSettled, lastUserIsCompaction, compaction?.status, turnStartedAt, parsedStatus, abortState, sessionRetryAttempt, sessionRetryNext, currentSessionStatus, t]);

    const forming = React.useMemo<FormingSummary>(() => {
        const isActive = !isRecovering && !hasTerminalError && isPhaseWorking && parsedStatus.activePartType === 'text';
        return { isActive, characterCount: 0 };
    }, [isRecovering, hasTerminalError, isPhaseWorking, parsedStatus.activePartType]);

    const working = React.useMemo<WorkingSummary>(() => {
        if (isRecovering || baseWorking.wasAborted || baseWorking.abortActive) {
            return baseWorking;
        }

        if (pendingSendMessageID) {
            return {
                ...baseWorking,
                activity: 'streaming',
                hasWorkingContext: true,
                isWorking: true,
                isStreaming: true,
                isCooldown: false,
                lifecyclePhase: 'streaming',
                statusText: t('chat.assistantStatus.sendingMessage'),
                isGenericStatus: false,
                isWaitingForPermission: false,
                canAbort: true,
                activePartType: undefined,
                activeToolName: undefined,
                isComplete: false,
                isTurnSettled: false,
                retryInfo: null,
            };
        }

        const hasPendingPermission = sessionPermissionRequests.length > 0;
        const hasPendingQuestion = sessionQuestionRequests.length > 0;

        if (!hasPendingPermission && !hasPendingQuestion) {
            return baseWorking;
        }

        if (hasPendingQuestion) {
            return {
                ...baseWorking,
                statusText: null,
                isWorking: false,
                hasWorkingContext: false,
                hasActiveTools: false,
                canAbort: false,
                activePartType: undefined,
                activeToolName: undefined,
                retryInfo: null,
            };
        }

        return {
            ...baseWorking,
            statusText: t('chat.assistantStatus.waitingForPermission'),
            isWaitingForPermission: true,
            canAbort: false,
            retryInfo: null,
        };
    }, [isRecovering, baseWorking, pendingSendMessageID, sessionPermissionRequests, sessionQuestionRequests, t]);

    return {
        forming,
        working,
    };
}
