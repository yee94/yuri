import { getSyncMessages, getSyncParts, getSyncSessions, resolveMaterializedSessionDirectory } from '@/sync/sync-refs';
import { ensureTranscriptInitial, fetchTranscriptPreviousPage, getTranscriptRepository, transcriptScope } from '@/sync/transcript-repository-runtime';
import { isSyntheticPart } from '@/lib/messages/synthetic';
import type { ComposerReferenceSemantic } from './extensions';
import type { ComposerSendPlan } from './send-plan';
import type { AttachedFile } from '@/stores/types/sessionTypes';
import { buildSessionMentionInstruction, SESSION_MENTION_INSTRUCTION_PREFIX, type SessionMentionContext } from './session-mention-instruction';
export { buildSessionMentionInstruction, type SessionMentionContext } from './session-mention-instruction';
export { stripSessionMentionInstruction } from './session-mention-display';

export type AuthoredDeliveryResult = {
    text: string;
    agent?: string;
    attachments?: AttachedFile[];
    semantics?: ComposerReferenceSemantic[];
};

/** Compiles authored chunks while preserving generated references and payloads exactly. */
export const compileAuthoredDeliveryPlan = (
    plan: ComposerSendPlan,
    compileAuthored: (text: string) => AuthoredDeliveryResult,
): { text: string; agent?: string; attachments: AttachedFile[]; semantics: ComposerReferenceSemantic[] } => {
    let agent: string | undefined;
    const attachments: AttachedFile[] = [];
    const semantics = [...plan.semantics];
    const text = plan.chunks.map((chunk, index) => {
        if (chunk.provenance !== 'authored') return chunk.text;
        let authored = chunk.text;
        if (index === 0) authored = authored.replace(/^\n+/, '');
        if (index === plan.chunks.length - 1) authored = authored.replace(/\n+$/, '');
        const compiled = compileAuthored(authored);
        agent ??= compiled.agent;
        attachments.push(...(compiled.attachments ?? []));
        semantics.push(...(compiled.semantics ?? []));
        return compiled.text;
    }).join('');
    return { text, agent, attachments: dedupeDeliveryAttachments(attachments), semantics };
};

