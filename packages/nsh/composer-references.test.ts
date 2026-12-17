import { afterEach, expect, test, vi } from 'vitest';
import { compileNativePrompt } from './composer';
import { compileAssistantSessionReferences, compileNativeReferences, createReferenceSearch, editNativeReferences, insertNativeReference, localSessionReferenceCandidates, nativeReferenceTrigger, referenceCandidates, referenceRoute, type ReferenceCandidate, type ReferenceDocument, type ReferenceSearchState } from './composer-references';
import { parseSessionMentionInstruction, stripSessionMentionInstruction } from '../ui/src/composer/session-mention-display';

const scope = { host: 'host-a', draft: 'session-a', directory: '/workspace' };
const candidate = (kind: ReferenceCandidate['kind'], value: string, label = value): ReferenceCandidate => ({ kind, value, label });
function document(...refs: ReferenceCandidate[]) {
  let result: ReferenceDocument = { text: 'Read ', references: [] };
  for (const ref of refs) result = insertNativeReference(result, ref);
  return { ...result, scope };
}
afterEach(() => vi.useRealTimers());

test('confirmed five-domain references compile SDK wire, never bare @ text', () => {
  const doc = document(candidate('file', 'src/a b.ts'), candidate('directory', 'src/'), candidate('agent', 'reviewer'), candidate('skill', '绘画', 'Paint'), { ...candidate('session', 'session-b', 'Prior work'), directory: '/another' });
  const result = compileNativeReferences(doc, scope);
  expect(result.files).toEqual([{ uri: 'file:///workspace/src/a%20b.ts', name: 'a b.ts' }, { uri: 'file:///workspace/src', name: 'src' }]);
  expect(result.agents).toEqual([{ name: 'reviewer' }]);
  expect(result.skills).toEqual([{ id: '绘画' }]);
  expect(result.text).toContain('[skill:绘画]');
  expect(JSON.parse(result.text.split('\n').at(-1)!)).toEqual([{ id: 'session-b', title: 'Prior work', directory: '/another', messages: [] }]);
  expect(result.text).toContain('session_message');
  expect(compileNativeReferences({ text: '@scope/pkg @src/a.ts @reviewer @Paint @Prior work', references: [], scope }, scope)).toEqual({ text: '@scope/pkg @src/a.ts @reviewer @Paint @Prior work' });
});

test('input edits rebase exact ranges, remove touched semantics, preserve suffixes', () => {
  const doc = document(candidate('skill', 'review'), candidate('file', 'a.ts'));
  const prefix = editNativeReferences(doc, `Please ${doc.text}`);
  expect(prefix.references.map(ref => ref.start)).toEqual(doc.references.map(ref => ref.start + 7));
  const inside = editNativeReferences(prefix, prefix.text.replace('@review', '@reviews'));
  expect(inside.references.map(ref => ref.kind)).toEqual(['file']);
  const changed = editNativeReferences(prefix, prefix.text.replace('@review', '@revXew'));
  expect(changed.references.map(ref => ref.kind)).toEqual(['file']);
  expect(changed.text).toContain('@revXew');
});

test('replacement removes overlapping references and npm-like text does not acquire semantics', () => {
  const doc = document(candidate('file', 'src/a.ts'));
  const ref = doc.references[0];
  const replaced = insertNativeReference(doc, candidate('agent', 'review'), ref.start, ref.end);
  expect(replaced.references.map(item => item.kind)).toEqual(['agent']);
  expect(nativeReferenceTrigger('mail@example.com')).toBeNull();
  expect(nativeReferenceTrigger('Read @src/a')).toEqual({ start: 5, end: 11, query: 'src/a' });
});

test('cross Host, draft, directory and stale snapshots fail closed before network', async () => {
  const doc = document(candidate('file', 'src/a.ts'));
  for (const next of [{ ...scope, host: 'host-b' }, { ...scope, draft: 'session-b' }, { ...scope, directory: '/other' }]) expect(() => compileNativeReferences(doc, next)).toThrow('scope-mismatch');
  const send = vi.fn();
  await expect(compileNativePrompt({ text: '/summary', files: [], references: doc, scope }, send)).rejects.toThrow('snapshot-mismatch');
  expect(send).not.toHaveBeenCalled();
});

test('deduplication, malformed overlaps and portable file URLs', () => {
  const doc = document(candidate('file', 'a.ts'), candidate('file', './a.ts'), candidate('file', 'C:\\code\\a b.ts'), candidate('directory', '\\\\server\\share\\dir'), candidate('skill', 'review'), candidate('skill', 'review'));
  const result = compileNativeReferences(doc, scope);
  expect(result.files?.map(file => file.uri)).toEqual(['file:///workspace/a.ts', 'file:///C:/code/a%20b.ts', 'file:////server/share/dir']);
  expect(result.skills).toEqual([{ id: 'review' }]);
  expect(() => compileNativeReferences({ ...doc, references: [...doc.references, doc.references[0]] }, scope)).toThrow('invalid');
  expect(() => document(candidate('skill', 'bad name'))).toThrow('invalid');
});

