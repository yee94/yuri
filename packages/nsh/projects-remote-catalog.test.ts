import { expect, test, vi } from 'vitest';
import { createRemoteProjectCatalog, remoteProjectEntries } from './projects-remote-catalog';

const host = (id: string, state = 'connected', instanceId: string | undefined = `instance-${id}`) => ({
  id, name: `Fixture ${id}`, source: 'relay', state, instanceId, scopeGeneration: `scope-${id}`,
});
const project = (hostId: string, id: string, path = '/repo', paths?: string[]) => ({
  id, hostId, path, ...(paths ? { paths } : {}), remoteProjectId: `remote-${id}`, remoteState: 'ok',
});
const payload = (hosts = [host('a'), host('b')], projects = [project('a', 'solo'), project('a', 'workspace', '/repo', ['/repo', '/member two']), project('b', 'peer')]) => ({
  supported: true, hubId: 'hub-fixture', hosts, projects,
});
const session = (id: string, directory: string, updated: number, workspaceId?: string) => ({
  id, directory, time: { updated }, ...(workspaceId ? { metadata: { yuri: { workspaceId } } } : {}),
});
const page = (data: unknown[], next?: string) => ({ data, cursor: { next } });

test('Hub catalog admits only complete matching identities and retains the authoritative project order', () => {
  const projects = [project('a', 'workspace', '/repo', ['/repo', '/member two']), project('b', 'peer'), project('a', 'solo'),
    { ...project('a', 'mismatch'), instanceId: 'other' }, project('c', 'unmatched')];
  const catalog = payload([host('a'), host('b', 'offline')], projects);
  const { entries } = remoteProjectEntries(catalog);
  expect(entries.map(entry => [entry.project.id, entry.online, entry.target?.instanceId])).toEqual([
    ['workspace', true, 'instance-a'], ['peer', false, 'instance-b'], ['solo', true, 'instance-a'], ['mismatch', false, undefined], ['unmatched', false, undefined],
  ]);
  expect(remoteProjectEntries({ ...catalog, supported: false }).entries).toEqual([]);
  expect(() => remoteProjectEntries(catalog, 'other-hub')).toThrow('Hub mismatch');
});

test('returning to the same Hub keeps the loaded rows and skips a fresh catalog read', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const readCatalog = vi.fn(async () => payload([host('a')], [project('a', 'solo')]));
  const readPage = vi.fn(async (_target, path: string) => path.startsWith('/api/git/worktrees') ? [] : page([session('cached', '/repo', 10)]));
  const lane = () => ({ cacheKey: 'same-hub-lease', current: () => true, readCatalog, readPage });
  catalog.bind(lane());
  await catalog.refresh(false);
  const [entry] = catalog.entries();
  catalog.bind(undefined);
  catalog.bind(lane());
  expect(readCatalog).toHaveBeenCalledTimes(1);
  const [row] = catalog.projectState(entry!.key).rows;
  expect(catalog.open(entry!.key, row!)?.sessionId).toBe('cached');
  catalog.invalidate();
  await catalog.refresh(false);
  expect(readCatalog).toHaveBeenCalledTimes(2);
});

