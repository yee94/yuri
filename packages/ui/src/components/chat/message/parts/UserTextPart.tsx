import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import React from 'react';
import { useEvent } from '@reactuses/core';
import { TranscriptSearchContext } from '../../TranscriptSearchContext';
import { searchPartKey } from '../../lib/transcriptSearch';
import { cn } from '@/lib/utils';
import type { Part } from '@/lib/opencode/v2-types';
import type { AgentMentionInfo } from '../types';
import { SimpleMarkdownRenderer } from '../../MarkdownRenderer';
import { useUIStore } from '@/stores/useUIStore';
import { useInstalledSkillsQuery } from '@/queries/installedSkillsQueries';
import { Icon } from "@/components/icon/Icon";
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { ensureOutsideFileGrantForDesktop } from '@/lib/outsideFileGrants';
import { getDirectoryForFilePath, isFilePathWithinDirectory, normalizeFilePath } from '@/lib/path-utils';
import { useI18n } from '@/lib/i18n';
import { COMPOSER_TRIGGER_ICON_SLOT } from '@/composer/inline-visual';
import { parseSessionMentionInstruction } from '@/composer/delivery';
import { isSyntheticPart } from '@/lib/messages/synthetic';
import { getAllSyncSessionMap } from '@/sync/sync-refs';
import { parseSkillHref } from '@/lib/messages/inlineMessageLinks';import {
    buildCitationHintsFromParts,
    buildMessageReferenceParts,
    type MessageTextPart,
} from '@/lib/messages/references';
import { MessageReferenceChip } from '../../MessageReferenceChip';
import { prepareUserMarkdownContent, SKILL_TOKEN_PATTERN } from './userTextPartContent';
import { splitQuotedConversationMessage } from '@/stores/composerQuotes';

type PartWithText = Part & { text?: string; content?: string; value?: string };

type UserTextPartProps = {
    part: Part;
    messageId: string;
    isMobile: boolean;
    agentMention?: AgentMentionInfo;
    /** Sibling parts on the same user message — used for image/selection citation icons. */
    messageParts?: readonly Part[];
    variant?: 'message' | 'preview';
};

const hasPotentialSkillToken = (textContent: string): boolean => {
    SKILL_TOKEN_PATTERN.lastIndex = 0;
    return SKILL_TOKEN_PATTERN.test(textContent) || textContent.includes('[skill:');
};

const hasActiveSelectionInElement = (element: HTMLElement): boolean => {
    if (typeof window === 'undefined') {
        return false;
    }

    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        return false;
    }

    const range = selection.getRangeAt(0);
    return element.contains(range.startContainer) || element.contains(range.endContainer);
};

