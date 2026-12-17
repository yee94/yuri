import { isNpmScopedPackageMention } from '../../search/fileMentionSearch';
import { DRAFT_COMPOSER_TRIGGER_ICON_SLOT, draftComposerSkillIdTokenPattern } from '../../../sync/input-draft-types';
import { stripComposerTriggerIconSlot } from '../../../composer/inline-visual';
import { buildAgentHref, buildSkillHref } from '../inlineMessageLinks';
import { findLongestConfirmedSpacedMention, readSpacedPastedFileMention } from './spacedFileMention';
import type {
    MessageReferenceDecoration,
    MessageReferenceSpan,
    MessageReferenceStrategy,
} from './types';

export const MESSAGE_REFERENCE_CLASS = 'text-[var(--primary)]';
const SKILL_REFERENCE_CLASS = 'text-[var(--chat-composer-skill,var(--primary))]';

const IMAGE_FILENAME_PATTERN = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic|heif|tiff?)$/i;
/** Optional reserved icon em-space between `/` and the name (composer chip source). */
const SLASH_TOKEN_PATTERN = /(^|\s)\/(\u2003)?([A-Za-z0-9][A-Za-z0-9_-]*)/g;
const CANONICAL_SKILL_PATTERN = draftComposerSkillIdTokenPattern();
const CANONICAL_COMMAND_PATTERN = /\[command:([^\]\r\n]+)\]/g;
const JSON_STRING_PATTERN = '"(?:[^"\\\\\\r\\n]|\\\\.)*"';
const SESSION_BOUNDARY_BEFORE = '[\\s([{\\u3000（【《「『]';
const SESSION_BOUNDARY_AFTER = '[\\s)\\]},.!?;:\\u3000，。！？；：、）】》」』]';
const SESSION_TOKEN_PATTERN = new RegExp(`(^|${SESSION_BOUNDARY_BEFORE})(@session:(\\{"sessionID":${JSON_STRING_PATTERN}(?:,"directory":${JSON_STRING_PATTERN})?(?:,"target":\\{"hubId":${JSON_STRING_PATTERN},"hostId":${JSON_STRING_PATTERN},"instanceId":${JSON_STRING_PATTERN}\\})?\\}|[A-Za-z0-9_-]+))(?=$|${SESSION_BOUNDARY_AFTER})`, 'g');
const parseSessionReferenceToken = (rawToken: string): { sessionId: string; directory?: string } | null => {
    if (/^[A-Za-z0-9_-]+$/.test(rawToken)) return { sessionId: rawToken };
    try {
        const parsed = JSON.parse(rawToken) as { sessionID?: unknown; directory?: unknown };
        if (typeof parsed.sessionID !== 'string' || !/^[A-Za-z0-9_-]+$/.test(parsed.sessionID)) return null;
        const directory = typeof parsed.directory === 'string' && parsed.directory.trim() ? parsed.directory : undefined;
        return { sessionId: parsed.sessionID, ...(directory ? { directory } : {}) };
    } catch {
        return null;
    }
};
const MENTION_PATTERN = /@([^\s]+)/g;
/** Composer may persist the reserved icon slot between `@` and the session label. */
const SESSION_VISIBLE_SLOT = DRAFT_COMPOSER_TRIGGER_ICON_SLOT;

const commandNameFromReference = (reference: string): string => (
    reference.replaceAll('\\', '/').split('/').at(-1)?.replace(/\.md$/, '') ?? ''
);

const normalizeFilenameKey = (filename: string): string => filename.trim().toLowerCase();

