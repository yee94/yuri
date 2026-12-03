import { expect, it } from 'vitest';
import type { AntigravitySnapshot } from './api';
import { projectAntigravityPermissions, projectAntigravityTranscript } from './transcript';

const session = {
  id: `agy_${'1'.repeat(32)}`, title: 'Antigravity', directory: '/repo', time: { created: 1, updated: 2 },
  metadata: { yuri: { backend: 'antigravity', sessionStatus: { type: 'idle', changedAt: 2 } } },
} satisfies AntigravitySnapshot['session'];

it('projects chronological turn keys and preserves them through settlement', () => {
  const snapshot: AntigravitySnapshot = {
    session, phase: 'running', permissions: [], nextCursor: 9,
    turns: [
      { id: 'later-sorting-receipt', sequence: 9, prompt: 'Read', status: 'completed', blocks: [] },
      { id: 'earlier-sorting-receipt', sequence: 10, prompt: 'Edit', status: 'running', modelId: 'gemini', blocks: [
        { id: 'reason', kind: 'thought', text: 'Checking' },
        { id: 'tool', kind: 'tool', toolKind: 'edit', status: 'completed', content: [
          { type: 'diff', path: '/repo/file with spaces.txt', oldText: 'before', newText: 'after' },
          { type: 'diff', path: '/other/file.txt', oldText: 'outside', newText: 'hidden' },
        ] },
      ] },
    ],
  };
  const live = projectAntigravityTranscript(snapshot);
  expect(live).toMatchObject({ cursor: '9', complete: false, turnCount: 2 });
  const keys = live.records.map(({ info }) => info.id);
  expect(keys).toEqual([...keys].sort());
  expect(live.records.at(-1)).toMatchObject({
    info: { role: 'assistant', providerID: 'antigravity', modelID: 'gemini', parentID: keys[2] },
    parts: [{ type: 'reasoning', text: 'Checking' }, {
      type: 'tool', tool: 'edit', state: { status: 'completed', metadata: { files: [{ file: 'file with spaces.txt' }] } },
    }],
  });
  snapshot.turns[1] = { ...snapshot.turns[1], status: 'completed', completed: 10 };
  const settled = projectAntigravityTranscript(snapshot);
  expect(settled.records.map(({ info }) => info.id)).toEqual(keys);
  expect(settled.records.at(-1)?.parts?.map(({ id }) => id)).toEqual(live.records.at(-1)?.parts?.map(({ id }) => id));
  expect(settled.records.at(-1)?.info.time.completed).toBe(10);
});

it('feeds the shared shell and compaction cards and exposes live one-time permission options', () => {
  const snapshot: AntigravitySnapshot = {
    session, phase: 'running', nextCursor: null,
    permissions: [{ id: 'p', title: 'Run checks', options: [
      { id: 'yes', label: 'Allow once', kind: 'allow_once' },
      { id: 'never', label: 'Always allow', kind: 'allow_always' },
      { id: 'no', label: 'Reject', kind: 'reject_once' },
    ] }],
    turns: [
      { id: 'shell', sequence: 1, prompt: 'printf test', mode: 'shell', status: 'failed', blocks: [
        { id: 'shell-output', kind: 'shell', text: 'test', exitCode: 7, truncated: true },
      ] },
      { id: 'compact', sequence: 2, prompt: '/compact', status: 'completed', blocks: [] },
    ],
  };
  const page = projectAntigravityTranscript(snapshot);
  expect(page).toMatchObject({ complete: true, turnCount: 2, records: [
    { info: { role: 'user' }, parts: [{ type: 'text', shellAction: { status: 'error', output: 'test', exitCode: 7, truncated: true } }] },
    { info: { role: 'assistant', clientRole: 'compaction' }, parts: [{ type: 'compaction', status: 'completed' }] },
  ] });
  expect(projectAntigravityPermissions(snapshot)).toMatchObject([{ id: 'p', responses: ['once', 'reject'] }]);
  expect(projectAntigravityPermissions({ ...snapshot, phase: 'stopping' })).toEqual([]);
});
