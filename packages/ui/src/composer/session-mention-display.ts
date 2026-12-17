import type { SessionMentionContext } from './session-mention-instruction';

const SESSION_MENTION_DISPLAY_MARKER = 'The user referenced these OpenCode sessions (id, title, owning directory).';

const findJsonArrayEnd = (text: string, open: number): number => {
    if (text[open] !== '[') return -1;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let index = open; index < text.length; index += 1) {
        const char = text[index];
        if (inString) {
            if (escape) { escape = false; continue; }
            if (char === '\\') { escape = true; continue; }
            if (char === '"') inString = false;
            continue;
        }
        if (char === '"') { inString = true; continue; }
        if (char === '[') depth += 1;
        else if (char === ']') {
            depth -= 1;
            if (depth === 0) return index;
        }
    }
    return -1;
};

/** Drop the model-only session retrieval card, including when OpenCode 2 joins it onto authored text. */
export const stripSessionMentionInstruction = (text: string): string => {
    let result = text;
    let index = result.indexOf(SESSION_MENTION_DISPLAY_MARKER);
    while (index !== -1) {
        const jsonStart = result.indexOf('[', index + SESSION_MENTION_DISPLAY_MARKER.length);
        const close = jsonStart === -1 ? -1 : findJsonArrayEnd(result, jsonStart);
        const end = close === -1 ? result.length : close + 1;
        const before = result.slice(0, index).replace(/[ \t]*\n*$/, '');
        const after = result.slice(end).replace(/^\n+/, '');
        result = before.length > 0 && after.length > 0 ? `${before}\n${after}` : `${before}${after}`;
        index = result.indexOf(SESSION_MENTION_DISPLAY_MARKER);
    }
    return result;
};

const parseSessionMentionContextEntry = (item: unknown): SessionMentionContext | null => {
    if (!item || typeof item !== 'object') return null;
    const candidate = item as {
        id?: unknown;
        title?: unknown;
        directory?: unknown;
        workspaceId?: unknown;
        workspaceName?: unknown;
        workspacePaths?: unknown;
        messages?: unknown;
    };
    if (typeof candidate.id !== 'string' || typeof candidate.title !== 'string') return null;
    const directory = typeof candidate.directory === 'string' ? candidate.directory : undefined;
    const workspaceId = typeof candidate.workspaceId === 'string' && candidate.workspaceId.trim() ? candidate.workspaceId.trim() : undefined;
    const workspaceName = typeof candidate.workspaceName === 'string' && candidate.workspaceName.trim() ? candidate.workspaceName.trim() : undefined;
    const workspacePaths = Array.isArray(candidate.workspacePaths) && candidate.workspacePaths.every((p) => typeof p === 'string')
        ? (candidate.workspacePaths as string[])
        : undefined;
    const messages = Array.isArray(candidate.messages) ? candidate.messages.flatMap((message) => {
        if (!message || typeof message !== 'object') return [];
        const entry = message as { role?: unknown; text?: unknown };
        return typeof entry.role === 'string' && typeof entry.text === 'string'
            ? [{ role: entry.role, text: entry.text }]
            : [];
    }) : [];
    return {
        id: candidate.id,
        title: candidate.title,
        ...(directory !== undefined ? { directory } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(workspaceName ? { workspaceName } : {}),
        ...(workspacePaths ? { workspacePaths } : {}),
        messages,
    };
};

/** Recover session mention metadata from standalone synthetic instructions or OpenCode 2 joined text. */
export const parseSessionMentionInstruction = (text: string): SessionMentionContext[] => {
    const contexts: SessionMentionContext[] = [];
    let searchFrom = 0;
    while (searchFrom < text.length) {
        const index = text.indexOf(SESSION_MENTION_DISPLAY_MARKER, searchFrom);
        if (index === -1) break;
        const jsonStart = text.indexOf('[', index + SESSION_MENTION_DISPLAY_MARKER.length);
        if (jsonStart === -1) break;
        const close = findJsonArrayEnd(text, jsonStart);
        if (close === -1) break;
        try {
            const value: unknown = JSON.parse(text.slice(jsonStart, close + 1));
            if (Array.isArray(value)) {
                for (const item of value) {
                    const parsed = parseSessionMentionContextEntry(item);
                    if (parsed) contexts.push(parsed);
                }
            }
        } catch {
            // Ignore malformed JSON segments while scanning for valid instruction cards.
        }
        searchFrom = close + 1;
    }
    return contexts;
};
