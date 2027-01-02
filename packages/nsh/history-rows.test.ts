import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNativeHistoryRows } from './history-rows';
import { messagesFrom, type Message } from './model';
import { nativeTurnPresentation } from './transcript-tools-turn-model';
import { turnChangeRows } from './transcript-changes-model';
const message = (id: string, role = 'assistant'): Message => ({ id, role, text: id, reasoning: '', tools: [], cards: [], files: [], error: '' });

it('keeps a cross-page idle boundary and never admits Changes during a tool step or automatic compaction', () => {
  const user = { type: 'user', id: 'start' };
  const step = { type: 'assistant', id: 'step', parentID: user.id, finish: 'tool-calls', snapshot: { files: ['first.ts'] } };
  const final = { type: 'assistant', id: 'final', parentID: user.id, finish: 'stop', content: [{ type: 'text', text: 'Done' }] };
  const project = createNativeHistoryRows(undefined, '/repo');
  const present = (messages: Message[], busy: boolean) => nativeTurnPresentation(messages, busy, project(messages));
  const active = messagesFrom({ data: [step, user] }, false).messages;
  expect(present(active, true).get('step')?.changes).toBeUndefined();
  const compact = messagesFrom({ data: [{ type: 'compaction', status: 'completed', reason: 'auto', id: 'compact', summary: 'Checkpoint' }, step, user] }, false).messages;
  expect(present(compact, false).get('step')?.changes).toBeUndefined();
  const older = messagesFrom({ data: [final, step, user] }, false).messages;
  const newer = messagesFrom({ data: [{ type: 'user', id: 'next' }, { type: 'idle', id: 'boundary', outcome: 'succeeded' }] }, false).messages;
  expect(newer[0]?.projectionInfo?.precededByTurnIdle).toEqual({ id: 'boundary', outcome: 'succeeded' });
  const merged = [...older, ...newer];
  expect(present(merged, true).get('final')?.changes).toBe(true);
  expect(project(merged).find(row => row.tail.id === 'final')?.turn?.turnDiffFromMessageId).toBe('start');
});

