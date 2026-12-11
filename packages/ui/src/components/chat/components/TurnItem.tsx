import React from 'react';

import type { ChatMessageEntry, TurnRecord } from '../lib/turns/types';
import type { PendingAssistantHeaderPresentation } from '../lib/pendingAssistantHeader';
import { useUIStore } from '@/stores/useUIStore';
import TurnAssistantHeader from './TurnAssistantHeader';
import TurnActivity from './TurnActivity';
import TurnAssistantBlock from './TurnAssistantBlock';
import { isUserShellMessage } from '../lib/shellBridge';
import { messageHoverHandlers } from '../lib/messageHover';
import { SessionErrorNotice } from '../SessionErrorNotice';
import { useSessionSurface } from '../SessionSurfaceContext';
import { readUserMessageHeaderIdentity, resolvePendingAssistantHeader } from '../lib/pendingAssistantHeader';

const EMPTY_EXPANDED_TOOLS = new Set<string>();
const ignoreCompactionToolToggle = () => {};
const ignoreCompactionPopup = () => {};

interface TurnItemProps {
    turn: TurnRecord;
    showSessionError?: boolean;
    activityExpanded: boolean;
    showCompactionStatus: boolean;
    pendingAssistantHeader?: PendingAssistantHeaderPresentation | null;
    assistantHeaderMessage?: ChatMessageEntry;
    assistantHeaderIsInActiveTurn?: boolean;
    preserveActiveTurnGap?: boolean;
    onToggleActivity: () => void;
    stickyUserHeader?: boolean;
    renderMessage: (message: ChatMessageEntry, activityExpanded: boolean) => React.ReactNode;
}

const TurnItem: React.FC<TurnItemProps> = ({
    turn,
    showSessionError = false,
    activityExpanded,
    showCompactionStatus,
    pendingAssistantHeader = null,
    assistantHeaderMessage,
    assistantHeaderIsInActiveTurn = false,
    preserveActiveTurnGap = false,
    onToggleActivity,
    stickyUserHeader = true,
    renderMessage,
}) => {
    const isMobile = useUIStore((state) => state.isMobile);
    const surface = useSessionSurface();
    const userMessageCreatedAt = (turn.userMessage?.info.time as { created?: number } | undefined)?.created;
    const sourceMessage = turn.userMessage ?? turn.assistantMessages[0];
    // Compact is a session command, not a user-authored bubble. Keep the turn
    // identity so the previous assistant stream does not remount.
    const hideUserMessage = turn.activityPresentationKind === 'compaction';
    const isShellTurn = Boolean(turn.userMessage && isUserShellMessage(turn.userMessage));
    // A notice anchor is not a prompt: never pin it (a hidden one would leave an empty sticky fade).
    const isNoticeTurn = turn.userMessage?.info.nativeType === 'synthetic';

    return (
        <section
            className={`relative w-full ${preserveActiveTurnGap ? 'pb-1' : 'pb-8'}`}
            id={`turn-${turn.turnId}`}
            data-turn-id={turn.turnId}
            data-turn-activity-expanded={activityExpanded}
            data-scroll-spy-id={turn.userMessageId ?? turn.turnId}
        >
            {!turn.userMessage || hideUserMessage ? null : stickyUserHeader && !isShellTurn && !isNoticeTurn ? (
                <div className="sticky top-0 z-20 relative bg-[var(--surface-background)] [overflow-anchor:none]">
                    <div className="relative z-10">
                        {renderMessage(turn.userMessage, activityExpanded)}
                    </div>
                    <div
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 top-full z-0 h-4 bg-gradient-to-b from-[var(--surface-background)] to-transparent sm:h-8"
                    />
                </div>
            ) : (
                renderMessage(turn.userMessage, activityExpanded)
            )}

            <div className="yuri-message-hover-scope" {...messageHoverHandlers}>
            {!isShellTurn && (pendingAssistantHeader || assistantHeaderMessage) ? (
                <div className={`group w-full ${isMobile ? (stickyUserHeader ? 'pt-4' : 'pt-0') : 'pt-6'} pb-0`}>
                    <div className="chat-message-column relative">
                        <TurnAssistantHeader
                            assistantMessage={assistantHeaderMessage}
                            userMessage={turn.userMessage}
                            pendingPresentation={pendingAssistantHeader}
                            assistantIsInActiveTurn={assistantHeaderIsInActiveTurn}
                            isMobile={isMobile}
                        />
                    </div>
                </div>
            ) : null}

            {showCompactionStatus ? (
                <div className={`group w-full ${isMobile ? 'pt-4' : 'pt-6'} pb-0`}>
                    <div className="chat-message-column relative">
                        <TurnActivity
                            parts={[]}
                            isExpanded={activityExpanded}
                            completionDisposition={turn.completionDisposition}
                            activityPresentationKind="compaction"
                            durationMs={turn.durationMs}
                            startedAt={typeof userMessageCreatedAt === 'number' ? userMessageCreatedAt : undefined}
                            onToggle={onToggleActivity}
                            isMobile={isMobile}
                            expandedTools={EMPTY_EXPANDED_TOOLS}
                            onToggleTool={ignoreCompactionToolToggle}
                            onShowPopup={ignoreCompactionPopup}
                            streamPhase={turn.completionDisposition === 'active' ? 'streaming' : 'completed'}
                            showHeader={true}
                        />
                    </div>
                </div>
            ) : null}

            <TurnAssistantBlock
                assistantMessages={turn.assistantMessages}
                messages={turn.messages}
                activityExpanded={activityExpanded}
                renderMessage={renderMessage}
            />
            {showSessionError && sourceMessage && surface.active && surface.capabilities.compose
                && (!surface.sessionId || surface.sessionId === sourceMessage.info.sessionID) ? (
                <SessionErrorNotice
                    sessionId={sourceMessage.info.sessionID}
                    directory={sourceMessage.sourceDirectory ?? surface.directory}
                    hasInlineError={Boolean(turn.assistantMessages.at(-1)?.info.error)}
                    fallbackHeader={!isShellTurn && !pendingAssistantHeader && !assistantHeaderMessage ? (
                        <TurnAssistantHeader
                            userMessage={turn.userMessage}
                            pendingPresentation={resolvePendingAssistantHeader(readUserMessageHeaderIdentity(sourceMessage.info))}
                            assistantIsInActiveTurn={false}
                            isMobile={isMobile}
                        />
                    ) : undefined}
                />
            ) : null}
            </div>
        </section>
    );
};

export default React.memo(TurnItem);