const isBoundaryBefore = (text: string, index: number): boolean => {
    const charBefore = index > 0 ? text[index - 1] : null;
    return !charBefore || /(\s|\(|\)|\[|\]|\{|\}|"|'|`|,|\.|;|:)/.test(charBefore);
};

const looksLikeFilePath = (mention: string): boolean => (
    !isNpmScopedPackageMention(mention)
    && (mention.includes('/') || mention.includes('\\') || mention.includes('.'))
);

const pushSpan = (
    spans: MessageReferenceSpan[],
    span: MessageReferenceSpan,
): void => {
    spans.push(span);
};

export const skillReferenceStrategy: MessageReferenceStrategy = {
    kind: 'skill',
    priority: 120,
    shouldScan: (text) => text.includes('/') || text.includes('@') || text.includes('[skill:'),
    detect: (text, context) => {
        const spans: MessageReferenceSpan[] = [];
        const known = context.skillNames;

        // Canonical tags are durable wire form — always decorate them even if the
        // skill was uninstalled later. Slash tokens still require a known name.
        CANONICAL_SKILL_PATTERN.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = CANONICAL_SKILL_PATTERN.exec(text)) !== null) {
            const skillName = match[1];
            pushSpan(spans, {
                start: match.index,
                end: match.index + match[0].length,
                kind: 'skill',
                raw: match[0],
                label: `@${skillName}`,
                payload: { kind: 'skill', skillName },
            });
        }

        if (!known || known.size === 0) return spans;

        const knownLower = new Map(Array.from(known, (name) => [name.toLowerCase(), name]));
        SLASH_TOKEN_PATTERN.lastIndex = 0;
        while ((match = SLASH_TOKEN_PATTERN.exec(text)) !== null) {
            const slot = match[2] ?? '';
            const token = match[3] || '';
            const skillName = knownLower.get(token.toLowerCase());
            if (!skillName) continue;
            const start = match.index + match[1].length;
            const end = start + 1 + slot.length + token.length;
            // Prefer canonical `[skill:…]` when both forms somehow overlap.
            if (spans.some((span) => span.start < end && span.end > start)) continue;
            pushSpan(spans, {
                start,
                end,
                kind: 'skill',
                raw: text.slice(start, end),
                label: `/${skillName}`,
                payload: { kind: 'skill', skillName },
            });
        }

        const agentNames = context.agentNames;
        const atPattern = /(^|\s)@(\u2003)?([^\s)\]},.!?;:]+)(?=$|[\s)\]},.!?;:])/gu;
        while ((match = atPattern.exec(text)) !== null) {
            const slot = match[2] ?? '';
            const token = match[3] || '';
            const skillName = knownLower.get(token.toLowerCase());
            if (!skillName || agentNames?.has(token.toLowerCase())) continue;
            const start = match.index + match[1].length;
            const end = start + 1 + slot.length + token.length;
            if (spans.some((span) => span.start < end && span.end > start)) continue;
            pushSpan(spans, {
                start,
                end,
                kind: 'skill',
                raw: text.slice(start, end),
                label: `@${skillName}`,
                payload: { kind: 'skill', skillName },
            });
        }

        return spans;
    },
    decorate: (span) => {
        const skillName = span.payload.kind === 'skill' ? span.payload.skillName : span.label.slice(1);
        return {
            kind: 'skill',
            label: span.label,
            icon: 'book-open',
            className: SKILL_REFERENCE_CLASS,
            href: buildSkillHref(skillName),
            skillName,
        };
    },
};

export const commandReferenceStrategy: MessageReferenceStrategy = {
    kind: 'command',
    priority: 115,
    shouldScan: (text, context) => text.includes('[command:') || (Boolean(context.commandNames?.size) && text.includes('/')),
    detect: (text, context) => {
        const spans: MessageReferenceSpan[] = [];

        CANONICAL_COMMAND_PATTERN.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = CANONICAL_COMMAND_PATTERN.exec(text)) !== null) {
            const reference = match[1];
            const commandName = commandNameFromReference(reference);
            if (!commandName) continue;
            pushSpan(spans, {
                start: match.index,
                end: match.index + match[0].length,
                kind: 'command',
                raw: match[0],
                label: `/${commandName}`,
                payload: { kind: 'command', commandName, reference },
            });
        }

        const known = context.commandNames;
        if (!known || known.size === 0) return spans;
        const knownLower = new Map(Array.from(known, (name) => [name.toLowerCase(), name]));
        SLASH_TOKEN_PATTERN.lastIndex = 0;
        while ((match = SLASH_TOKEN_PATTERN.exec(text)) !== null) {
            const slot = match[2] ?? '';
            const token = match[3] || '';
            const commandName = knownLower.get(token.toLowerCase());
            if (!commandName) continue;
            const start = match.index + match[1].length;
            const end = start + 1 + slot.length + token.length;
            if (spans.some((span) => span.start < end && span.end > start)) continue;
            pushSpan(spans, {
                start,
                end,
                kind: 'command',
                raw: text.slice(start, end),
                label: `/${commandName}`,
                payload: { kind: 'command', commandName },
            });
        }

        return spans;
    },
    decorate: (span) => ({
        kind: 'command',
        label: span.label,
        icon: 'command',
        className: MESSAGE_REFERENCE_CLASS,
    }),
};