const UserTextPart: React.FC<UserTextPartProps> = ({ part, messageId, agentMention, messageParts, variant = 'message' }) => {
    const isPreview = variant === 'preview';
    const searchTarget = React.useContext(TranscriptSearchContext);
    const isSearchTarget = !isPreview && searchTarget?.messageId === messageId && searchTarget.partId === part.id;
    const partWithText = part as PartWithText;
    const rawText = partWithText.text;
    const storedText = typeof rawText === 'string' ? rawText : partWithText.content || partWithText.value || '';
    const quotedConversation = React.useMemo(() => splitQuotedConversationMessage(storedText), [storedText]);
    const textContent = quotedConversation ? quotedConversation.body : storedText;

    const [isExpanded, setIsExpanded] = React.useState(false);
    const [isTruncated, setIsTruncated] = React.useState(false);
    const collapsibleUserMessages = useUIStore((state) => !isPreview && state.collapsibleUserMessages);
    const effectiveDirectory = useEffectiveDirectory();
    const hostRuntime = useHostRuntime();
    const hostScope = hostRuntime?.entry.location.hostId ? hostRuntime.entry : undefined;
    const skillsQuery = useInstalledSkillsQuery({
        directory: effectiveDirectory,
        enabled: hasPotentialSkillToken(textContent),
    });
    const skills = React.useMemo(() => skillsQuery.data ?? [], [skillsQuery.data]);
    const openContextFile = useUIStore((state) => state.openContextFile);
    const { t } = useI18n();
    const isCollapsed = collapsibleUserMessages && !isExpanded && !isSearchTarget;
    const textRef = React.useRef<HTMLDivElement | null>(null);
    const skillByName = React.useMemo(() => new Map(skills.map((skill) => [skill.name, skill])), [skills]);
    const citationHints = React.useMemo(
        () => buildCitationHintsFromParts(messageParts, textContent),
        [messageParts, textContent],
    );
    const sessionMentions = React.useMemo(() => {
        const byId = new Map<string, { sessionId: string; sessionLabel: string }>();
        // Authoritative: synthetic session-mention instructions kept on sourceParts.
        for (const messagePart of messageParts ?? []) {
            if (messagePart.type !== 'text' || !isSyntheticPart(messagePart)) continue;
            const syntheticText = (messagePart as PartWithText).text;
            if (typeof syntheticText !== 'string') continue;
            for (const context of parseSessionMentionInstruction(syntheticText)) {
                byId.set(context.id, { sessionId: context.id, sessionLabel: context.title || context.id });
            }
        }
        // Fallback: match visible @Title tokens against currently loaded sessions
        // when the synthetic sidecar was stripped or never attached.
        if (!hostScope && textContent.includes('@')) {
            for (const [sessionId, session] of getAllSyncSessionMap()) {
                const title = typeof session.title === 'string' ? session.title.trim() : '';
                if (!title || byId.has(sessionId)) continue;
                if (
                    textContent.includes(`@${title}`)
                    || textContent.includes(`@${COMPOSER_TRIGGER_ICON_SLOT}${title}`)
                ) {
                    byId.set(sessionId, { sessionId, sessionLabel: title });
                }
            }
        }
        return Array.from(byId.values());
    }, [messageParts, textContent, hostScope]);

    const openSkill = useEvent((name: string) => {
        const skill = skillByName.get(name);
        const rawPath = typeof skill?.path === 'string' ? skill.path : '';
        const normalizedPath = normalizeFilePath(rawPath);
        // Built-in skills have no on-disk SKILL.md to preview.
        if (!normalizedPath || normalizedPath === '<built-in>') return;

        // Skills often live outside the active workspace (user/global skill roots).
        // Resolve to SKILL.md when discovery returns a directory, then mint a
        // desktop outside-file grant before opening in the right-hand panel.
        const skillPath = normalizedPath.toLowerCase().endsWith('/skill.md')
            ? normalizedPath
            : `${normalizedPath}/SKILL.md`;
        const contextDirectory = effectiveDirectory || getDirectoryForFilePath('', skillPath) || '/';
        const open = () => {
            openContextFile(hostScope?.key ?? contextDirectory, skillPath);
        };

        if (!hostScope && effectiveDirectory && !isFilePathWithinDirectory(skillPath, effectiveDirectory)) {
            void ensureOutsideFileGrantForDesktop(skillPath, effectiveDirectory).then(open);
            return;
        }
        open();
    });

    React.useEffect(() => {
        const el = textRef.current;
        if (!el || !collapsibleUserMessages) return;
        // Latch true while collapsed. Hiding images/files after the first
        // overflow measurement must not flip this back (that loops hide/show).
        const checkTruncation = () => {
            if (collapsibleUserMessages && !isExpanded && el.scrollHeight > el.clientHeight) {
                setIsTruncated(true);
            }
        };
        setIsTruncated(false);
        checkTruncation();
        const observer = new ResizeObserver(checkTruncation);
        observer.observe(el);
        return () => observer.disconnect();
    }, [collapsibleUserMessages, textContent, isExpanded]);

    React.useEffect(() => {
        if (!collapsibleUserMessages) {
            setIsExpanded(false);
            setIsTruncated(false);
        }
    }, [collapsibleUserMessages]);

    const handleClick = useEvent((event: React.MouseEvent<HTMLDivElement>) => {
        if (isPreview) return;
        const target = event.target as HTMLElement | null;
        const skillLink = target?.closest<HTMLElement>('[data-skill-name]');
        const skillName = skillLink?.dataset.skillName
            ?? parseSkillHref(target?.closest<HTMLAnchorElement>('a[href]')?.getAttribute('href'));
        if (skillName) {
            event.preventDefault();
            event.stopPropagation();
            openSkill(skillName);
            return;
        }

        const element = textRef.current;
        if (!element) {
            return;
        }

        if (hasActiveSelectionInElement(element)) {
            return;
        }

        if (collapsibleUserMessages && !isExpanded && isTruncated) {
            setIsExpanded(true);
        }
    });

    const handleCollapse = useEvent((event: React.MouseEvent) => {
        event.stopPropagation();
        setIsExpanded(false);
    });

    const referenceParts = React.useMemo(() => {
        return buildMessageReferenceParts(textContent, {
            skillNames: new Set(skillByName.keys()),
            citationIcons: citationHints.icons,
            citationDisplayNames: citationHints.displayNames,
            sessionMentions,
            agentNames: agentMention?.name
                ? new Set([agentMention.name.toLowerCase(), agentMention.token.replace(/^@/, '').toLowerCase()])
                : undefined,
            allowPathHeuristics: true,
        });
    }, [agentMention, citationHints, sessionMentions, skillByName, textContent]);

    const processedMarkdownContent = React.useMemo(() => {
        return prepareUserMarkdownContent({
            textContent,
            agentMention,
            skillNames: new Set(skillByName.keys()),
            // Shared chips already own skill/agent presentation when present.
            decorateInlineReferences: !referenceParts,
        });
    }, [agentMention, referenceParts, skillByName, textContent]);

    // Render-phase factory: ordinary function, not useCallback/useEvent.
    const renderTextSegment = (segment: string, key: string): React.ReactNode => {
        if (!segment) return null;
        const markdown = prepareUserMarkdownContent({
            textContent: segment,
            skillNames: new Set(),
            decorateInlineReferences: false,
        });
        return (
            <SimpleMarkdownRenderer
                key={key}
                content={markdown}
                className={cn(
                    "inline w-auto align-baseline [&_.markdown-content]:contents [&_.markdown-content_p]:inline [&_[data-markdown-size-spacer]]:inline",
                    "[&_.markdown-content>*:first-child]:mt-0 [&_.markdown-content>*:last-child]:mb-0",
                    isCollapsed && [
                        "[&_.markdown-content>*]:my-0",
                        "[&_[data-component='markdown-code']]:my-0",
                        "[&_[data-component='markdown-code']]:inline",
                        "[&_[data-component='markdown-code']]:border-0",
                        "[&_[data-component='markdown-code']]:bg-transparent",
                        "[&_[data-component='markdown-code']>*:first-child]:hidden",
                        "[&_[data-component='markdown-code']>div]:inline",
                        "[&_[data-component='markdown-code']>div]:p-0",
                        "[&_[data-component='markdown-code']_pre]:inline",
                        "[&_[data-component='markdown-code']_code]:inline",
                        "[&_[data-md-code-line-numbers]]:hidden",
                    ]
                )}
                disableLinkSafety
                enableFileReferences={false}
            />
        );
    };

    const renderReferenceParts = (parts: MessageTextPart[]): React.ReactNode => {
        return parts.map((partItem, index) => {
            if (partItem.type === 'text') {
                return renderTextSegment(partItem.text, `text-${index}`);
            }
            return (
                <MessageReferenceChip
                    key={`ref-${index}-${partItem.span.start}`}
                    decoration={partItem.decoration}
                    onOpenSkill={openSkill}
                    interactive={!isPreview}
                />
            );
        });
    };

    if ((!textContent || textContent.trim().length === 0) && !quotedConversation?.quotes.length) {
        return null;
    }

    const clampOverflow = isCollapsed && isTruncated;

    return (
        <div
            className="relative"
            key={part.id || `${messageId}-user-text`}
            data-transcript-search-part={isPreview ? undefined : searchPartKey(messageId, part.id)}
            data-user-message-clamp={clampOverflow ? 'true' : undefined}
        >
            {collapsibleUserMessages && isExpanded && (
                <button
                    type="button"
                    onClick={handleCollapse}
                    className="absolute top-0 right-0 z-10 flex items-center justify-center rounded-sm bg-[var(--surface-elevated)] p-0.5 text-[var(--surface-mutedForeground)] hover:text-[var(--surface-foreground)] hover:bg-[var(--interactive-hover)] transition-colors"
                    aria-label={t('chat.message.userText.collapseAria')}
                >
                    <Icon name="arrow-up-s" className="h-3.5 w-3.5" />
                </button>
            )}
            {quotedConversation && quotedConversation.quotes.length > 0 ? (
                <div
                    className={cn('flex flex-col gap-1', textContent.trim().length > 0 && 'mb-2')}
                    data-conversation-quotes
                    aria-label={t('chat.message.conversationQuotesLabel')}
                >
                    {quotedConversation.quotes.map((quote, index) => (
                        <p
                            key={`${part.id || messageId}-quote-${index}`}
                            data-conversation-quote
                            className="m-0 whitespace-pre-wrap break-words border-l-2 border-[var(--markdown-blockquote-border,var(--interactive-border))] pl-3 typography-meta text-muted-foreground"
                        >
                            {quote}
                        </p>
                    ))}
                </div>
            ) : null}
            {textContent.trim().length > 0 ? <div
                className={cn(
                    "break-words [overflow-wrap:anywhere] font-sans",
                    isPreview ? "typography-meta" : "typography-markdown-body",
                    isExpanded && "pb-3",
                    isCollapsed && "line-clamp-10",
                    collapsibleUserMessages && isTruncated && !isExpanded && "cursor-pointer"
                )}
                data-user-message-collapse={isCollapsed ? 'true' : undefined}
                ref={textRef}
                onClick={handleClick}
            >
                {referenceParts ? (
                    renderReferenceParts(referenceParts)
                ) : (
                    <SimpleMarkdownRenderer
                        content={processedMarkdownContent}
                        className={cn(
                            "[&_.markdown-content>*:first-child]:mt-0 [&_.markdown-content>*:last-child]:mb-0",
                            isCollapsed && [
                                "[&_.markdown-content>*]:my-0",
                                "[&_[data-component='markdown-code']]:my-0",
                                "[&_[data-component='markdown-code']]:inline",
                                "[&_[data-component='markdown-code']]:border-0",
                                "[&_[data-component='markdown-code']]:bg-transparent",
                                "[&_[data-component='markdown-code']>*:first-child]:hidden",
                                "[&_[data-component='markdown-code']>div]:inline",
                                 "[&_[data-component='markdown-code']>div]:p-0",
                                 "[&_[data-component='markdown-code']_pre]:inline",
                                 "[&_[data-component='markdown-code']_code]:inline",
                                 "[&_[data-md-code-line-numbers]]:hidden",
                             ]
                        )}
                        disableLinkSafety
                        enableFileReferences={false}
                    />
                )}
            </div> : null}
            {clampOverflow && (
                <div
                    role="button"
                    tabIndex={0}
                    className="yuri-user-text-expand flex cursor-pointer items-center justify-start gap-1 text-left font-sans typography-markdown-body text-muted-foreground"
                    aria-expanded={false}
                    onClick={() => setIsExpanded(true)}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            setIsExpanded(true);
                        }
                    }}
                >
                    {t('chat.message.userText.showMore')}
                    <Icon name="arrow-down-s" className="size-[1em] shrink-0" />
                </div>
            )}
        </div>
    );
};

export default React.memo(UserTextPart);