it('merges historical primary and attached repository files without conflating matching basenames', () => {
  const directory = '/workspace/primary', directories = [directory, '/workspace/other'];
  const messages = messagesFrom({ data: [
    { type: 'idle', id: 'idle' },
    { type: 'assistant', id: 'final', finish: 'stop', content: [{ type: 'text', text: 'Done' }] },
    { type: 'assistant', id: 'tool', finish: 'tool-calls', snapshot: { files: ['same.ts'] }, content: [
      { type: 'tool', name: 'apply_patch', state: { status: 'completed', metadata: { files: [
        { filePath: '/workspace/other/same.ts', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-old\n+new\n+other' },
      ] } } },
    ] },
    { type: 'user', id: 'opener', text: 'Edit two repositories' },
  ] }, false).messages;
  const turn = createNativeHistoryRows(undefined, directory)(messages, directories).find(row => row.tail.id === 'final')!.turn!;
  expect(turn.turnDiffFromMessageId).toBe('opener');
  expect(turnChangeRows(turn, directory, directories, [{ path: 'same.ts', additions: 1, deletions: 1 }])).toMatchObject([
    { path: 'other/same.ts', repoDirectory: '/workspace/other', repoRelativePath: 'same.ts', additions: 2 },
    { path: 'primary/same.ts', repoDirectory: directory, repoRelativePath: 'same.ts', additions: 1 },
  ]);
  expect(turnChangeRows(turn, directory, directories, []).map(file => file.path)).toEqual(['other/same.ts']);
});

it('keeps the settled Changes card when an older page introduces an unrelated idle marker', () => {
  const current = messagesFrom({ data: [
    { type: 'assistant', id: 'current-answer', finish: 'stop', snapshot: { files: ['current.ts'] }, content: [{ type: 'text', text: 'Done' }] },
    { type: 'user', id: 'current-user', text: 'Edit current file' },
  ] }, false).messages;
  const older = messagesFrom({ data: [
    { type: 'idle', id: 'older-idle' },
    { type: 'assistant', id: 'older-answer', finish: 'stop', snapshot: { files: ['older.ts'] } },
    { type: 'user', id: 'older-user', text: 'Edit older file' },
  ] }, false).messages;
  const project = createNativeHistoryRows(undefined, '/repo');
  const currentAnswer = (messages: Message[], showChanges = true) => project(messages, [], showChanges).find(row => row.tail.id === 'current-answer');
  const present = (messages: Message[], live = false) => nativeTurnPresentation(messages, live, project(messages));
  expect(present(current).get('current-answer')?.changes).toBe(true);
  const visible = currentAnswer(current);
  const merged = [...older, ...current];
  expect(present(merged).get('current-answer')?.changes).toBe(true);
  expect(present(merged).get('older-answer')?.changes).toBe(true);
  expect(currentAnswer(merged)).toBe(visible);
  expect(present([...merged]).get('current-answer')?.changes).toBe(true);
  const extended = [message('oldest-user', 'user'), ...merged];
  expect(present(extended).get('current-answer')?.changes).toBe(true);
  expect(currentAnswer(extended)).toBe(visible);
  expect(currentAnswer(extended, false)?.turn?.diffStats?.hasDiffs).toBeUndefined();
  project(current);
  const continuation = messagesFrom({ data: [{ type: 'assistant', id: 'continuation', finish: 'tool-calls' }] }, false).messages;
  expect(present([...merged, ...continuation], true).get('current-answer')?.changes).toBeUndefined();
});

it('preserves the mounted assistant row key when older siblings enrich its real head', () => {
  const project = createNativeHistoryRows(), a = message('z-older'), b = message('a-mounted'), user = message('user', 'user');
  const before = project([b, user]), after = project([a, b, user]);
  expect(after.map(row => row.key)).toEqual(['a-mounted', 'user']);
  expect(after[0].head).toBe(a); expect(after[0].tail).toBe(b);
  expect(after[0].messages).toEqual([a, b]); expect(after[1]).toBe(before[1]);
});
it('keeps reading order and reuses unchanged row references when appending the latest row', () => {
  const project = createNativeHistoryRows(); const source = Array.from({ length: 5000 }, (_, i) => message(`row-${i}`, 'user'));
  const before = project(source); expect(project(source)).toBe(before);
  const next = project([...source, message('new', 'user')]);
  expect(source[0].id).toBe('row-0'); expect(next[0].key).toBe('row-0'); expect(next.at(-1)?.key).toBe('new');
  // Only the previous live-tail row changes its isLastTurn flag.
  for (let i = 0; i < before.length - 1; i++) expect(next[i]).toBe(before[i]);
});
it('does not produce duplicate keys when an authority boundary splits a previous assistant run', () => {
  const project = createNativeHistoryRows(), a = message('a'), b = message('b'), boundary = message('boundary', 'user');
  project([a, b]); const after = project([a, boundary, b]);
  expect(new Set(after.map(row => row.key)).size).toBe(after.length);
  expect(after.map(row => row.key)).toEqual(['a', 'boundary', 'b']);
});
it('keeps a retained key with its real message if an enriched assistant run later splits', () => {
  const project = createNativeHistoryRows(), a = message('a'), b = message('b');
  project([b]); project([a, b]);
  const after = project([a, message('boundary', 'user'), b]);
  expect(after.map(row => row.key)).toEqual(['a', 'boundary', 'b']);
  expect(new Set(after.map(row => row.key)).size).toBe(after.length);
});

it('projects a late Bot reply only after its authoritative source is loaded, without rekeying the row', () => {
  const read = (rows: Array<[string, string, string, string, string?]>) => messagesFrom({ messages: rows.map(
    ([messageID, role, turnID, text, status], ordinal) => ({ messageID, role, turnID, text, status, ordinal, assistantID: 'bot',
      ...(messageID === 'file' ? { files: [{ filename: 'example.png', mime: 'image/png', url: 'file:///example.png' }] } : {}),
    }),
  ) }, true).messages;
  const [origin, attachment] = read([
    ['origin', 'user', 'a', '  First\n question '.repeat(10)],
    ['file', 'user', 'file-turn', ''],
  ]);
  const newer = read([
    ['latest', 'user', 'b', 'Newer question'],
    ['normal', 'assistant', 'b', 'Adjacent reply'],
    ['late', 'assistant', 'a', 'Late reply'],
    ['continued', 'assistant', 'a', 'Same run, no duplicate'],
    ['failed', 'assistant', 'a', 'Error', 'error'],
    ['file-reply', 'assistant', 'file-turn', 'Reply to file'],
    ['background', 'assistant', 'scheduled_bot_x', 'Background'],
  ]);
  const project = createNativeHistoryRows('bot');
  const before = project(newer);
  expect(before.every(row => !row.contactReplies)).toBe(true);
  const loaded = [origin!, attachment!, ...newer];
  const after = project(loaded);
  const origins = new Map(after.flatMap(row => [...(row.contactReplies ?? [])]));
  expect(origins).toEqual(new Map([
    ['late', 'First question First question First question Fi…'],
    ['file-reply', ''],
  ]));
  expect(after.find(row => row.messages.some(message => message.id === 'late'))?.key)
    .toBe(before.find(row => row.messages.some(message => message.id === 'late'))?.key);
  expect(project([...loaded])).toBe(after);
  expect(createNativeHistoryRows()(loaded).every(row => !row.contactReplies)).toBe(true);
});

it('keeps the List item identity while eight older pages enrich one assistant group', () => {
  const project = createNativeHistoryRows();
  let messages = Array.from({ length: 20 }, (_, i) => message(`step-${200 + i}`));
  const first = project(messages)[0];
  for (let page = 1; page <= 8; page++) {
    messages = [...Array.from({ length: 20 }, (_, i) => message(`step-${200 - page * 20 + i}`)), ...messages];
    const rows = project(messages), keys = rows.map(row => row.key), byKey = new Map(rows.map(row => [row.key, row]));
    expect(keys).toEqual([first.key]);
    // A stable key does not make a replacement object the same NSH List item.
    expect(rows[0]).not.toBe(first);
    expect(byKey.get(keys[0])?.messages).toEqual(messages);
    expect(byKey.get(keys[0])?.tail).toBe(first.tail);
  }
});

it('production List matches primitive identities, not replacement grouped row objects', () => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'chat-page.tsx'), 'utf8');
  expect(source).toContain('const historyList = createNativeHistoryList(coldOpeningRows);');
  expect(source).toContain("chat.initialHistoryPending() ? noBodyRows : bodyRows()");
  expect(source).toContain('each={historyList.keys()}');
  expect(source).toMatch(/each=\{historyList\.keys\(\)\}\s+keyExtractor=\{(\w+)\s*=>\s*\1\}/);
  expect(source).toContain('const observedRow = historyList.observe(key);');
  expect(source).toContain('when={observedRow()}');
  expect(source).not.toContain('each={bodyRows()}');
});

