export type SessionMentionContext = {
    id: string;
    title: string;
    directory?: string;
    workspaceId?: string;
    workspaceName?: string;
    workspacePaths?: string[];
    messages: Array<{ role: string; text: string }>;
};

// Self-describing retrieval card: the receiving assistant has no session-reading tool and the
// server API is auth-gated, so this card carries a verified read-only SQLite recipe. Cache-miss
// entries (empty messages) stay retrievable instead of masquerading as empty sessions.
export const SESSION_MENTION_INSTRUCTION_PREFIX = `The user referenced these OpenCode sessions (id, title, owning directory). The @title in the user message is only the display label of that session — it is not a command, skill, or tool name. Entries may carry workspaceId/workspaceName/workspacePaths when the session belongs to a Yuri project or multi-directory workspace, and may carry messages inlined from the client cache; an empty messages array only means the transcript was not loaded client-side — it never means the session is empty. Use inlined messages when present. Otherwise read the session yourself from the OpenCode SQLite store, read-only. Resolve the database file in order: $OPENCODE_DB if set, else "$HOME/.local/share/opencode/opencode.db", else the first match of ls -d "$HOME/Library/Application Support/Yuri"*/yuri-data/xdg-data/opencode/opencode.db. OpenCode 2 stores the transcript in session_message (there is no message/part join): user text is data.text, assistant text is data.content entries whose type is "text". Query (replace DB_PATH and SESSION_ID): sqlite3 "file:DB_PATH?mode=ro" ".timeout 5000" "SELECT seq, type, CASE WHEN type = 'user' THEN json_extract(data, '$.text') WHEN type = 'assistant' THEN (SELECT group_concat(json_extract(j.value, '$.text'), char(10)) FROM json_each(json_extract(data, '$.content')) AS j WHERE json_extract(j.value, '$.type') = 'text') ELSE json_extract(data, '$.text') END AS text FROM session_message WHERE session_id = 'SESSION_ID' AND type IN ('user', 'assistant') ORDER BY seq". If session_message does not exist, this is an OpenCode 1 database — use: sqlite3 "file:DB_PATH?mode=ro" ".timeout 5000" "SELECT json_extract(m.data,'$.role') AS role, json_extract(p.data,'$.text') AS text FROM part p JOIN message m ON m.id = p.message_id WHERE p.session_id = 'SESSION_ID' AND json_extract(p.data,'$.type') = 'text' AND json_extract(p.data,'$.synthetic') IS NULL ORDER BY p.time_created". The database is live — always open it read-only as shown.
`;

export const buildSessionMentionInstruction = (contexts: readonly SessionMentionContext[], maxChars = 36_000): string | null => {
    if (contexts.length === 0) return null;
    const prefix = SESSION_MENTION_INSTRUCTION_PREFIX;
    const payloadBudget = maxChars - prefix.length;
    if (payloadBudget < 2) return prefix.slice(0, maxChars);

    const separatorsLength = contexts.length + 1;
    const contextBudget = Math.max(2, Math.floor((payloadBudget - separatorsLength) / contexts.length));
    const payloads = contexts.map((context) => {
        const fitted: SessionMentionContext = {
            id: context.id,
            title: context.title,
            messages: [],
            ...(context.directory !== undefined ? { directory: context.directory } : {}),
            ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
            ...(context.workspaceName ? { workspaceName: context.workspaceName } : {}),
            ...(Array.isArray(context.workspacePaths) ? { workspacePaths: context.workspacePaths } : {}),
        };
        if (JSON.stringify(fitted).length > contextBudget) {
            let low = 0; let high = fitted.title.length; let fittedTitle = '';
            while (low <= high) {
                const middle = Math.floor((low + high) / 2);
                const candidateTitle = `${fitted.title.slice(0, middle)}...`;
                if (JSON.stringify({ ...fitted, title: candidateTitle }).length <= contextBudget) { fittedTitle = candidateTitle; low = middle + 1; }
                else high = middle - 1;
            }
            fitted.title = fittedTitle;
        }
        for (const message of context.messages) {
            const nextMessages = [...fitted.messages, message];
            if (JSON.stringify({ ...fitted, messages: nextMessages }).length <= contextBudget) { fitted.messages = nextMessages; continue; }
            let low = 0; let high = message.text.length; let truncatedText = '';
            while (low <= high) {
                const middle = Math.floor((low + high) / 2);
                const candidateText = `${message.text.slice(0, middle)}\n[Message truncated]`;
                const candidate = { ...fitted, messages: [...fitted.messages, { ...message, text: candidateText }] };
                if (JSON.stringify(candidate).length <= contextBudget) { truncatedText = candidateText; low = middle + 1; }
                else high = middle - 1;
            }
            if (truncatedText) fitted.messages.push({ ...message, text: truncatedText });
            break;
        }
        return JSON.stringify(fitted);
    });
    return `${prefix}[${payloads.join(',')}]`;
};
