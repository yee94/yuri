import { describe, expect, test } from 'vitest';
import type { Message, Part } from '@/lib/opencode/v2-types';
import { projectTurnRecords } from './projectTurnRecords';
import type { ChatMessageEntry } from './types';

function createMessageEntry({
    id,
    role,
    parentID,
    createdAt,
    completedAt,
    finish,
    error,
    parts,
}: {
    id: string;
    role: 'user' | 'assistant' | 'system';
    parentID?: string;
    createdAt: number;
    completedAt?: number;
    finish?: string;
    error?: unknown;
    parts?: Part[];
}): ChatMessageEntry {
    return {
        info: {
            id,
            role,
            ...(parentID ? { parentID } : {}),
            ...(finish !== undefined ? { finish } : {}),
            ...(error !== undefined ? { error } : {}),
            time: {
                created: createdAt,
                ...(typeof completedAt === 'number' ? { completed: completedAt } : {}),
            },
        } as Message,
        parts: parts ?? ([] as Part[]),
    };
}

describe('projectTurnRecords', () => {
    test('groups assistant replies under their parent user turn', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });

        const projection = projectTurnRecords([user, assistant]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('keeps out-of-order assistant replies attached to their parent user turn', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });

        const projection = projectTurnRecords([user1, assistant1, assistant2, user2]);

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.turns[1]?.turnId).toBe('u2');
        expect(projection.turns[1]?.assistantMessageIds).toEqual(['a2']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('does not render assistant replies while their parent user turn is missing', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, assistant2]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.turnId).toBe('u1');
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.ungroupedMessageIds.has('a2')).toBe(false);
        expect(projection.indexes.messageToTurnId.has('a2')).toBe(false);
    });

    test('attaches parentless v2 assistant messages to the preceding user turn', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2, finish: 'error' });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 4 });

        const projection = projectTurnRecords([user1, assistant1, user2, assistant2]);

        expect(projection.turns).toHaveLength(2);
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1']);
        expect(projection.turns[1]?.assistantMessageIds).toEqual(['a2']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test.each([1, 2])('checkpoint and parentless replies keep source-order ownership when the next user clock is %s', (nextCreated) => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const before = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });
        const checkpoint: ChatMessageEntry = {
            info: { id: 'c1', role: 'assistant', clientRole: 'compaction', time: { created: 2 } } as Message,
            parts: [{ id: 'c1:compaction', type: 'compaction', status: 'completed', reason: 'auto' } as Part],
        };
        const after = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 2 });
        const nextUser = createMessageEntry({ id: 'u2', role: 'user', createdAt: nextCreated });
        const projection = projectTurnRecords([user, before, checkpoint, after, nextUser], { showTextJustificationActivity: true });
        expect(projection.turns[0].messages.map(record => record.messageId)).toEqual(['u1', 'a1', 'c1', 'a2']);
        expect(projection.turns[1].assistantMessageIds).toEqual([]);
    });

    test('a parentless assistant before the first loaded user owns a partial turn', () => {
        const leading = createMessageEntry({ id: 'a0', role: 'assistant', createdAt: 2 });
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const projection = projectTurnRecords([leading, user]);
        expect(projection.ungroupedMessageIds.has('a0')).toBe(false);
        expect(projection.turns[0].userMessage).toBeUndefined();
        expect(projection.turns[0].assistantMessageIds).toEqual(['a0']);
        expect(projection.turns[1].assistantMessageIds).toEqual([]);
    });

    test('keeps v2 native synthetic notices inside the current turn instead of splitting it', () => {
        const notice = (id: string, createdAt: number): ChatMessageEntry => ({
            info: { id, role: 'user', nativeType: 'synthetic', time: { created: createdAt } } as unknown as Message,
            parts: [{ id: `${id}:text:0`, type: 'text', text: '<subagent state="completed">', synthetic: true } as unknown as Part],
        });
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const background = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 3, finish: 'stop', completedAt: 4 });
        const firstResult = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 11, finish: 'stop', completedAt: 12 });
        const streaming = createMessageEntry({ id: 'a3', role: 'assistant', createdAt: 21 });

        // Notice ids are minted at backgrounding, so they sort before the replies they precede.
        const projection = projectTurnRecords([
            user,
            notice('n0', 2),
            background,
            notice('n1', 10),
            firstResult,
            notice('n2', 20),
            streaming,
        ]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0]?.assistantMessageIds).toEqual(['a1', 'a2', 'a3']);
        expect(projection.turns[0]?.messages.map((record) => record.messageId)).toEqual(['u1', 'n0', 'a1', 'n1', 'a2', 'n2', 'a3']);
        expect(projection.indexes.messageToTurnId.get('n1')).toBe('u1');
        expect(projection.indexes.messageMetaById.get('n1')).toMatchObject({ isAssistantMessage: false, isUserMessage: false });
        expect(projection.lastTurnMessageIds.has('n2')).toBe(true);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    const backgroundResult = (id: string, createdAt: number): ChatMessageEntry => ({
        info: { id, role: 'user', nativeType: 'synthetic', time: { created: createdAt } } as unknown as Message,
        parts: [{ id: `${id}:text:0`, type: 'text', text: '<background-result kind="subagent">', synthetic: true } as unknown as Part],
    });
    const textStep = (id: string, createdAt: number, extra: { parentID?: string; finish?: string } = {}) => createMessageEntry({
        id,
        role: 'assistant',
        createdAt,
        completedAt: createdAt + 1,
        finish: 'stop',
        parts: [{ id: `${id}:text`, type: 'text', text: id } as unknown as Part],
        ...extra,
    });

    // The second case carries a notice id and clock minted before the answer it follows.
    test.each([['n9', 10], ['a0', 1]])('a background result after a settled answer opens its own turn (notice %s)', (noticeId, createdAt) => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const answer = textStep('a1', 2);
        const notice = backgroundResult(noticeId, createdAt);
        const reply = textStep('a2', 11);
        const options = { showTextJustificationActivity: true };

        const pending = projectTurnRecords([user, answer, notice], options);
        expect(pending.turns).toHaveLength(1);
        expect(pending.ungroupedMessageIds.size).toBe(0);

        const projection = projectTurnRecords([user, answer, notice, reply], { ...options, previousProjection: pending });

        expect(projection.turns.map((turn) => turn.turnId)).toEqual(['u1', noticeId]);
        expect(projection.turns.map((turn) => turn.assistantMessageIds)).toEqual([['a1'], ['a2']]);
        expect(projection.turns.map((turn) => turn.hasConfirmedFinalBody)).toEqual([true, true]);
        expect(projection.turns[0]?.summaryText).toBe('a1');
        expect(projection.turns[0]?.activityParts).toEqual([]);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('consecutive background results share the new turn, and each settled reply keeps its own body', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const projection = projectTurnRecords([
            user,
            textStep('a1', 2),
            backgroundResult('n1', 3),
            backgroundResult('n2', 4),
            textStep('a2', 5),
            backgroundResult('n3', 6),
            textStep('a3', 7),
        ]);

        expect(projection.turns.map((turn) => turn.messages.map((record) => record.messageId))).toEqual([
            ['u1', 'a1'],
            ['n1', 'n2', 'a2'],
            ['n3', 'a3'],
        ]);
    });

    test('a background result stays merged when the reply belongs elsewhere or a checkpoint keeps the run open', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const parented = projectTurnRecords([user, textStep('a1', 2), backgroundResult('n1', 3), textStep('a2', 4, { parentID: 'u1' })]);
        expect(parented.turns).toHaveLength(1);

        const checkpoint: ChatMessageEntry = {
            info: { id: 'c1', role: 'assistant', clientRole: 'compaction', time: { created: 3 } } as Message,
            parts: [{ id: 'c1:compaction', type: 'compaction', status: 'completed', reason: 'auto' } as Part],
        };
        const compacted = projectTurnRecords([user, textStep('a1', 2), checkpoint, backgroundResult('n1', 4), textStep('a2', 5)]);
        expect(compacted.turns).toHaveLength(1);
    });

    test('notice-only changes invalidate their turn while unchanged history keeps its reference', () => {
        const first = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const answer = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2, finish: 'stop', completedAt: 3 });
        const second = createMessageEntry({ id: 'u2', role: 'user', createdAt: 4 });
        const notice: ChatMessageEntry = {
            info: { id: 'notice', role: 'user', nativeType: 'synthetic', description: 'Continuing after restart', time: { created: 5 } } as unknown as Message,
            parts: [],
        };
        const before = projectTurnRecords([first, answer, second]);
        const after = projectTurnRecords([first, answer, second, notice], { previousProjection: before });
        expect(after.turns[0]).toBe(before.turns[0]);
        expect(after.turns[1]).not.toBe(before.turns[1]);
        expect(after.turns[1].messages.at(-1)?.message).toBe(notice);
        expect(projectTurnRecords([first, answer, second, notice], { previousProjection: after }).turns).toBe(after.turns);
    });

    test('a leading native synthetic row still anchors a turn', () => {
        const leading: ChatMessageEntry = {
            info: { id: 'n0', role: 'user', nativeType: 'synthetic', time: { created: 1 } } as unknown as Message,
            parts: [],
        };
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2 });

        expect(projectTurnRecords([leading, assistant]).turns[0]?.assistantMessageIds).toEqual(['a1']);
    });

    test('a late leading synthetic notice cannot insert an empty turn before the first prompt', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2, finish: 'stop', completedAt: 3 });
        const notice: ChatMessageEntry = {
            info: { id: 'n0', role: 'user', nativeType: 'synthetic', time: { created: 0 } } as unknown as Message,
            parts: [{ id: 'n0:text', type: 'text', text: '<system-reminder>Context</system-reminder>', synthetic: true } as Part],
        };
        const before = projectTurnRecords([user, assistant]);
        const after = projectTurnRecords([notice, user, assistant], { previousProjection: before });
        expect(after.turns.map((turn) => turn.turnId)).toEqual(before.turns.map((turn) => turn.turnId));
        expect(after.ungroupedMessageIds.has(notice.info.id)).toBe(true);
        expect(after.indexes.messageToTurnId.has(notice.info.id)).toBe(false);
        expect(projectTurnRecords([notice]).turns).toHaveLength(0);
    });

    test('keeps replies explicitly parented to a leading synthetic notice', () => {
        const notice: ChatMessageEntry = {
            info: { id: 'n0', role: 'user', nativeType: 'synthetic', time: { created: 1 } } as unknown as Message,
            parts: [],
        };
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'n0', createdAt: 2 });
        expect(projectTurnRecords([notice, assistant]).turns[0]?.assistantMessageIds).toEqual(['a1']);
    });

    test('does not render orphan assistant messages as standalone ungrouped entries', () => {
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'missing-user', createdAt: 1 });

        const projection = projectTurnRecords([assistant]);

        expect(projection.turns).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('a1')).toBe(false);
        expect(projection.indexes.messageToTurnId.has('a1')).toBe(false);
    });

    test('renders parentless assistant-only sessions instead of dropping them', () => {
        const first = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 1 });
        const second = createMessageEntry({
            id: 'a2',
            role: 'assistant',
            createdAt: 2,
            parts: [{ type: 'tool', tool: 'read' } as Part],
        });

        const projection = projectTurnRecords([first, second]);

        expect(projection.turns).toHaveLength(1);
        expect(projection.turns[0].userMessage).toBeUndefined();
        expect(projection.turns[0].assistantMessageIds).toEqual(['a1', 'a2']);
        expect(projection.ungroupedMessageIds.size).toBe(0);
    });

    test('keeps v2 compaction cards as ungrouped timeline entries', () => {
        const compact = {
            info: {
                id: 'msg_compact',
                role: 'assistant',
                clientRole: 'compaction',
                time: { created: 1 },
            } as Message,
            parts: [{
                id: 'msg_compact:compaction',
                type: 'compaction',
                status: 'completed',
                reason: 'manual',
                summary: 'kept last turns',
            } as Part],
        };

        const projection = projectTurnRecords([compact]);

        expect(projection.turns).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('msg_compact')).toBe(true);
    });

    test.each(['running', 'completed'] as const)('automatic compaction %s keeps the same turn open until continuation', (status) => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const before = createMessageEntry({ id: 'a1', role: 'assistant', createdAt: 2, completedAt: 3, finish: 'length' });
        const compact: ChatMessageEntry = {
            info: { id: 'c1', role: 'assistant', clientRole: 'compaction', time: { created: 4 } } as Message,
            parts: [{ id: 'c1:compaction', type: 'compaction', status, reason: 'auto' } as Part],
        };
        const initial = projectTurnRecords([user, before]);
        const compacting = projectTurnRecords([user, before, compact], { previousProjection: initial });
        expect(compacting.turns).toHaveLength(1);
        expect(compacting.turns[0].completionDisposition).toBe('active');
        expect(compacting.turns[0].hasConfirmedFinalBody).toBe(false);
        expect(compacting.turns[0].messages.map((message) => message.messageId)).toEqual(['u1', 'a1', 'c1']);
        expect(compacting.turns[0].assistantMessageIds).toEqual(['a1']);
        expect(compacting.ungroupedMessageIds.has('c1')).toBe(false);
        const after = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 5 });
        const continuing = projectTurnRecords([user, before, compact, after], { previousProjection: compacting });
        expect(continuing.turns[0].completionDisposition).toBe('active');
        const final = createMessageEntry({ id: 'a2', role: 'assistant', createdAt: 5, completedAt: 6, finish: 'stop' });
        expect(projectTurnRecords([user, before, compact, final]).turns[0].completionDisposition).toBe('normal');
        const failed = { ...compact, parts: [{ ...compact.parts[0], status: 'failed' } as Part] };
        expect(projectTurnRecords([user, before, failed]).turns[0].completionDisposition).toBe('abnormal');
    });

    test('keeps non-assistant orphan messages available as ungrouped entries', () => {
        const system = createMessageEntry({ id: 's1', role: 'system', createdAt: 1 });

        const projection = projectTurnRecords([system]);

        expect(projection.turns).toHaveLength(0);
        expect(projection.ungroupedMessageIds.has('s1')).toBe(true);
    });

    test('reuses unchanged turn records from the previous projection', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3 });
        const assistant2 = createMessageEntry({ id: 'a2', role: 'assistant', parentID: 'u2', createdAt: 4 });
        const initial = projectTurnRecords([user1, assistant1, user2, assistant2]);
        const updatedAssistant2 = {
            ...assistant2,
            parts: [{ type: 'text', text: 'stream update' } as Part],
        };

        const next = projectTurnRecords([user1, assistant1, user2, updatedAssistant2], {
            previousProjection: initial,
        });

        expect(next.turns[0]).toBe(initial.turns[0]);
        expect(next.turns[1]).not.toBe(initial.turns[1]);
    });

    test('hydrates updated turns when a previous projection exists but no turn is reusable', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const initial = projectTurnRecords([user, assistant]);
        const updatedAssistant = {
            ...assistant,
            parts: [{ id: 'tool_1', type: 'tool', tool: 'bash', state: { status: 'completed' } } as Part],
        };

        const next = projectTurnRecords([user, updatedAssistant], {
            previousProjection: initial,
        });

        expect(next.turns).toHaveLength(1);
        expect(next.turns[0]).not.toBe(initial.turns[0]);
        expect(next.turns[0]?.hasTools).toBe(true);
        expect(next.turns[0]?.activityParts).toHaveLength(1);
        expect(next.turns[0]?.stream.isStreaming).toBe(true);
        expect(next.turns[0]?.stream.isRetrying).toBe(false);
    });

    test('reuses the whole turns array when every turn is unchanged', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({ id: 'a1', role: 'assistant', parentID: 'u1', createdAt: 2 });
        const initial = projectTurnRecords([user, assistant]);

        const next = projectTurnRecords([user, assistant], {
            previousProjection: initial,
        });

        expect(next.turns).toBe(initial.turns);
        expect(next.turns[0]).toBe(initial.turns[0]);
    });

    test('completionDisposition is normal when last assistant finish is stop', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 3,
            finish: 'stop',
            parts: [{ id: 't1', type: 'text', text: 'done' } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);

        expect(projection.turns[0]?.completionDisposition).toBe('normal');
    });

    test('completionDisposition is abnormal when settled without stop (user interrupt)', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 3,
            error: { message: 'aborted' },
            parts: [{ id: 't1', type: 'text', text: 'partial' } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);

        // MessageBody: user interrupt often sets time.completed + error without finish === 'stop'
        expect(projection.turns[0]?.completionDisposition).toBe('abnormal');
    });

    test('completionDisposition is abnormal when finish is a non-stop terminal', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 3,
            finish: 'error',
            parts: [{ id: 't1', type: 'text', text: 'failed' } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);

        expect(projection.turns[0]?.completionDisposition).toBe('abnormal');
    });

    test('completionDisposition stays active when only time.completed is stamped (multi-step gap)', () => {
        // Shell step ends → OpenCode may set time.completed before the next
        // assistant arrives. That must not collapse Activity mid-turn.
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 3,
            parts: [{
                id: 'tool_1',
                type: 'tool',
                tool: 'bash',
                state: { status: 'completed', output: 'ok', time: { start: 1, end: 2 } },
            } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);

        expect(projection.turns[0]?.completionDisposition).toBe('active');
    });

    test('completionDisposition is active while last assistant has a running tool', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 3,
            parts: [{
                id: 'tool_1',
                type: 'tool',
                tool: 'bash',
                state: { status: 'running', input: { command: 'ls' }, time: { start: 1 } },
            } as unknown as Part],
        });

        expect(projectTurnRecords([user, assistant]).turns[0]?.completionDisposition).toBe('active');
    });

    test('completionDisposition is active while last assistant is streaming', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            parts: [{ id: 't1', type: 'text', text: 'streaming…' } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);

        expect(projection.turns[0]?.completionDisposition).toBe('active');
    });

    test('historical incomplete turns settle to abnormal when a later user turn exists', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1_000 });
        const assistant1 = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 1_100,
            parts: [
                {
                    id: 'tool_1',
                    type: 'tool',
                    tool: 'bash',
                    state: { status: 'completed', time: { end: 1_500 } },
                } as Part,
            ],
        });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 2_000 });
        const assistant2 = createMessageEntry({
            id: 'a2',
            role: 'assistant',
            parentID: 'u2',
            createdAt: 2_100,
            completedAt: 2_500,
            finish: 'stop',
            parts: [{ id: 't2', type: 'text', text: 'done' } as Part],
        });

        const projection = projectTurnRecords([user1, assistant1, user2, assistant2]);
        const historical = projection.turns[0];
        const latest = projection.turns[1];

        // Abnormal exit left no time.completed; a later user message proves the turn settled.
        expect(historical?.completionDisposition).toBe('abnormal');
        expect(historical?.durationMs).toBe(500);
        expect(historical?.stream.isStreaming).toBe(false);
        expect(latest?.completionDisposition).toBe('normal');
    });

    test('historical incomplete turns freeze duration to the next turn start when part ends are absent', () => {
        const user1 = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1_000 });
        const assistant1 = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 1_100,
            parts: [{ id: 't1', type: 'text', text: 'partial' } as Part],
        });
        const user2 = createMessageEntry({ id: 'u2', role: 'user', createdAt: 3_000 });
        const assistant2 = createMessageEntry({
            id: 'a2',
            role: 'assistant',
            parentID: 'u2',
            createdAt: 3_100,
        });

        // A user row alone is not proof: it may be queued while this turn still
        // streams. The next turn must have an assistant response.
        const queued = projectTurnRecords([user1, assistant1, user2]);
        expect(queued.turns[0]?.completionDisposition).toBe('active');

        const projection = projectTurnRecords([user1, assistant1, user2, assistant2]);

        expect(projection.turns[0]?.completionDisposition).toBe('abnormal');
        expect(projection.turns[0]?.durationMs).toBe(2_000);
        expect(projection.turns[0]?.completedAt).toBe(3_000);
    });

    test('normal turn with multiple text keeps only last stop text as summary; others become justification activity', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                // Provider-executed: not a continuation tool, so this stop is a
                // confirmed terminal stop and its text is the canonical body.
                {
                    id: 'tool_1',
                    type: 'tool',
                    tool: 'websearch',
                    metadata: { providerExecuted: true },
                    state: { status: 'completed' },
                } as unknown as Part,
                { id: 'text_mid', type: 'text', text: 'working on it' } as Part,
                { id: 'text_final', type: 'text', text: 'all done' } as Part,
            ],
        });

        const projection = projectTurnRecords([user, assistant], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.summary.text).toBe('all done');
        expect(turn?.summary.sourcePartId).toBe('text_final');

        const justificationTexts = turn?.activityParts
            .filter((part) => part.kind === 'justification')
            .map((part) => (part.part as { text?: string }).text);
        expect(justificationTexts).toContain('working on it');
        expect(justificationTexts).not.toContain('all done');
    });

    test('normal turn without tools still folds non-summary text into justification when canonical stop summary exists', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                { id: 'text_mid', type: 'text', text: 'thinking aloud' } as Part,
                { id: 'text_final', type: 'text', text: 'final answer' } as Part,
            ],
        });

        const projection = projectTurnRecords([user, assistant], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.summary.text).toBe('final answer');
        const justificationTexts = turn?.activityParts
            .filter((part) => part.kind === 'justification')
            .map((part) => (part.part as { text?: string }).text) ?? [];
        expect(justificationTexts).toContain('thinking aloud');
        expect(justificationTexts).not.toContain('final answer');
    });

    test('abnormal interrupt text is not treated as normal stop summary for justification folding', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 4,
            error: { message: 'user aborted' },
            parts: [
                { id: 'tool_1', type: 'tool', tool: 'bash', state: { status: 'completed' } } as Part,
                { id: 'text_a', type: 'text', text: 'mid progress' } as Part,
                { id: 'text_b', type: 'text', text: 'interrupted fallback' } as Part,
            ],
        });

        const projection = projectTurnRecords([user, assistant], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.completionDisposition).toBe('abnormal');
        // Fallback text may still be projected as summary source for display, but without finish=stop
        // it must not fold other text solely as "normal summary" path — both texts stay as activity
        // when message has tools (existing non-collapse abnormal semantics).
        const justificationTexts = turn?.activityParts
            .filter((part) => part.kind === 'justification')
            .map((part) => (part.part as { text?: string }).text) ?? [];
        expect(justificationTexts).toContain('mid progress');
        expect(justificationTexts).toContain('interrupted fallback');
    });

    test('activityParts keep natural order across task; single segment equals full activityParts', () => {
        // Tools are provider-executed so the stop is a confirmed terminal stop
        // (no continuation tools) and the trailing text is the canonical body.
        const providerTool = (id: string, toolName: string): Part => ({
            id,
            type: 'tool',
            tool: toolName,
            metadata: { providerExecuted: true },
            state: { status: 'completed' },
        } as unknown as Part);
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 10,
            finish: 'stop',
            parts: [
                { id: 'r1', type: 'reasoning', text: 'plan before task' } as Part,
                providerTool('tool_bash', 'bash'),
                { id: 'j1', type: 'text', text: 'justify before task' } as Part,
                providerTool('task_1', 'task'),
                { id: 'r2', type: 'reasoning', text: 'plan after task' } as Part,
                providerTool('tool_read', 'read'),
                { id: 'j2', type: 'text', text: 'justify after task' } as Part,
                { id: 'summary', type: 'text', text: 'final answer' } as Part,
            ],
        });

        const projection = projectTurnRecords([user, assistant], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.activityParts.map((part) => part.id)).toEqual([
            'r1',
            'tool_bash',
            'j1',
            'task_1',
            'r2',
            'tool_read',
            'j2',
        ]);
        expect(turn?.activityParts.map((part) => part.kind)).toEqual([
            'reasoning',
            'tool',
            'justification',
            'tool',
            'reasoning',
            'tool',
            'justification',
        ]);
        expect(turn?.activitySegments).toHaveLength(1);
        expect(turn?.activitySegments[0]?.afterToolPartId).toBeNull();
        expect(turn?.activitySegments[0]?.anchorMessageId).toBe('a1');
        expect(turn?.activitySegments[0]?.parts).toBe(turn?.activityParts);
        expect(turn?.activitySegments[0]?.parts.map((part) => part.id)).toEqual([
            'r1',
            'tool_bash',
            'j1',
            'task_1',
            'r2',
            'tool_read',
            'j2',
        ]);
        expect(turn?.summary.text).toBe('final answer');
    });

    test('activitySegments is empty when turn has no activity parts', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 3,
            finish: 'stop',
            parts: [{ id: 't1', type: 'text', text: 'only summary' } as Part],
        });

        const projection = projectTurnRecords([user, assistant], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.activityParts).toHaveLength(0);
        expect(turn?.activitySegments).toHaveLength(0);
        expect(turn?.summary.text).toBe('only summary');
    });

    test('projects slim or empty reasoning into activity so collapsed body cannot pad a blank gap', () => {
        // First-packet slim reasoning has identity/timing and no body. Leaving it
        // out of activity lets MessageBody wrap a null ReasoningPart in py-1.5
        // for every slim trace — hundreds of empty shells between the Activity
        // header and the final answer. Fold them with the disclosure instead.
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 10,
            finish: 'stop',
            parts: [
                { id: 'r-slim', type: 'reasoning', slim: true, time: { start: 2 } } as unknown as Part,
                { id: 'r-empty', type: 'reasoning', text: '   ' } as unknown as Part,
                {
                    id: 'tool_read',
                    type: 'tool',
                    tool: 'read',
                    metadata: { providerExecuted: true },
                    state: { status: 'completed' },
                } as unknown as Part,
                { id: 'summary', type: 'text', text: 'final answer' } as Part,
            ],
        });

        const projection = projectTurnRecords([user, assistant], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.activityParts.map((part) => part.id)).toEqual([
            'r-slim',
            'r-empty',
            'tool_read',
        ]);
        expect(turn?.activityParts.map((part) => part.kind)).toEqual([
            'reasoning',
            'reasoning',
            'tool',
        ]);
        expect(turn?.summary.text).toBe('final answer');
    });

    test('single activity segment anchors to the earliest assistant message with activity', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant1 = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 3,
            finish: 'tool-calls',
            parts: [
                { id: 'r1', type: 'reasoning', text: 'first reasoning' } as Part,
                { id: 'task_1', type: 'tool', tool: 'task', state: { status: 'completed' } } as Part,
            ],
        });
        const assistant2 = createMessageEntry({
            id: 'a2',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 4,
            completedAt: 5,
            finish: 'stop',
            parts: [
                // Provider-executed: no continuation tools, so this stop is a
                // confirmed terminal stop and its text is the canonical body.
                {
                    id: 'tool_bash',
                    type: 'tool',
                    tool: 'bash',
                    metadata: { providerExecuted: true },
                    state: { status: 'completed' },
                } as unknown as Part,
                { id: 'summary', type: 'text', text: 'done' } as Part,
            ],
        });

        const projection = projectTurnRecords([user, assistant1, assistant2], {
            showTextJustificationActivity: true,
        });

        const turn = projection.turns[0];
        expect(turn?.activityParts.map((part) => part.id)).toEqual(['r1', 'task_1', 'tool_bash']);
        expect(turn?.activitySegments).toHaveLength(1);
        expect(turn?.activitySegments[0]?.anchorMessageId).toBe('a1');
        expect(turn?.activitySegments[0]?.afterToolPartId).toBeNull();
        expect(turn?.activitySegments[0]?.parts).toBe(turn?.activityParts);
    });

    test('keeps elapsed time when a compacted step ends at time.streamed without time.completed', () => {
        // OpenCode 2 compaction publishes the provider-body boundary and never
        // stamps time.completed. TPS already reads streamed; duration must too.
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1_000 });
        const summary = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 1_200,
            finish: 'stop',
            parts: [{ id: 't1', type: 'text', text: 'checkpoint' } as Part],
        });
        (summary.info.time as { streamed?: number }).streamed = 4_200;

        const projection = projectTurnRecords([user, summary]);

        expect(projection.turns[0]?.durationMs).toBe(3_200);
        expect(projection.turns[0]?.completedAt).toBeUndefined();
    });

    test('prefers time.completed over time.streamed for turn duration', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1_000 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 1_200,
            completedAt: 5_000,
            finish: 'stop',
            parts: [{ id: 't1', type: 'text', text: 'done' } as Part],
        });
        (assistant.info.time as { streamed?: number }).streamed = 3_000;

        expect(projectTurnRecords([user, assistant]).turns[0]?.durationMs).toBe(4_000);
    });

    test('marks turn as compaction when user message has raw compaction part', () => {
        const user = createMessageEntry({
            id: 'u1',
            role: 'user',
            createdAt: 10,
            parts: [{ id: 'c1', type: 'compaction' } as Part],
        });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 11,
            parts: [{ id: 't1', type: 'text', text: 'compacting…' } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);
        const turn = projection.turns[0];

        expect(turn?.activityPresentationKind).toBe('compaction');
        expect(turn?.completionDisposition).toBe('active');
        expect(turn?.startedAt).toBe(10);
        expect(turn?.durationMs).toBeUndefined();
    });

    test('marks turn as compaction when display-normalized text is exactly /compact', () => {
        const user = createMessageEntry({
            id: 'u1',
            role: 'user',
            createdAt: 10,
            parts: [{ id: 't1', type: 'text', text: '/compact' } as Part],
        });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 11,
            completedAt: 25,
            finish: 'stop',
            parts: [{ id: 't2', type: 'text', text: 'done' } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);
        const turn = projection.turns[0];

        expect(turn?.activityPresentationKind).toBe('compaction');
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.startedAt).toBe(10);
        expect(turn?.completedAt).toBe(25);
        expect(turn?.durationMs).toBe(15);
    });

    test('marks ordinary user text turns as default activity presentation', () => {
        const user = createMessageEntry({
            id: 'u1',
            role: 'user',
            createdAt: 1,
            parts: [{ id: 't1', type: 'text', text: 'hello world' } as Part],
        });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [{ id: 't2', type: 'text', text: 'hi' } as Part],
        });

        const projection = projectTurnRecords([user, assistant]);
        const turn = projection.turns[0];

        expect(turn?.activityPresentationKind).toBe('default');
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.durationMs).toBe(4);
    });

    test('detects compaction from sourceParts when display parts are already normalized', () => {
        const user: ChatMessageEntry = {
            ...createMessageEntry({
                id: 'u1',
                role: 'user',
                createdAt: 10,
                parts: [{ id: 't1', type: 'text', text: '/compact' } as Part],
            }),
            sourceParts: [{ id: 'c1', type: 'compaction' } as Part],
        };

        const projection = projectTurnRecords([user]);
        expect(projection.turns[0]?.activityPresentationKind).toBe('compaction');
    });

    test('pure stop with model text settles normal and confirms the final body', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [{ id: 't1', type: 'text', text: 'the answer' } as Part],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.hasConfirmedFinalBody).toBe(true);
    });

    test('stop with a completed ordinary tool stays active and keeps text in justification activity', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                { id: 'tool_1', type: 'tool', tool: 'bash', state: { status: 'completed', time: { start: 2, end: 3 } } } as unknown as Part,
                { id: 'text_1', type: 'text', text: 'ran the check' } as Part,
            ],
        });

        const turn = projectTurnRecords([user, assistant], {
            showTextJustificationActivity: true,
        }).turns[0];
        expect(turn?.completionDisposition).toBe('active');
        expect(turn?.hasConfirmedFinalBody).toBe(false);
        const justificationTexts = turn?.activityParts
            .filter((part) => part.kind === 'justification')
            .map((part) => (part.part as { text?: string }).text) ?? [];
        expect(justificationTexts).toContain('ran the check');
    });

    test('stop with a provider-executed tool settles normal and confirms the final body', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                {
                    id: 'tool_1',
                    type: 'tool',
                    tool: 'websearch',
                    metadata: { providerExecuted: true },
                    state: { status: 'completed', time: { start: 2, end: 3 } },
                } as unknown as Part,
                { id: 'text_1', type: 'text', text: 'looked it up' } as Part,
            ],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.hasConfirmedFinalBody).toBe(true);
    });

    test('stop with an interrupted orphan tool settles normal and confirms the final body', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                {
                    id: 'tool_1',
                    type: 'tool',
                    tool: 'bash',
                    state: { status: 'error', metadata: { interrupted: true }, time: { start: 2, end: 3 } },
                } as unknown as Part,
                { id: 'text_1', type: 'text', text: 'stopped early with a note' } as Part,
            ],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.hasConfirmedFinalBody).toBe(true);
    });

    test('stop with only synthetic or empty text settles normal without confirming a final body', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                { id: 't1', type: 'text', text: 'sidecar note', synthetic: true } as unknown as Part,
                { id: 't2', type: 'text', text: '   ' } as Part,
            ],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.hasConfirmedFinalBody).toBe(false);
    });

    test('error still settles abnormal even alongside stop finish metadata', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            error: { message: 'provider exploded' },
            parts: [{ id: 't1', type: 'text', text: 'partial' } as Part],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('abnormal');
        // Error vetoes the confirmed final body: the text is partial, so the
        // latest turn's Activity stays expanded. Display still shows the
        // partial text via the summary fallback.
        expect(turn?.hasConfirmedFinalBody).toBe(false);
    });

    test('time.completed alone stays active and never confirms a final body', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            parts: [{ id: 't1', type: 'text', text: 'step done' } as Part],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('active');
        expect(turn?.hasConfirmedFinalBody).toBe(false);
    });

    test('a fresh turn starts without a confirmed final body', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const turn = projectTurnRecords([user]).turns[0];
        expect(turn?.hasConfirmedFinalBody).toBe(false);
    });

    test('stop with a provider-executed running tool still settles normal and confirms the final body', () => {
        // The runLoop exit rule only excludes provider-executed tools from
        // continuation; their local status does not matter.
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                {
                    id: 'tool_1',
                    type: 'tool',
                    tool: 'websearch',
                    metadata: { providerExecuted: true },
                    state: { status: 'running', time: { start: 2 } },
                } as unknown as Part,
                { id: 'text_1', type: 'text', text: 'searched and answered' } as Part,
            ],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.hasConfirmedFinalBody).toBe(true);
    });

    test('canonical stop summary skips trailing synthetic text and picks the last real model text', () => {
        const user = createMessageEntry({ id: 'u1', role: 'user', createdAt: 1 });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 2,
            completedAt: 5,
            finish: 'stop',
            parts: [
                { id: 'text_real', type: 'text', text: 'the real answer' } as Part,
                { id: 'text_synthetic', type: 'text', text: 'sidecar note', synthetic: true } as unknown as Part,
            ],
        });

        const turn = projectTurnRecords([user, assistant]).turns[0];
        expect(turn?.completionDisposition).toBe('normal');
        expect(turn?.hasConfirmedFinalBody).toBe(true);
        expect(turn?.summary.text).toBe('the real answer');
        expect(turn?.summary.sourcePartId).toBe('text_real');
    });

    test('reuses previous projection including activityPresentationKind', () => {
        const user = createMessageEntry({
            id: 'u1',
            role: 'user',
            createdAt: 10,
            parts: [{ id: 'c1', type: 'compaction' } as Part],
        });
        const assistant = createMessageEntry({
            id: 'a1',
            role: 'assistant',
            parentID: 'u1',
            createdAt: 11,
            completedAt: 20,
            finish: 'stop',
            parts: [{ id: 't1', type: 'text', text: 'done' } as Part],
        });
        const initial = projectTurnRecords([user, assistant]);
        expect(initial.turns[0]?.activityPresentationKind).toBe('compaction');

        const next = projectTurnRecords([user, assistant], {
            previousProjection: initial,
        });

        expect(next.turns).toBe(initial.turns);
        expect(next.turns[0]).toBe(initial.turns[0]);
        expect(next.turns[0]?.activityPresentationKind).toBe('compaction');
        expect(next.turns[0]?.completionDisposition).toBe('normal');
        expect(next.turns[0]?.durationMs).toBe(10);
    });

    test('merges primary snapshot files and secondary attached-repo edits in multi-path workspaces', () => {
        const user = createMessageEntry({ id: 'u_mp_1', role: 'user', createdAt: 10 });
        const assistant = createMessageEntry({
            id: 'a_mp_1',
            role: 'assistant',
            parentID: 'u_mp_1',
            createdAt: 11,
            completedAt: 20,
            finish: 'stop',
            parts: [
                {
                    id: 'p_sec',
                    type: 'tool',
                    tool: 'apply_patch',
                    state: {
                        status: 'completed',
                        metadata: {
                            files: [
                                {
                                    file: '/workspace/mmbizwxaaiagent/src/tablekv.cc',
                                    type: 'update',
                                    additions: 12,
                                    deletions: 3,
                                    diff: '--- a/src/tablekv.cc\n+++ b/src/tablekv.cc\n@@ -1 +1 @@\n-a\n+b',
                                },
                            ],
                        },
                    },
                } as unknown as Part,
                { id: 't_mp_1', type: 'text', text: 'updated both repos' } as Part,
            ],
        });
        (assistant.info as { snapshot?: { start?: string; end?: string; files?: string[] }; turnIdle?: { id: string; outcome: 'succeeded' } }).snapshot = {
            start: 's1',
            end: 'e1',
            files: ['src/index.ts'],
        };
        (assistant.info as { turnIdle?: { id: string; outcome: 'succeeded' } }).turnIdle = {
            id: 'idle_1',
            outcome: 'succeeded',
        };

        const projection = projectTurnRecords([user, assistant], {
            showTurnChangedFiles: true,
            sessionDirectory: '/workspace/app-node',
            workspaceDirectories: ['/workspace/app-node', '/workspace/mmbizwxaaiagent'],
        });

        const turn = projection.turns[0];
        expect(turn?.turnDiffFromMessageId).toBe('u_mp_1');
        expect(turn?.turnDiffFiles).toEqual([
            'app-node/src/index.ts',
            'mmbizwxaaiagent/src/tablekv.cc',
        ]);
        expect(turn?.diffStats).toEqual({
            additions: 0,
            deletions: 0,
            files: 2,
            hasDiffs: true,
        });
        expect(turn?.turnWorkspaceChanges).toHaveLength(1);
        expect(turn?.turnWorkspaceChanges?.[0]).toMatchObject({
            file: 'mmbizwxaaiagent/src/tablekv.cc',
            repoDirectory: '/workspace/mmbizwxaaiagent',
            repoRelativePath: 'src/tablekv.cc',
            additions: 12,
            deletions: 3,
        });
    });

    test('emits turn changes when a multi-path turn edits only a secondary attached repository', () => {
        const user = createMessageEntry({ id: 'u_mp_2', role: 'user', createdAt: 10 });
        const assistant = createMessageEntry({
            id: 'a_mp_2',
            role: 'assistant',
            parentID: 'u_mp_2',
            createdAt: 11,
            completedAt: 20,
            finish: 'stop',
            parts: [
                {
                    id: 'p_sec_only',
                    type: 'tool',
                    tool: 'edit',
                    state: {
                        status: 'completed',
                        metadata: {
                            filediff: {
                                file: '/workspace/mmbizwxaaiagent/src/tablekv.cc',
                                additions: 7,
                                deletions: 2,
                                diff: '--- a/src/tablekv.cc\n+++ b/src/tablekv.cc\n@@ -1 +1 @@\n-old\n+new',
                            },
                        },
                    },
                } as unknown as Part,
                { id: 't_mp_2', type: 'text', text: 'updated secondary repo only' } as Part,
            ],
        });
        (assistant.info as { turnIdle?: { id: string; outcome: 'succeeded' } }).turnIdle = {
            id: 'idle_2',
            outcome: 'succeeded',
        };

        const projection = projectTurnRecords([user, assistant], {
            showTurnChangedFiles: true,
            sessionDirectory: '/workspace/app-node',
            workspaceDirectories: ['/workspace/app-node', '/workspace/mmbizwxaaiagent'],
        });

        const turn = projection.turns[0];
        expect(turn?.turnDiffFromMessageId).toBe('u_mp_2');
        expect(turn?.turnDiffFiles).toEqual(['mmbizwxaaiagent/src/tablekv.cc']);
        expect(turn?.diffStats).toEqual({
            additions: 7,
            deletions: 2,
            files: 1,
            hasDiffs: true,
        });
        expect(turn?.turnWorkspaceChanges).toHaveLength(1);
    });
});