test('SDK routes and response envelopes preserve real IDs, hidden agents and bounded results', () => {
  expect(referenceRoute('file', '/a b', 'src/x')).toBe('/api/fs/find?location%5Bdirectory%5D=%2Fa%20b&query=src%2Fx&type=file&limit=12');
  expect(referenceRoute('directory', '/a', '')).toContain('type=directory');
  expect(referenceRoute('session', '/a', 'some work')).toBe('/api/session?search=some%20work&limit=12&order=desc&archived=false');
  expect(referenceCandidates('skill', { location: {}, data: [{ id: 'real-id', name: 'Display', path: '/skills/real-id' }] }, 'Display', '/a')[0]).toMatchObject({ value: 'real-id', label: 'Display' });
  expect(referenceCandidates('agent', { data: [{ name: 'hidden', hidden: true }, { name: 'visible' }] }, '', '/a')).toHaveLength(1);
  expect(referenceCandidates('session', { data: [{ id: 's', title: 'T', location: { directory: '/owner' } }], cursor: {} }, '', '/a')[0].directory).toBe('/owner');
  expect(referenceCandidates('session', { data: [{ id: 'run', title: 'Nightly', metadata: { yuri: { scheduledTask: { taskID: 't' } } } }, { id: 'child', title: 'Child', parentID: 's' }] }, '', '/a').map(row => row.value)).toEqual(['child']);
  expect(referenceCandidates('file', { data: Array.from({ length: 300 }, (_, i) => ({ path: `src/${i}`, type: 'file' })) }, '', '/a')).toHaveLength(12);
  expect(() => referenceCandidates('file', { error: 'bad' }, '', '/a')).toThrow('catalog-invalid');
});

test('closed panel and 50 rapid input events enumerate/request zero; opened query is debounced', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async (_path: string) => ({ data: [] }));
  const search = createReferenceSearch(send, () => {});
  for (let i = 0; i < 50; i++) search.update(scope, 'file', `${i}`, false);
  await vi.runAllTimersAsync();
  expect(send).not.toHaveBeenCalled();
  for (let i = 0; i < 50; i++) search.update(scope, 'file', `${i}`, true);
  await vi.advanceTimersByTimeAsync(249);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toContain('query=49');
  search.close();
  for (let i = 0; i < 50; i++) search.update(scope, 'skill', `${i}`, false);
  await vi.runAllTimersAsync();
  expect(send).toHaveBeenCalledTimes(1);
});

test('stale completions on close, Host/draft switch and domain change cannot publish', async () => {
  vi.useFakeTimers();
  const resolve: Array<(value: unknown) => void> = [];
  const send = vi.fn(() => new Promise<unknown>(done => resolve.push(done)));
  const states: ReferenceSearchState[] = [];
  const search = createReferenceSearch(send, next => states.push(next));
  search.update(scope, 'file', '', true); await vi.advanceTimersByTimeAsync(250);
  search.update({ ...scope, host: 'host-b', draft: 'session-b' }, 'skill', '', true); await vi.advanceTimersByTimeAsync(250);
  resolve[0]({ data: [{ path: 'old', type: 'file' }] }); await Promise.resolve();
  expect(states.at(-1)?.rows).toEqual([]);
  resolve[1]({ data: [{ id: 'new', name: 'New' }] }); await Promise.resolve();
  expect(states.at(-1)?.rows[0].value).toBe('new');
  search.update(scope, 'file', '', true); await vi.advanceTimersByTimeAsync(250);
  search.close(); resolve[2]({ data: [{ path: 'late', type: 'file' }] }); await Promise.resolve();
  expect(states.at(-1)).toEqual({ rows: [], busy: false, failed: false });
});

test('agent/skill catalog is reused only inside same opened domain and failures remain failures', async () => {
  vi.useFakeTimers();
  const send = vi.fn(async (_path: string) => ({ data: [{ id: 'review', name: 'Review' }] }));
  let state: ReferenceSearchState | undefined;
  const search = createReferenceSearch(send, next => { state = next; });
  search.update(scope, 'skill', '', true); await vi.advanceTimersByTimeAsync(250);
  search.update(scope, 'skill', 'rev', true); await vi.advanceTimersByTimeAsync(250);
  expect(send).toHaveBeenCalledTimes(1);
  search.close(); search.update(scope, 'skill', '', true); await vi.advanceTimersByTimeAsync(250);
  expect(send).toHaveBeenCalledTimes(2);
  send.mockRejectedValueOnce(new Error('offline'));
  search.update(scope, 'file', 'x', true); await vi.advanceTimersByTimeAsync(250);
  expect(state).toEqual({ rows: [], busy: false, failed: true });
});