export const citationReferenceStrategy: MessageReferenceStrategy = {
    kind: 'image',
    priority: 110,
    shouldScan: (text) => text.includes('['),
    detect: (text, context) => {
        const spans: MessageReferenceSpan[] = [];
        let cursor = 0;
        while (cursor < text.length) {
            const start = text.indexOf('[', cursor);
            if (start === -1) break;
            const end = text.indexOf(']', start + 1);
            if (end === -1) break;
            // Skip markdown links: [label](url)
            if (text[end + 1] === '(') {
                cursor = end + 1;
                continue;
            }

            const filename = stripComposerTriggerIconSlot(text.slice(start + 1, end)).trim();
            const key = normalizeFilenameKey(filename);
            const configured = context.citationIcons?.get(key);
            const inferredImage = !configured && IMAGE_FILENAME_PATTERN.test(filename);
            const iconKind = configured ?? (inferredImage ? 'image' : null);
            if (!iconKind) {
                cursor = end + 1;
                continue;
            }
            const label = context.citationDisplayNames?.get(key)
                ?? (iconKind === 'image' ? filename.replaceAll('\\', '/').split('/').at(-1) || filename : filename);

            pushSpan(spans, {
                start,
                end: end + 1,
                kind: iconKind,
                raw: text.slice(start, end + 1),
                label,
                payload: iconKind === 'image'
                    ? { kind: 'image', filename: label }
                    : { kind: 'attachment', filename: label },
            });
            cursor = end + 1;
        }
        return spans;
    },
    decorate: (span) => {
        const filename = span.payload.kind === 'image' || span.payload.kind === 'attachment'
            ? span.payload.filename
            : span.label;
        return {
            kind: span.kind === 'attachment' ? 'attachment' : 'image',
            label: filename,
            icon: span.kind === 'attachment' ? 'attachment-2' : 'file-image',
            className: MESSAGE_REFERENCE_CLASS,
            filename,
        };
    },
};

export const sessionReferenceStrategy: MessageReferenceStrategy = {
    kind: 'session',
    priority: 105,
    shouldScan: (text) => text.includes('@'),
    detect: (text, context) => {
        const spans: MessageReferenceSpan[] = [];
        SESSION_TOKEN_PATTERN.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = SESSION_TOKEN_PATTERN.exec(text)) !== null) {
            const parsed = parseSessionReferenceToken(match[3]);
            if (!parsed) continue;
            const { sessionId, directory } = parsed;
            const start = match.index + match[1].length;
            const end = start + match[2].length;
            const sessionLabel = context.sessionTitles?.get(sessionId) ?? sessionId;
            pushSpan(spans, {
                start,
                end,
                kind: 'session',
                raw: text.slice(start, end),
                label: sessionLabel,
                payload: { kind: 'session', sessionId, sessionLabel, ...(directory ? { directory } : {}) },
            });
        }

        const visibleMentions = [...(context.sessionMentions ?? [])]
            .filter((mention) => mention.sessionLabel.length > 0)
            .sort((left, right) => right.sessionLabel.length - left.sessionLabel.length);
        for (const mention of visibleMentions) {
            // Prefer the reserved-slot form first so `@␠Label` wins over a bare `@Label` prefix.
            const tokens = [
                `@${SESSION_VISIBLE_SLOT}${mention.sessionLabel}`,
                `@${mention.sessionLabel}`,
            ];
            for (const token of tokens) {
                let start = text.indexOf(token);
                while (start !== -1) {
                    const end = start + token.length;
                    const boundaryBefore = start === 0 || /[\s([{\u3000（【《「『]/.test(text[start - 1]);
                    const boundaryAfter = end === text.length || /[\s)\]},.!?;:\u3000，。！？；：、）】》」』]/.test(text[end]);
                    const overlaps = spans.some((span) => span.start < end && span.end > start);
                    if (boundaryBefore && boundaryAfter && !overlaps) {
                        pushSpan(spans, {
                            start,
                            end,
                            kind: 'session',
                            raw: text.slice(start, end),
                            label: mention.sessionLabel,
                            payload: {
                                kind: 'session',
                                sessionId: mention.sessionId,
                                sessionLabel: mention.sessionLabel,
                                ...(mention.directory ? { directory: mention.directory } : {}),
                            },
                        });
                    }
                    start = text.indexOf(token, end);
                }
            }
        }
        return spans;
    },
    decorate: (span) => {
        const sessionId = span.payload.kind === 'session' ? span.payload.sessionId : undefined;
        const sessionLabel = span.payload.kind === 'session' ? span.payload.sessionLabel : span.label;
        const sessionDirectory = span.payload.kind === 'session' ? span.payload.directory : undefined;
        return {
            kind: 'session',
            label: sessionLabel,
            icon: 'chat-thread',
            className: MESSAGE_REFERENCE_CLASS,
            sessionId,
            ...(sessionDirectory ? { sessionDirectory } : {}),
        };
    },
};