export const dedupeDeliveryAttachments = (attachments: readonly AttachedFile[]): AttachedFile[] => {
    const seen = new Set<string>();
    return attachments.filter((attachment) => {
        const serverPath = attachment.serverPath?.replace(/\\/g, '/').replace(/\/+/g, '/');
        const key = serverPath ? `path:${serverPath}` : `id:${attachment.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};

export const parseSessionMentionInstruction = (text: string): SessionMentionContext[] => {
    if (!text.startsWith(SESSION_MENTION_INSTRUCTION_PREFIX)) return [];
    try {
        const value: unknown = JSON.parse(text.slice(SESSION_MENTION_INSTRUCTION_PREFIX.length));
        if (!Array.isArray(value)) return [];
        return value.flatMap((item) => {
            if (!item || typeof item !== 'object') return [];
            const candidate = item as { id?: unknown; title?: unknown; directory?: unknown; messages?: unknown };
            if (typeof candidate.id !== 'string' || typeof candidate.title !== 'string') return [];
            const directory = typeof candidate.directory === 'string' ? candidate.directory : undefined;
            const messages = Array.isArray(candidate.messages) ? candidate.messages.flatMap((message) => {
                if (!message || typeof message !== 'object') return [];
                const entry = message as { role?: unknown; text?: unknown };
                return typeof entry.role === 'string' && typeof entry.text === 'string'
                    ? [{ role: entry.role, text: entry.text }]
                    : [];
            }) : [];
            return [{ id: candidate.id, title: candidate.title, ...(directory !== undefined ? { directory } : {}), messages }];
        });
    } catch {
        return [];
    }
};

export const buildSkillMentionInstruction = (skillNames: readonly string[]): string | null => {
    if (skillNames.length === 0) return null;
    return skillNames.map((name) => `[skill:${name}]`).join(' ');
};

export const partitionComposerSemantics = (semantics: readonly ComposerReferenceSemantic[]) => {
    const sessionIds: string[] = [], skillNames: string[] = [], attachmentRefIDs: string[] = [];
    const seen = { session: new Set<string>(), skill: new Set<string>(), attachment: new Set<string>() };
    for (const semantic of semantics) {
        switch (semantic.type) {
            case 'session':
                if (semantic.target) throw new Error('Remote session references require an explicit Host delivery boundary');
                if (!seen.session.has(semantic.sessionId)) { seen.session.add(semantic.sessionId); sessionIds.push(semantic.sessionId); } break;
            case 'skill': if (!seen.skill.has(semantic.skillName)) { seen.skill.add(semantic.skillName); skillNames.push(semantic.skillName); } break;
            case 'attachment': if (!seen.attachment.has(semantic.attachmentRefID)) { seen.attachment.add(semantic.attachmentRefID); attachmentRefIDs.push(semantic.attachmentRefID); } break;
        }
    }
    return { sessionIds, skillNames, attachmentRefIDs };
};

/** Resolves semantic delivery at the owner boundary from the loaded directory snapshot. */
export const buildComposerSemanticParts = (semantics: readonly ComposerReferenceSemantic[], directory: string): Array<{ text: string; synthetic: true }> => {
    const { sessionIds, skillNames } = partitionComposerSemantics(semantics);
    const directories = new Map(semantics.flatMap((reference) => reference.type === 'session' && reference.directory ? [[reference.sessionId, reference.directory] as const] : []));
    const contexts: SessionMentionContext[] = sessionIds.map((sessionId) => {
        const sessionDirectory = directories.get(sessionId) ?? resolveMaterializedSessionDirectory(sessionId, directory);
        const session = sessionDirectory
            ? getSyncSessions(sessionDirectory).find((candidate) => candidate.id === sessionId)
            : undefined;
        const messages = sessionDirectory ? getSyncMessages(sessionId, sessionDirectory).flatMap((message) => {
            const text = getSyncParts(message.id, sessionDirectory).filter((part) => part.type === 'text' && !isSyntheticPart(part)).map((part) => 'text' in part && typeof part.text === 'string' ? part.text : '').filter(Boolean).join('\n');
            return text ? [{ role: message.role, text }] : [];
        }) : [];
        return {
            id: sessionId,
            title: session?.title || sessionId,
            ...(sessionDirectory ? { directory: sessionDirectory } : {}),
            messages,
        };
    });
    const parts: Array<{ text: string; synthetic: true }> = [];
    const skill = buildSkillMentionInstruction(skillNames);
    if (skill) parts.push({ text: skill, synthetic: true });
    const session = buildSessionMentionInstruction(contexts);
    if (session) parts.push({ text: session, synthetic: true });
    return parts;
};

/** Hard bounds for send-time referenced-transcript hydration. */
const SESSION_MENTION_HYDRATION_MAX_PAGES = 50;
const SESSION_MENTION_HYDRATION_MAX_CHARS = 150_000;

const measureTranscriptTextChars = (data: { partsByMessageID: Readonly<Record<string, readonly unknown[]>> }): number => {
    let chars = 0;
    for (const parts of Object.values(data.partsByMessageID)) {
        for (const part of parts) {
            const candidate = part as { type?: unknown; text?: unknown };
            if (candidate.type === 'text' && !isSyntheticPart(candidate as Parameters<typeof isSyntheticPart>[0]) && typeof candidate.text === 'string') chars += candidate.text.length;
        }
    }
    return chars;
};

/**
 * Ensures every referenced session's transcript is hydrated before the send
 * boundary builds session mention parts. Progressive hydration only guarantees
 * the viewed session's tail, so an unopened/evicted referenced session would
 * otherwise serialize as `messages: []` — an empty cache masquerading as an
 * authoritative empty transcript. Fetch failures propagate so senders can
 * surface them instead of silently shipping empty context.
 */
export const ensureSessionMentionTranscripts = async (
    semantics: readonly ComposerReferenceSemantic[],
    directory: string,
    options?: { maxPages?: number; maxChars?: number },
): Promise<void> => {
    const { sessionIds } = partitionComposerSemantics(semantics);
    const directories = new Map(semantics.flatMap((reference) => reference.type === 'session' && reference.directory ? [[reference.sessionId, reference.directory] as const] : []));
    if (sessionIds.length === 0) return;
    const repository = getTranscriptRepository();
    if (!repository) return;
    const maxPages = options?.maxPages ?? SESSION_MENTION_HYDRATION_MAX_PAGES;
    const maxChars = options?.maxChars ?? SESSION_MENTION_HYDRATION_MAX_CHARS;
    await Promise.all(sessionIds.map(async (sessionId) => {
        const sessionDirectory = directories.get(sessionId) ?? resolveMaterializedSessionDirectory(sessionId, directory);
        if (!sessionDirectory) return;
        const scope = transcriptScope(sessionDirectory, sessionId);
        let data = repository.getTranscript(scope);
        if (data.messageOrder.length === 0) {
            await ensureTranscriptInitial(sessionDirectory, sessionId);
            data = repository.getTranscript(scope);
        }
        let pages = 0;
        while (
            !repository.getPagination(scope).isComplete
            && pages < maxPages
            && measureTranscriptTextChars(data) < maxChars
        ) {
            await fetchTranscriptPreviousPage(sessionDirectory, sessionId);
            data = repository.getTranscript(scope);
            pages += 1;
        }
    }));
};