test('compiler merges upload attachments, references and existing magic synthetic flatten contract', async () => {
  const doc = { ...document(candidate('skill', 'review'), candidate('session', 's', 'Prior')), text: '' };
  const initial = document(candidate('skill', 'review'), candidate('session', 's', 'Prior'));
  const shifted = editNativeReferences(initial, `/summary ${initial.text}`);
  Object.assign(doc, shifted);
  const result = await compileNativePrompt({ text: doc.text, files: [{ uri: 'file:///upload.png', mime: 'image/png', name: 'upload.png' }], references: doc, scope }, async path => path === '/api/magic-prompts' ? { version: 1, overrides: {} } : { data: [], cursor: {} });
  expect(result.files?.[0].uri).toBe('file:///upload.png');
  expect(result.skills).toEqual([{ id: 'review' }]);
  expect(result.text).toContain('The user referenced these OpenCode sessions');
  expect(result.text).not.toContain('yuriSyntheticParts');
});

test('session references deduplicate lookup entries and compile without any Host reads', async () => {
  const prior = { ...candidate('session', 's', 'Previous conversation'), directory: '/other' };
  const doc = document(prior, prior, candidate('session', 'another', 'Another conversation'));
  const send = vi.fn(async () => { throw new Error('offline'); });
  const input = { text: doc.text, files: [], references: doc, scope };
  const result = await compileNativePrompt(input, send);
  expect(result.text.startsWith(doc.text + '\n')).toBe(true);
  const context = JSON.parse(result.text.slice(result.text.lastIndexOf('\n') + 1));
  expect(context).toEqual([
    { id: 's', title: 'Previous conversation', directory: '/other', messages: [] },
    { id: 'another', title: 'Another conversation', directory: '/workspace', messages: [] },
  ]);
  expect(result).toMatchObject({ files: [] });
  expect(result.agents).toBeUndefined();
  expect(result.skills).toBeUndefined();
  await expect(compileNativePrompt({ ...input, isCurrentScope: () => false }, send)).rejects.toThrow('scope-changed');
  expect(send).not.toHaveBeenCalled();
});

test('session mentions preserve Yuri multi-directory workspace identity and strip/parse round-trip cleanly', () => {
  const apiRows = referenceCandidates('session', {
    data: [{ id: 'ses_multi', title: '模型推荐能力', location: { directory: '/apps/ceshiwa-app' }, metadata: { yuri: { workspaceId: 'ws_wx' } } }],
  }, '', '/fallback');
  expect(apiRows[0]).toMatchObject({ value: 'ses_multi', directory: '/apps/ceshiwa-app', workspaceId: 'ws_wx' });

  const localRows = localSessionReferenceCandidates(
    [
      { id: 'ses_multi', title: '模型推荐能力', directory: '/apps/ceshiwa-app', updated: 2, metadata: { yuri: { workspaceId: 'ws_wx' } } },
      { id: 'ses_single', title: '语音输入按钮', directory: '/apps/ceshiwa-app', updated: 1 },
    ],
    [
      { id: 'path_single', name: 'ceshiwa-app', path: '/apps/ceshiwa-app' },
      { id: 'ws_wx', name: '微信哇', path: '/apps/ceshiwa-app', paths: ['/apps/ceshiwa-app', '/apps/wxaaiagentnodelogicsvr'] },
    ],
    'ses_single',
  );
  expect(localRows).toEqual([{
    kind: 'session',
    value: 'ses_multi',
    label: '模型推荐能力',
    directory: '/apps/ceshiwa-app',
    workspaceId: 'ws_wx',
    workspaceName: '微信哇',
    workspacePaths: ['/apps/ceshiwa-app', '/apps/wxaaiagentnodelogicsvr'],
  }]);

  const doc = document(localRows[0]!);
  const compiled = compileNativeReferences(doc, scope);
  expect(stripSessionMentionInstruction(compiled.text)).toBe(doc.text.trimEnd());
  expect(parseSessionMentionInstruction(compiled.text)).toEqual([{
    id: 'ses_multi',
    title: '模型推荐能力',
    directory: '/apps/ceshiwa-app',
    workspaceId: 'ws_wx',
    workspaceName: '微信哇',
    workspacePaths: ['/apps/ceshiwa-app', '/apps/wxaaiagentnodelogicsvr'],
    messages: [],
  }]);
});

test('compileAssistantSessionReferences serializes canonical @session JSON/bare tokens and rejects non-session refs', () => {
  const botScope = { host: 'host-a', draft: 'assistant-a', directory: '' };
  let doc: ReferenceDocument = { text: '帮我看看 ', references: [] };
  doc = insertNativeReference(doc, { kind: 'session', value: 'ses_with_dir', label: '登录排查', directory: '/repo/app', scope: botScope });
  doc = insertNativeReference(doc, { kind: 'session', value: 'ses_bare', label: '历史会话', scope: botScope });
  const compiled = compileAssistantSessionReferences({ ...doc, scope: botScope }, botScope);
  expect(compiled).toEqual({
    text: '帮我看看 @session:{"sessionID":"ses_with_dir","directory":"/repo/app"} @session:ses_bare ',
  });

  const nonSessionDoc = insertNativeReference({ text: 'Check ', references: [] }, { kind: 'file', value: 'src/a.ts', label: 'src/a.ts', scope: botScope });
  expect(() => compileAssistantSessionReferences({ ...nonSessionDoc, scope: botScope }, botScope)).toThrow('not supported');
});