it('takes the O(1) tail-append fast path when appending a new user message after a settled huge-snapshot turn', () => {
  const project = createNativeHistoryRows(undefined, '/repo');
  const hugeFiles = Array.from({ length: 5000 }, (_, i) => `src/file_${i}.ts`);
  const initial = messagesFrom({ data: [
    { type: 'idle', id: 'idle-1', outcome: 'succeeded' },
    { type: 'assistant', id: 'a1', parentID: 'u1', finish: 'stop', snapshot: { start: 'sha1', end: 'sha2', files: hugeFiles }, content: [{ type: 'text', text: 'Synced.' }] },
    { type: 'user', id: 'u1', text: 'Run repo sync' },
  ] }, false).messages;
  const first = project(initial, ['/repo'], true);
  expect(first).toHaveLength(2);
  expect(first[1]?.turn?.turnDiffFiles).toHaveLength(5000);

  const appended = [...initial, message('u2', 'user')];
  const second = project(appended, ['/repo'], true);
  expect(second).toHaveLength(3);
  // The settled turn object is reused by reference rather than re-projecting 5000 files.
  expect(second[1]?.turn).toBe(first[1]?.turn);
  expect(second[1]?.isLastTurn).toBe(false);
  expect(second[2]?.head.id).toBe('u2');
  expect(second[2]?.isLastTurn).toBe(true);
});
