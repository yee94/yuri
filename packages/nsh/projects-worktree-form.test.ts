import { expect, test, vi } from 'vitest';
vi.mock('nsh', () => ({ signal: (initial: unknown) => { let value = initial; return Object.assign(() => value, { set(next: unknown) { value = next; } }); }, effect: vi.fn(), cleanup: vi.fn(), untracked: vi.fn(), Storage: { setItem: vi.fn() } }));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
import { Storage } from 'nsh';
import { archiveWorktreeSessions, createWorktreeForm, uniqueWorktreeName } from './projects-worktree-form';
import type { PageOperation } from './page-operations';

test('known worktree and branch names are skipped without renaming a user draft', () => {
  const candidates = ['busy-tree', 'busy-branch', 'available'];
  expect(uniqueWorktreeName(new Set(['busy-tree', 'busy-branch']), () => candidates.shift()!)).toBe('available');
});
test('ten random collisions use a checked deterministic suffix instead of an unchecked timestamp', () => {
  const generate = vi.fn(() => 'collision');
  expect(uniqueWorktreeName(new Set(['collision', 'collision-1', 'collision-2']), generate)).toBe('collision-3');
  expect(generate).toHaveBeenCalledTimes(11);
});

test('a failed preference save retries only the confirmed preference, never the acknowledged creation', async () => {
  const operation = { current: () => true } as PageOperation;
  const form = createWorktreeForm({ directory: '/repo', hostKey: 'isolated-host', active: () => true, current: () => true, capture: () => operation, worktrees: () => [] });
  form.ready.set(true); form.source.set('main');
  const create = vi.fn(async () => '/isolated/created');
  vi.mocked(Storage.setItem).mockRejectedValueOnce(new Error('Isolated preference disk failure'));
  expect(await form.submit(create)).toBeUndefined();
  expect(form.confirmedPath()).toBe('/isolated/created');
  expect(form.errors().request).toBe('Isolated preference disk failure');
  vi.mocked(Storage.setItem).mockResolvedValueOnce(undefined);
  expect(await form.submit(create)).toBe('/isolated/created');
  expect(create).toHaveBeenCalledTimes(1);
  expect(Storage.setItem).toHaveBeenLastCalledWith('worktree-source-v1:isolated-host', 'main');
});

test('a context that never became ready cannot submit a worktree through the core form owner', async () => {
  const form = createWorktreeForm({ directory: '/repo', hostKey: 'other-host', active: () => true, current: () => true, capture: () => { throw new Error('must not capture'); }, worktrees: () => [] });
  const create = vi.fn(async () => '/unexpected');
  expect(await form.submit(create)).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
});

test('worktree removal archives every page for the actual checkout and ignores unrelated or archived rows', async () => {
  const directory = '/linked worktree';
  const row = (id: string, path: string, archived?: number) => ({ id, location: { directory: path }, time: { archived } });
  const request = vi.fn()
    .mockResolvedValueOnce({ data: [row('parent', directory), row('unrelated', '/main'), row('saved', directory, 7)], cursor: { next: 'next page' } })
    .mockResolvedValueOnce({ data: [row('child', directory), row('parent', directory)], cursor: {} })
    .mockResolvedValueOnce({ session: row('parent', directory, 12) })
    .mockResolvedValueOnce({ session: row('child', directory, 12) });
  expect(await archiveWorktreeSessions({ current: () => true, request }, directory)).toBe(true);
  expect(request.mock.calls).toEqual([
    ['/api/session?directory=%2Flinked%20worktree&limit=50&order=desc'],
    ['/api/session?directory=%2Flinked%20worktree&limit=50&order=desc&cursor=next%20page'],
    ['/api/yuri/sessions/parent/archive', 'PUT', { directory, archivedAt: expect.any(Number) }],
    ['/api/yuri/sessions/child/archive', 'PUT', { directory, archivedAt: expect.any(Number) }],
  ]);
});

test('worktree removal never archives an incomplete inventory after a failed page', async () => {
  const directory = '/linked';
  const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'parent', directory }], cursor: { next: 'more' } })
    .mockRejectedValueOnce(new Error('Unavailable'));
  await expect(archiveWorktreeSessions({ current: () => true, request }, directory)).rejects.toThrow('Unavailable');
  expect(request).toHaveBeenCalledTimes(2);
});

test('worktree removal fails closed on a mismatched archive receipt', async () => {
  const directory = '/linked';
  const request = vi.fn().mockResolvedValueOnce({ data: [{ id: 'parent', directory }], cursor: {} })
    .mockResolvedValueOnce({ session: { id: 'other', directory, time: { archived: 7 } } });
  await expect(archiveWorktreeSessions({ current: () => true, request }, directory)).rejects.toThrow('archive was not confirmed');
  expect(request).toHaveBeenCalledTimes(2);
});