export const mentionReferenceStrategy: MessageReferenceStrategy = {
    kind: 'file',
    priority: 100,
    shouldScan: (text) => text.includes('@'),
    detect: (text, context) => {
        const spans: MessageReferenceSpan[] = [];
        const agentNames = context.agentNames;
        const filePaths = context.filePaths;
        const allowPathHeuristics = context.allowPathHeuristics === true;

        MENTION_PATTERN.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = MENTION_PATTERN.exec(text)) !== null) {
            const start = match.index;
            if (!isBoundaryBefore(text, start)) continue;
            if (match[1].startsWith('session:')) continue;

            // Same rule as composer paste: a confirmed or absolute path may contain spaces.
            // Stop at the extension so following prose stays plain text.
            const spaced = findLongestConfirmedSpacedMention(text, start, filePaths)
                ?? (allowPathHeuristics ? readSpacedPastedFileMention(text, start) : null);
            if (spaced && (spaced.value.includes(' ') || spaced.value.includes('\t'))) {
                const raw = text.slice(start, spaced.end);
                pushSpan(spans, {
                    start,
                    end: spaced.end,
                    kind: 'file',
                    raw,
                    label: raw,
                    payload: { kind: 'file', path: spaced.value },
                });
                MENTION_PATTERN.lastIndex = spaced.end;
                continue;
            }

            const mention = match[1].trim().replace(/[),.;:!?`"'>]+$/g, '');
            if (!mention) continue;
            const end = start + 1 + mention.length;
            const raw = text.slice(start, end);

            if (agentNames?.has(mention.toLowerCase())) {
                pushSpan(spans, {
                    start,
                    end,
                    kind: 'agent',
                    raw,
                    label: raw,
                    payload: { kind: 'agent', agentName: mention },
                });
                continue;
            }

            const normalized = mention.replace(/\\/g, '/').replace(/^\.\//, '');
            const confirmed = filePaths?.has(mention)
                || filePaths?.has(normalized)
                || filePaths?.has(normalized.replace(/^\/+/, ''));
            if (confirmed || (allowPathHeuristics && looksLikeFilePath(mention))) {
                pushSpan(spans, {
                    start,
                    end,
                    kind: 'file',
                    raw,
                    label: raw,
                    payload: { kind: 'file', path: mention },
                });
            }
        }
        return spans;
    },
    decorate: (span) => {
        if (span.kind === 'agent' && span.payload.kind === 'agent') {
            return {
                kind: 'agent',
                label: span.label,
                icon: 'ai-agent',
                className: MESSAGE_REFERENCE_CLASS,
                href: buildAgentHref(span.payload.agentName),
                agentName: span.payload.agentName,
            };
        }
        const path = span.payload.kind === 'file' ? span.payload.path : span.label.replace(/^@/, '');
        return {
            kind: 'file',
            label: span.label,
            icon: path.endsWith('/') ? 'folder' : 'file',
            className: MESSAGE_REFERENCE_CLASS,
            path,
        };
    },
};

/** Ordered strategy list — priority still decides overlap winners. */
export const DEFAULT_MESSAGE_REFERENCE_STRATEGIES: readonly MessageReferenceStrategy[] = [
    skillReferenceStrategy,
    commandReferenceStrategy,
    citationReferenceStrategy,
    sessionReferenceStrategy,
    mentionReferenceStrategy,
];

export const decorateMessageReference = (
    span: MessageReferenceSpan,
    strategies: readonly MessageReferenceStrategy[] = DEFAULT_MESSAGE_REFERENCE_STRATEGIES,
): MessageReferenceDecoration => {
    const strategy = strategies.find((item) => item.kind === span.kind)
        ?? strategies.find((item) => item.decorate(span).kind === span.kind);
    if (strategy) return strategy.decorate(span);
    // Citation strategy owns both image and attachment kinds.
    if (span.kind === 'image' || span.kind === 'attachment') {
        return citationReferenceStrategy.decorate(span);
    }
    if (span.kind === 'agent') {
        return mentionReferenceStrategy.decorate(span);
    }
    return {
        kind: span.kind,
        label: span.label,
        icon: null,
        className: MESSAGE_REFERENCE_CLASS,
    };
};