test('opens the correct Host instance and raw member directory even when IDs and paths collide', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const read = vi.fn(async (target: { instanceId: string }, path: string) => {
    const directory = new URL(path, 'https://fixture.invalid').searchParams.get('directory');
    if (path.startsWith('/api/git/worktrees')) return directory === '/member two' ? [{ path: '/member two' }, { path: '/external' }] : [];
    if (target.instanceId === 'instance-b') return page([session('same-id', '/repo', 30)]);
    if (directory === '/member two') return page([session('second', '/member two', 20, 'remote-workspace')]);
    if (directory === '/external') return page([session('worktree', '/external', 12, 'remote-workspace')]);
    return page([session('same-id', '/repo', 10), session('tagged', '/repo', 15, 'remote-workspace'),
      session('wrong', '/outside', 35), { ...session('child', '/repo', 40), parentID: 'same-id' },
      { ...session('archived', '/repo', 50), time: { archived: 1 } }]);
  });
  catalog.bind({ current: () => true, readCatalog: async () => payload(), readPage: read });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(7));
  const [solo, workspace, peer] = catalog.entries();
  const workspaceRows = catalog.projectState(workspace!.key).rows;
  expect(workspaceRows.map(row => row.id)).toEqual(['second', 'tagged', 'worktree']);
  expect(catalog.projectState(solo!.key).rows.map(row => row.id)).toEqual(['same-id']);
  expect(catalog.open(workspace!.key, workspaceRows[0]!)).toMatchObject({ hubId: 'hub-fixture', hostId: 'a', instanceId: 'instance-a',
    projectId: 'workspace', remoteProjectId: 'remote-workspace', projectDirectory: '/repo', projectPaths: ['/repo', '/member two'],
    sessionId: 'second', directory: '/member two', scopeGeneration: 'scope-a' });
  expect(catalog.open(peer!.key, catalog.projectState(peer!.key).rows[0]!)).toMatchObject({ hostId: 'b', instanceId: 'instance-b', sessionId: 'same-id' });
  expect(catalog.open(peer!.key, workspaceRows[0]!)).toBeUndefined();
  expect(read.mock.calls.filter(([, path]) => path.startsWith('/api/session')).map(([target, path]) => [target.instanceId, path])).toEqual([
    ['instance-a', '/api/session?directory=%2Frepo&parentID=null&limit=20&order=desc'],
    ['instance-a', '/api/session?directory=%2Fmember%20two&parentID=null&limit=20&order=desc'],
    ['instance-a', '/api/session?directory=%2Fexternal&parentID=null&limit=20&order=desc'],
    ['instance-b', '/api/session?directory=%2Frepo&parentID=null&limit=20&order=desc'],
  ]);
});

test('preserves successful members through partial failure, disables offline navigation, and scrubs denied scope', async () => {
  let snapshot = payload(), failMember = false, deny = false;
  const catalog = createRemoteProjectCatalog(() => {});
  const read = vi.fn(async (target: { hostId: string }, path: string) => {
    if (deny && target.hostId === 'a') throw Object.assign(new Error('denied'), { status: 403 });
    if (path.startsWith('/api/git/worktrees')) return [];
    if (path.includes('%2Fmember')) {
      if (failMember) throw new Error('transport');
      return page([session('second', '/member two', 5, 'remote-workspace')]);
    }
    return page([session('root', '/repo', 10)]);
  });
  catalog.bind({ current: () => true, readCatalog: async () => snapshot, readPage: read });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(6));
  const [solo, workspace, peer] = catalog.entries();
  const rows = () => catalog.projectState(workspace!.key);
  expect(rows().complete).toBe(true);
  failMember = true;
  await catalog.refresh();
  expect(rows()).toMatchObject({ rows: [expect.objectContaining({ id: 'second' })], complete: false });
  expect(catalog.projectState(peer!.key).complete).toBe(true);
  snapshot = payload([host('a', 'offline'), host('b')]);
  read.mockClear();
  await catalog.refresh();
  expect(read.mock.calls.every(([target]) => target.hostId === 'b')).toBe(true);
  expect(rows().rows).toHaveLength(1);
  expect(catalog.open(workspace!.key, rows().rows[0]!)).toBeUndefined();
  snapshot = payload();
  deny = true;
  await catalog.refresh();
  expect(rows().rows).toEqual([]);
  expect(catalog.projectState(solo!.key).rows).toEqual([]);
  expect(catalog.projectState(peer!.key).rows).toHaveLength(1);
});

test('retired lane completions cannot publish or navigate after a fresh directory read', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  let release!: (value: unknown) => void;
  const oldPage = vi.fn(() => new Promise(resolve => { release = resolve; }));
  const readCatalog = async () => payload([host('a')], [project('a', 'solo')]);
  catalog.bind({ current: () => true, readCatalog, readPage: async (_, path) => path.startsWith('/api/session') ? oldPage() : [] });
  await vi.waitFor(() => expect(oldPage).toHaveBeenCalledOnce());
  catalog.bind({ current: () => true, readCatalog, readPage: async (_, path) => path.startsWith('/api/session') ? page([session('new', '/repo', 4)], 'next-cursor') : [] });
  const [entry] = catalog.entries();
  await vi.waitFor(() => expect(catalog.projectState(entry!.key).rows.map(row => row.id)).toEqual(['new']));
  release(page([session('stale', '/repo', 8)]));
  await Promise.resolve();
  expect(catalog.projectState(entry!.key).rows.map(row => row.id)).toEqual(['new']);
  catalog.bind(undefined);
  const [row] = catalog.projectState(entry!.key).rows;
  expect(catalog.open(entry!.key, row!)).toBeUndefined();
});
