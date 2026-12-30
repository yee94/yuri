import { expect, test, vi } from 'vitest';
import {
  createRemoteProjectActivityTracker,
  createRemoteProjectCatalog,
  createRemoteProjectCatalogCache,
  prewarmRemoteProjectsCatalog,
  readRemoteSessionPage,
  remoteCatalogCacheScope,
  remoteProjectDraft,
  remoteProjectEntries,
} from './projects-remote-catalog';
import { effectiveRemoteOrder, orderScopedSessions, remoteOrderScopeKey } from './session-order';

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

test('global search finds linked projects and message-only conversations without crossing hosts or directories', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const requests: string[] = [];
  catalog.bind({ current: () => true, cacheKey: 'search',
    readCatalog: async () => payload([host('a'), host('b'), host('c', 'offline')], [
      { ...project('a', 'solo'), label: 'Needle' }, project('b', 'peer'), project('c', 'offline'),
    ]),
    readPage: async (target, path) => {
      if (path.startsWith('/api/git/')) return [];
      if (path.includes('search=')) {
        requests.push(target.hostId);
        if (target.hostId === 'b') throw new Error('title index unavailable');
        return page([{ ...session('same', '/repo', 10), title: 'Needle' }]);
      }
      if (path.startsWith('/api/yuri/content-search?')) {
        requests.push(target.hostId);
        return { hits: ['/repo', '/outside'].map(directory => ({ directory, sessionID: directory === '/repo' ? 'same' : 'outside',
          title: 'Chat', messageID: `message-${target.hostId}`, snippet: 'Needle', role: 'user', createdAt: 8 })) };
      }
      return page([]);
    },
  });
  const results = await catalog.search('Needle');
  expect(results).toHaveLength(2);
  for (const id of ['a', 'b']) expect(results).toContainEqual(expect.objectContaining({
    target: expect.objectContaining({ hostId: id, sessionId: 'same' }), hit: expect.objectContaining({ messageID: `message-${id}` }),
  }));
  expect(requests.sort()).toEqual(['a', 'a', 'b', 'b']);
  expect(catalog.searchProjects('Needle')).toMatchObject([{ draft: { hubProjectId: 'solo', remote: { hostId: 'a' } } }]);
  expect(catalog.searchProjects('/repo')).toHaveLength(2);
});

test('fills a crowded host page from linked directories only, without repeating a complete domain', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const searches: string[] = [];
  catalog.bind({ current: () => true, cacheKey: 'crowded',
    readCatalog: async () => payload([host('a')], [project('a', 'solo')]),
    readPage: async (_, path) => {
      if (path.startsWith('/api/git/')) return [];
      if (path.includes('search=')) {
        searches.push(path);
        return path.includes('directory=%2Frepo') ? page([session('linked', '/repo', 1)]) : page([session('other', '/other', 2)], 'more');
      }
      if (path.includes('content-search')) { searches.push(path); return { hits: [] }; }
      return page([]);
    },
  });
  expect(await catalog.search('crowded')).toMatchObject([{ target: { sessionId: 'linked' } }]);
  expect(searches).toHaveLength(3);
  expect(await catalog.search('cancelled', () => false)).toEqual([]);
  expect(searches).toHaveLength(3);
});

test('readRemoteSessionPage keeps visible scheduled/trigger sessions and hides background ones', () => {
  const result = readRemoteSessionPage(
    page([
      { ...session('hidden-sched', '/repo', 10), title: 'Patrol', metadata: { yuri: { scheduledTask: { taskID: 't1' } } } },
      { ...session('visible-sched', '/repo', 20), title: 'CNB Issue #13: Fix login', metadata: { yuri: { scheduledTask: { taskID: 't1', visible: true } } } },
      { ...session('hidden-script', '/repo', 30), title: 'Adhoc helper', metadata: { yuri: { script: { runId: 'r1', visible: false } } } },
      { ...session('visible-trigger', '/repo', 40), title: 'Follow up', metadata: { yuri: { assistant: { assistantID: 'a1' }, assistantTrigger: { triggerId: 'trg1', visible: true } } } },
    ]),
    '/repo',
  );
  expect(result.rows.map(r => r.id)).toEqual(['visible-sched', 'visible-trigger']);
});

test('remote drafts carry the peer project ID and image version through the Hub catalog', () => {
  const iconImage = { mime: 'image/png', source: 'custom', updatedAt: 29 };
  const [entry] = remoteProjectEntries(payload([host('a')], [{ ...project('a', 'solo'), iconImage, icon: 'rocket', color: 'primary' }])).entries;
  const draft = remoteProjectDraft(entry!.project, entry!.target!, 'Peer');
  expect(draft.project).toMatchObject({ id: 'remote-solo', iconImage: { updatedAt: 29 }, icon: 'rocket', color: 'primary' });
  expect(draft.remote).toEqual(entry!.target);
});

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

test('reuses only confirmed live summaries and drops receipts on lease changes and disk hydration', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const tag = 'a'.repeat(32), paths: string[] = [];
  let scopeGeneration = 'first';
  const lane = {
    current: () => true,
    readCatalog: async () => payload([{ ...host('a'), scopeGeneration }], [project('a', 'solo')]),
    readPage: async () => [],
    readSummary: async (_: unknown, path: string) => {
      paths.push(path);
      const base = { hubId: 'hub-fixture', hostId: 'a', stale: false, summaryTag: tag };
      return path.includes('?') ? { ...base, unchanged: true } : { ...base, pinnedSessionIds: [], directories: [
        { directory: '/repo', lastSyncedAt: 1, sessions: [session('first', '/repo', 10)] },
      ] };
    },
  };
  catalog.bind(lane);
  await catalog.refresh();
  const key = catalog.entries()[0]!.key;
  const original = catalog.projectState(key).summary;
  await catalog.refresh();
  expect(catalog.projectState(key).summary).toBe(original);
  expect(catalog.projectState(key).rows[0]?.id).toBe('first');
  scopeGeneration = 'second';
  await catalog.refresh();
  const restored = createRemoteProjectCatalog(() => {});
  restored.bind({ ...lane, seed: { snapshot: catalog.exportSnapshot()!, live: false, fresh: false } });
  await restored.refresh();
  expect(paths).toEqual(['/summaries', `/summaries?summaryTag=${tag}`, '/summaries', '/summaries']);
});

test('rejects mismatched summary receipts and recovers with full reads from a legacy Hub', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const paths: string[] = [], tag = 'b'.repeat(32);
  catalog.bind({
    current: () => true,
    readCatalog: async () => payload([host('a')], [project('a', 'solo')]),
    readPage: async () => [],
    readSummary: async (_, path) => {
      paths.push(path);
      const base = { hubId: 'hub-fixture', hostId: 'a', stale: false };
      if (paths.length === 2) return { ...base, unchanged: true, summaryTag: 'c'.repeat(32) };
      return { ...base, ...(paths.length === 1 ? { summaryTag: tag } : {}), pinnedSessionIds: [], directories: [
        { directory: '/repo', lastSyncedAt: 1, sessions: [session(`item-${paths.length}`, '/repo', 10)] },
      ] };
    },
  });
  for (const expected of ['item-1', 'item-1', 'item-3', 'item-4']) {
    await catalog.refresh();
    expect(catalog.projectState(catalog.entries()[0]!.key).rows[0]?.id).toBe(expected);
  }
  expect(paths).toEqual(['/summaries', `/summaries?summaryTag=${tag}`, '/summaries', '/summaries']);
});

test('recovers a missed idle summary without another event or rereading healthy hosts and directories', async () => {
  vi.useFakeTimers();
  const catalog = createRemoteProjectCatalog(() => {});
  const reads: string[] = [];
  const readPage = vi.fn(async () => []);
  const readCatalog = vi.fn(async () => payload([host('a'), host('b')], [project('a', 'one'), project('b', 'two')]));
  let finished = false;
  try {
    catalog.bind({ current: () => true, readCatalog, readPage, readTaskIndex: async () => { throw Error('unexpected fallback'); },
      readSummary: async t => {
        reads.push(t.hostId);
        if (t.hostId === 'a' && finished && reads.filter(id => id === 'a').length === 2) throw { status: 503 };
        const type = t.hostId === 'a' && finished ? 'idle' : 'busy';
        return { hostId: t.hostId, stale: false, pinnedSessionIds: [], directories: [{ directory: '/repo', lastSyncedAt: 1,
          sessions: [{ ...session('same', '/repo', 10), metadata: { yuri: { sessionStatus: { type, changedAt: 10 } } } }],
        }] };
      },
    });
    await catalog.refresh(false);
    const state = (i: number) => catalog.projectState(catalog.entries()[i]!.key);
    const expectStatus = (i: number, type: string) => expect(state(i).summary).toMatchObject({
      stale: false, directories: [{ sessions: [{ metadata: { yuri: { sessionStatus: { type } } } }] }],
    });
    expectStatus(0, 'busy');
    finished = true;
    catalog.invalidate();
    await catalog.refresh(false);
    expect(state(0).taskRows.map(row => row.id)).toEqual(['same']);
    expect(state(0).summary?.stale).toBe(true);
    const healthy = state(1).summary;
    await vi.advanceTimersByTimeAsync(5_000);
    expectStatus(0, 'idle');
    expectStatus(1, 'busy');
    expect(state(1).summary).toBe(healthy);
    await catalog.refresh(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reads).toEqual(['a', 'b', 'a', 'b', 'a']);
    expect(readCatalog).toHaveBeenCalledTimes(2);
    expect(readPage).toHaveBeenCalledTimes(4);
  } finally { catalog.suspend(); vi.useRealTimers(); }
});

test('a new event supersedes the pending summary retry before the debounced catalog refresh', async () => {
  vi.useFakeTimers();
  const catalog = createRemoteProjectCatalog(() => {});
  const readCatalog = vi.fn(async () => payload([host('a')], [project('a', 'one')]));
  const readSummary = vi.fn().mockRejectedValueOnce({ status: 503 }).mockResolvedValue({ hostId: 'a', stale: false, directories: [] });
  try {
    catalog.bind({ current: () => true, readCatalog, readSummary, readPage: async (_t, p) => p.startsWith('/api/git/') ? [] : page([]) });
    await catalog.refresh(false);
    await vi.advanceTimersByTimeAsync(450);
    catalog.invalidate();
    await vi.advanceTimersByTimeAsync(150);
    await catalog.refresh(false);
    expect(readCatalog).toHaveBeenCalledTimes(2);
    expect(readSummary).toHaveBeenCalledTimes(2);
  } finally { catalog.suspend(); vi.useRealTimers(); }
});

test('failed summaries remain refreshable and stop retrying after two attempts or suspension', async () => {
  vi.useFakeTimers();
  const catalog = createRemoteProjectCatalog(() => {});
  const readSummary = vi.fn(async () => { throw { status: 503 }; });
  const lane = { current: () => true, readCatalog: async () => payload([host('a')], [project('a', 'one')]),
    readPage: async (_: unknown, path: string) => path.startsWith('/api/git/') ? [] : page([]), readSummary };
  try {
    catalog.bind(lane);
    await catalog.refresh(false);
    await catalog.refresh(false);
    expect(readSummary).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readSummary).toHaveBeenCalledTimes(4);
    await catalog.refresh(false);
    catalog.suspend();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readSummary).toHaveBeenCalledTimes(5);
  } finally { catalog.suspend(); vi.useRealTimers(); }
});

test('a fresh cache timestamp cannot validate a failed summary or let a retired retry overwrite a new lease', async () => {
  vi.useFakeTimers();
  const catalog = createRemoteProjectCatalog(() => {});
  const summary = (id: string) => ({ hostId: 'a', stale: false, pinnedSessionIds: [], directories: [
    { directory: '/repo', lastSyncedAt: 1, sessions: [session(id, '/repo', 10)] },
  ] });
  const lane = { current: () => true, readCatalog: async () => payload([host('a')], [project('a', 'one')]), readPage: async () => [] };
  let resolve!: (value: unknown) => void;
  const pending = new Promise<unknown>(done => { resolve = done; });
  const readSummary = vi.fn().mockResolvedValueOnce(summary('old')).mockRejectedValueOnce({ status: 503 }).mockReturnValueOnce(pending);
  try {
    catalog.bind({ ...lane, cacheKey: 'old', readSummary });
    await catalog.refresh(false);
    await catalog.refresh();
    const snapshot = catalog.exportSnapshot()!;
    await vi.advanceTimersByTimeAsync(500);
    expect(readSummary).toHaveBeenCalledTimes(3);
    const recovered = vi.fn(async () => summary('current'));
    catalog.bind({ ...lane, cacheKey: 'current', seed: { snapshot, live: true, fresh: true }, readSummary: recovered });
    await catalog.refresh(false);
    resolve(summary('late'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(recovered).toHaveBeenCalledOnce();
    expect(catalog.projectState(catalog.entries()[0]!.key).rows.map(row => row.id)).toEqual(['current']);
  } finally { catalog.suspend(); vi.useRealTimers(); }
});

test('returning to the same Hub keeps the loaded rows and skips a fresh catalog read', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const readCatalog = vi.fn(async () => payload([host('a')], [project('a', 'solo')]));
  const readPage = vi.fn(async (_target, path: string) => path.startsWith('/api/git/worktrees') ? [] : page([session('cached', '/repo', 10)]));
  const lane = () => ({ cacheKey: 'same-hub-lease', current: () => true, readCatalog, readPage });
  catalog.bind(lane());
  await catalog.refresh(false);
  expect(catalog.observationHub()).toBe('hub-fixture');
  const [entry] = catalog.entries();
  catalog.bind(undefined);
  expect(catalog.observationHub()).toBeUndefined();
  catalog.bind(lane());
  expect(catalog.observationHub()).toBe('hub-fixture');
  expect(readCatalog).toHaveBeenCalledTimes(1);
  const [row] = catalog.projectState(entry!.key).rows;
  expect(catalog.open(entry!.key, row!)?.sessionId).toBe('cached');
  catalog.invalidate();
  await catalog.refresh(false);
  expect(readCatalog).toHaveBeenCalledTimes(2);
});

test('observes a registered project while idle and releases the feed after its last reference is removed', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const hosts = [host('a', 'offline')];
  let snapshot = payload(hosts, []);
  catalog.bind({ current: () => true, readCatalog: async () => snapshot, readPage: async () => [] });
  await catalog.refresh(false);
  expect(catalog.observationHub()).toBeUndefined();
  snapshot = payload(hosts, [project('a', 'solo')]);
  await catalog.refresh();
  expect(catalog.observationHub()).toBe('hub-fixture');
  expect(catalog.entries()[0]?.online).toBe(false);
  snapshot = payload(hosts, []);
  await catalog.refresh();
  expect(catalog.observationHub()).toBeUndefined();
});

test('a replacement Hub lease has its own catalog and observation identity', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const lane = (hubId: string) => ({ cacheKey: hubId, current: () => true,
    readCatalog: async () => ({ ...payload([host('a', 'idle')], [project('a', hubId)]), hubId }), readPage: async () => [] });
  catalog.bind(lane('first'));
  await catalog.refresh(false);
  expect(catalog.observationHub()).toBe('first');
  catalog.bind(lane('replacement'));
  expect(catalog.entries()).toEqual([]);
  expect(catalog.observationHub()).toBeUndefined();
  await catalog.refresh(false);
  expect(catalog.observationHub()).toBe('replacement');
  expect(catalog.entries().map(entry => entry.project.id)).toEqual(['replacement']);
});

test('Hub layout keeps acknowledged mixed ordering and collapse through a stale refresh', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const initial = { hubId: 'hub-fixture', order: ['local', 'solo'], collapsed: { solo: false } };
  const saved = { hubId: 'hub-fixture', order: ['solo', 'local'], collapsed: { local: false, solo: true } };
  let readLayout = async (): Promise<unknown> => ({ hubProjectLayout: initial });
  catalog.bind({ current: () => true, readCatalog: async () => payload([], []), readPage: async () => [], readLayout: () => readLayout() });
  await vi.waitFor(() => expect(catalog.layout()).toEqual(initial));
  let complete!: (value: unknown) => void;
  readLayout = () => new Promise(resolve => { complete = resolve; });
  const refresh = catalog.refresh();
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
  catalog.acceptLayout(saved, 'hub-fixture');
  complete({ hubProjectLayout: initial, projectSortOrder: 'z-a' });
  await refresh;
  expect(catalog.layout()).toEqual(saved);
  expect(() => catalog.acceptLayout({ ...saved, hubId: 'other' }, 'hub-fixture')).toThrow('Hub mismatch');
  readLayout = async () => { throw new Error('temporarily offline'); };
  await catalog.refresh();
  expect(catalog.layout()).toEqual(saved);
  expect(catalog.sortOrder()).toBe('z-a');
  readLayout = async () => null;
  await catalog.refresh(false);
  expect(catalog.layout()).toEqual(saved);
  expect(catalog.sortOrder()).toBe('z-a');
  readLayout = async () => ({ hubProjectLayout: initial, projectSortOrder: 'recent' });
  await catalog.refresh(false);
  expect(catalog.layout()).toEqual(initial);
  expect(catalog.sortOrder()).toBe('recent');
});

test('reads project sorting on a Host without Hub project layout', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  catalog.bind({ current: () => true, readCatalog: async () => ({ ...payload([], []), supported: false }), readPage: async () => [],
    readLayout: async () => ({ projectSortOrder: 'a-z' }) });
  await catalog.refresh(false);
  expect(catalog.layout()).toBeNull();
  expect(catalog.sortOrder()).toBe('a-z');
});

test('only promotes fresh activity and retries failed writes without replacing confirmed order', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const initial = { hubId: 'hub-fixture', order: ['local', 'peer'], collapsed: {} };
  const saved = { ...initial, order: ['peer', 'local'] };
  const promote = vi.fn(async (activity: Record<string, number>) => ({ hubProjectLayout: saved, projectOrderActivity: { since: 100, byId: activity } }));
  catalog.bind({ current: () => true, readCatalog: async () => payload([], []), readPage: async () => [], promote,
    readLayout: async () => ({ hubProjectLayout: initial, projectOrderActivity: { since: 100, byId: {} } }) });
  await catalog.refresh(false);
  await catalog.promote(new Map([['local', 90], ['peer', 100]]));
  expect(promote).not.toHaveBeenCalled();
  promote.mockRejectedValueOnce(new Error('offline'));
  const update = new Map([['local', 90], ['peer', 110]]);
  await catalog.promote(update);
  expect(catalog.layout()).toEqual(initial);
  await Promise.all([catalog.promote(update), catalog.promote(update)]);
  expect(catalog.layout()).toEqual(saved);
  expect(promote).toHaveBeenLastCalledWith({ peer: 110 });
  for (let i = 0; i < 50; i++) await catalog.promote(new Map([['peer', 110 + i]]));
  expect(promote).toHaveBeenCalledTimes(2);
  catalog.acceptLayout(initial, initial.hubId, { since: 200, byId: {} });
  await catalog.promote(update);
  expect(catalog.layout()).toEqual(initial);
  expect(promote).toHaveBeenCalledTimes(2);
});

test('two clients reconcile mixed Hub order and independent remote ranks for identical paths', async () => {
  const snapshot = (revision: number, ids: string[]) => ({ revision, sessionOrderByScope: { '/repo': ids }, sessionOrderActivityByScope: { '/repo': { a: 2, b: 1 } } });
  const old = snapshot(1, ['a', 'b']);
  let targetOrder = old;
  let layout = { hubId: 'hub-fixture', order: ['local', 'peer', 'solo'], collapsed: { peer: true } };
  let byId: Record<string, number> = {};
  const settings = () => ({ hubProjectLayout: layout, projectOrderActivity: { since: 100, byId } });
  const desktop = createRemoteProjectCatalog(() => {}), mobile = createRemoteProjectCatalog(() => {});
  const orderReads: string[] = [];
  for (const client of [desktop, mobile]) {
    client.bind({ current: () => true, readCatalog: async () => payload(undefined, [project('a', 'solo'), project('a', 'other', '/extra'), project('b', 'peer')]),
      readLayout: async () => settings(), readSummary: async t => ({ hostId: t.hostId, stale: false }),
      readPage: async (t, path) => {
        if (path === '/api/session-folders/order') { orderReads.push(t.hostId); return t.hostId === 'a' ? targetOrder : old; }
        if (path.startsWith('/api/git/')) return [];
        return page([session('a', '/repo', 2), session('b', '/repo', 1)]);
      },
      promote: async activity => {
        byId = activity;
        layout = { ...layout, order: [...Object.keys(activity), ...layout.order.filter(id => !(id in activity))] };
        mobile.invalidate();
        return settings();
      },
    });
    await client.refresh(false);
  }
  expect(orderReads.sort()).toEqual(['a', 'a', 'b', 'b']);
  targetOrder = snapshot(2, ['b', 'a']);
  await desktop.promote(new Map([['solo', 200]]));
  await mobile.refresh(false);
  expect(mobile.layout()).toEqual(desktop.layout());
  expect(mobile.layout()).toMatchObject({ order: ['solo', 'local', 'peer'], collapsed: { peer: true } });
  const ids = (id: string) => {
    const entry = mobile.entries().find(e => e.project.id === id)!;
    const state = mobile.projectState(entry.key);
    return orderScopedSessions(state.rows, remoteOrderScopeKey(entry.project), effectiveRemoteOrder(state.summary?.order ?? null, old), r => r.activity).map(r => r.id);
  };
  expect(ids('solo')).toEqual(['b', 'a']);
  expect(ids('peer')).toEqual(['a', 'b']);
  targetOrder = old;
  await mobile.refresh();
  expect(ids('solo')).toEqual(['b', 'a']);
});

test('loads another page only for the selected remote workspace directory', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const directories = ['/repo', '/member two'];
  const readPage = vi.fn(async (_target, path: string) => {
    if (path.startsWith('/api/git/worktrees')) return [];
    const parameters = new URL(path, 'https://fixture.invalid').searchParams;
    const directory = parameters.get('directory')!;
    const cursor = parameters.get('cursor');
    return page([session(`${directory}-${cursor ?? 'first'}`, directory, 20, 'remote-workspace')], cursor ? undefined : 'next');
  });
  catalog.bind({ current: () => true, readCatalog: async () => payload([host('a')], [project('a', 'workspace', '/repo', directories)]), readPage });
  await catalog.refresh(false);
  const [entry] = catalog.entries();
  expect(catalog.projectState(entry!.key).moreDirectories).toEqual(new Set(directories));
  readPage.mockClear();
  await catalog.more(entry!.key, '/member two');
  expect(readPage.mock.calls.map(([, path]) => path)).toEqual(['/api/session?directory=%2Fmember%20two&parentID=null&limit=20&order=desc&cursor=next']);
  expect(catalog.projectState(entry!.key).moreDirectories).toEqual(new Set(['/repo']));
  expect(catalog.projectState(entry!.key).rows.map(row => row.id)).toContain('/member two-next');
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

test('binds a linked worktree action to its actual checkout and refuses stale topology', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  let fail = false;
  const readPage = async (_: unknown, path: string) => {
    if (!path.startsWith('/api/git/worktrees')) return page([]);
    if (fail) throw new Error('Unavailable');
    return [{ path: '/repo', branch: 'main' }, { path: '/linked', branch: 'feature' }];
  };
  catalog.bind({ current: () => true, readCatalog: async () => payload([host('a')], [project('a', 'nested', '/repo/member')]), readPage });
  await catalog.refresh(false);
  const key = catalog.entries()[0]!.key;
  expect(catalog.worktree(key, '/repo/member')).toBeUndefined();
  expect(catalog.worktree(key, '/linked/member')).toEqual({ projectDirectory: '/repo/member', directory: '/linked/member', path: '/linked', branch: 'feature' });
  fail = true;
  await catalog.refresh();
  expect(catalog.projectState(key).paths).toContain('/linked/member');
  expect(catalog.worktree(key, '/linked/member')).toBeUndefined();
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
  const [entry] = catalog.entries();
  catalog.bind({ current: () => true, readCatalog, readPage: async (_, path) => path.startsWith('/api/session') ? page([session('new', '/repo', 4)], 'next-cursor') : [] });
  expect(catalog.entries()).toEqual([]);
  await vi.waitFor(() => expect(catalog.projectState(entry!.key).rows.map(row => row.id)).toEqual(['new']));
  release(page([session('stale', '/repo', 8)]));
  await Promise.resolve();
  expect(catalog.projectState(entry!.key).rows.map(row => row.id)).toEqual(['new']);
  catalog.bind(undefined);
  const [row] = catalog.projectState(entry!.key).rows;
  expect(catalog.open(entry!.key, row!)).toBeUndefined();
});

test('uses scoped Hub summaries for the visible directory, pages archive separately, and filters remote title results by ownership', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const readPage = vi.fn(async (_, path: string) => {
    if (path.startsWith('/api/git/worktrees')) return [];
    if (path.includes('search=')) return page([{ ...session('found', '/repo', 11), title: 'Needle' }, session('outside', '/outside', 12)]);
    if (path.startsWith('/api/yuri/session-index/archives?tasks=false') && path.includes('directory=%2Frepo')) {
      return path.includes('cursor=older')
        ? page([{ ...session('old', '/repo', 5), time: { archived: 8, updated: 5 } }])
        : page([], 'older');
    }
    throw new Error('Directory already covered by the Hub index');
  });
  const lane = { cacheKey: 'test-lease', current: () => true, readCatalog: async () => payload([host('a')], [project('a', 'solo')]), readPage,
    readSummary: async () => ({ hubId: 'hub-fixture', hostId: 'a', stale: false, revision: 1, pinnedSessionIds: ['new'],
      unread: { revision: 2, sessions: { new: { directory: '/repo', unreadCount: 1, revision: 2 } } },
      directories: [{ directory: '/repo', sessions: [session('new', '/repo', 10)], lastSyncedAt: 1 }] }) };
  catalog.bind(lane);
  await catalog.refresh(false);
  const [entry] = catalog.entries();
  expect(catalog.projectState(entry!.key)).toMatchObject({ complete: true, rows: [{ id: 'new' }], summary: { pinnedSessionIds: ['new'], unread: { sessions: { new: { unreadCount: 1 } } } } });
  expect(readPage.mock.calls.map(([, path]) => path)).toEqual(['/api/git/worktrees?directory=%2Frepo']);
  expect(await catalog.search('Needle')).toMatchObject([{ target: { hostId: 'a', sessionId: 'found', directory: '/repo' }, draft: { project: { id: 'remote-solo' } } }]);
  catalog.bind({ ...lane, archived: true });
  await catalog.refresh(false);
  expect(catalog.projectState(entry!.key)).toMatchObject({ rows: [], hasMore: true });
  await catalog.more(entry!.key);
  expect(catalog.projectState(entry!.key).hasMore).toBe(false);
  const archived = catalog.projectState(entry!.key).rows;
  expect(archived).toMatchObject([{ id: 'old', archived: true }]);
  expect(catalog.open(entry!.key, archived[0]!)).toMatchObject({ sessionId: 'old' });
});

test('invalidate() during an in-flight catalog read queues a follow-up read instead of being dropped', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const readCatalog = vi.fn(async () => {
    reads++;
    if (reads === 1) await gate;
    return payload([host('a')], [project('a', 'solo')]);
  });
  const readPage = vi.fn(async (_target, path: string) => path.startsWith('/api/git/worktrees') ? [] : page([]));
  catalog.bind({ cacheKey: 'invalidate-flight', current: () => true, readCatalog, readPage });
  const first = catalog.refresh(false);
  catalog.invalidate();
  release();
  await first;
  await vi.waitFor(() => expect(readCatalog).toHaveBeenCalledTimes(2));
});

test('orders and deduplicates remote project sessions by activityUpdatedAt when time.updated does not advance', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  const lane = {
    cacheKey: 'remote-activity-order',
    current: () => true,
    readCatalog: async () => payload([host('a')], [project('a', 'solo')]),
    readPage: async (_target: unknown, path: string) => path.startsWith('/api/git/worktrees') ? [] : page([]),
    readSummary: async () => ({
      hubId: 'hub-fixture',
      hostId: 'a',
      stale: false,
      revision: 1,
      pinnedSessionIds: [],
      directories: [{
        directory: '/repo',
        lastSyncedAt: 1,
        sessions: [
          { ...session('older-bumped', '/repo', 100), metadata: { yuri: { titleRefresh: { activityUpdatedAt: 500 } } } },
          session('newer-idle', '/repo', 200),
        ],
      }],
    }),
  };
  catalog.bind(lane);
  await catalog.refresh(false);
  const [entry] = catalog.entries();
  expect(catalog.projectState(entry!.key).rows.map(r => r.id)).toEqual(['older-bumped', 'newer-idle']);
});

test('pre-connects idle hosts before scoped remote reads, prefers live pinnedSessionIds/unread, and avoids flicker across scopeGeneration rotation', async () => {
  let changeCount = 0;
  const catalog = createRemoteProjectCatalog(() => { changeCount++; });
  let liveScope = 'scope-1';
  let hostState = 'idle';
  const connectHost = vi.fn(async (hostId: string) => {
    hostState = 'connected';
    return {
      host: { id: hostId, name: `Fixture ${hostId}`, source: 'ssh', state: 'connected', instanceId: `instance-${hostId}`, scopeGeneration: liveScope },
    };
  });
  const confirmTarget = (target: { scopeGeneration?: string }) => {
    // Mirrors iOS/Android native RuntimeBridge RemoteTarget.confirm() strict scopeGeneration check.
    if (hostState === 'connected' && target.scopeGeneration !== liveScope) {
      throw new Error('stale_host');
    }
  };
  const readPage = vi.fn(async (target: { scopeGeneration?: string }, path: string) => {
    confirmTarget(target);
    if (path === '/api/session-folders/order') return { revision: 1, sessionOrderByScope: {}, sessionOrderActivityByScope: {} };
    if (path.startsWith('/api/git/worktrees')) return [];
    return page([session('pin-1', '/repo', 50), session('recent-2', '/repo', 200)]);
  });
  const readTaskIndex = vi.fn(async (target: { scopeGeneration?: string }) => {
    confirmTarget(target);
    return {
      available: true,
      revision: 3,
      pinnedSessionIds: ['pin-1'],
      directories: [{ directory: '/repo', lastSyncedAt: 1, sessions: [session('pin-1', '/repo', 50), session('recent-2', '/repo', 200)] }],
    };
  });
  const readUnread = vi.fn(async (target: { scopeGeneration?: string }) => {
    confirmTarget(target);
    return { revision: 2, sessions: { 'recent-2': { directory: '/repo', unreadCount: 1, hasError: false, manual: false, revision: 2 } } };
  });
  catalog.bind({
    cacheKey: 'mobile-relay-idle',
    current: () => true,
    readCatalog: async () => payload(
      [{ id: 'a', name: 'Fixture a', source: 'ssh', state: hostState, instanceId: 'instance-a', ...(hostState === 'connected' ? { scopeGeneration: liveScope } : {}) }],
      [project('a', 'solo')],
    ),
    connectHost,
    readSummary: async (target) => {
      confirmTarget(target);
      // Stale Hub remote_organization snapshot carries empty pinnedSessionIds: live index must win.
      return { hubId: 'hub-fixture', hostId: 'a', stale: false, pinnedSessionIds: [] };
    },
    readTaskIndex,
    readUnread,
    readPage,
  });
  await catalog.refresh(false);
  expect(connectHost).toHaveBeenCalledWith('a');
  const [entry] = catalog.entries();
  const state = catalog.projectState(entry!.key);
  expect(state.online).toBe(true);
  expect(state.summary?.pinnedSessionIds).toEqual(['pin-1']);
  expect(state.summary?.unread?.sessions['recent-2']?.unreadCount).toBe(1);
  expect(state.taskRows.map(r => r.id)).toEqual(['recent-2', 'pin-1']);

  // Rotating scopeGeneration on reconnect preserves cached rows and coalesces refresh to 1 changed().
  liveScope = 'scope-2';
  changeCount = 0;
  let sawEmptyDuringRefresh = false;
  await catalog.refresh(true);
  if (catalog.projectState(entry!.key).rows.length === 0) sawEmptyDuringRefresh = true;
  expect(sawEmptyDuringRefresh).toBe(false);
  expect(changeCount).toBe(1);
  expect(catalog.projectState(entry!.key).rows.map(r => r.id)).toEqual(['recent-2', 'pin-1']);
});

test('createRemoteProjectActivityTracker ignores initial remote connection baseline and only promotes genuine new activity', () => {
  const tracker = createRemoteProjectActivityTracker();
  // Before remote connects, latestActivity is 0 -> nothing promoted.
  expect([...tracker.collect('hub-1', [['remote-a', 0]])]).toEqual([]);
  // Remote finishes connecting and reports historical timestamp -> recorded as baseline, never promotes!
  expect([...tracker.collect('hub-1', [['remote-a', 5_000]])]).toEqual([]);
  // Same timestamp on later refreshes -> still never promotes.
  expect([...tracker.collect('hub-1', [['remote-a', 5_000]])]).toEqual([]);
  // Genuine new message arrives on remote -> promotes!
  expect([...tracker.collect('hub-1', [['remote-a', 6_000]])]).toEqual([['remote-a', 6_000]]);
  // Switching Hub resets baselines cleanly.
  expect([...tracker.collect('hub-2', [['remote-a', 9_000]])]).toEqual([]);
});

test('prewarmRemoteProjectsCatalog + catalog cache seeds same-lease views immediately, persists across restarts, keeps taskRows on temporary unbind, and retires authorization cleanly', async () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: vi.fn(async (k: string) => store.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
    removeItem: vi.fn(async (k: string) => { store.delete(k); }),
  };
  const cache = createRemoteProjectCatalogCache();
  const scopeKey = remoteCatalogCacheScope({ id: 'hub-conn', authorizationID: 'auth-1' }, false)!;
  const readCatalog = vi.fn(async () => payload([host('a')], [project('a', 'solo')]));
  const readLayout = vi.fn(async () => ({ hubProjectLayout: { hubId: 'hub-fixture', order: ['solo', 'local'], collapsed: {} } }));
  const readSummary = vi.fn(async () => ({
    hubId: 'hub-fixture',
    hostId: 'a',
    stale: false,
    revision: 5,
    pinnedSessionIds: ['pin-1'],
    unread: { revision: 2, sessions: { 's-1': { directory: '/repo', unreadCount: 1, hasError: false, manual: false, revision: 2 } } },
    directories: [{ directory: '/repo', lastSyncedAt: 100, sessions: [session('s-1', '/repo', 200), session('pin-1', '/repo', 50)] }],
  }));
  const readPage = vi.fn(async (_t: unknown, p: string) => p.startsWith('/api/git/worktrees') ? [] : page([]));

  await prewarmRemoteProjectsCatalog({
    scopeKey,
    lease: 'lease-1',
    current: () => true,
    request: async (p) => p === '/api/hosts' ? readCatalog() : readLayout(),
    remoteRequest: async (t, p) => p === '/summaries' ? readSummary() : readPage(t, p),
    storage,
    cache,
  });

  // 1. Same-lease mount consumes prewarmed live+fresh snapshot on frame 0 without duplicate HTTP.
  const cached = cache.peek(scopeKey)!;
  expect(cached.lease).toBe('lease-1');
  const readCatalogView = vi.fn(() => readCatalog());
  const view = createRemoteProjectCatalog(() => {});
  view.bind({
    cacheKey: 'lease-1',
    seed: { snapshot: cached.snapshot, live: true, fresh: true },
    current: () => true,
    readCatalog: readCatalogView,
    readPage,
    readSummary,
    readTaskIndex: async () => { throw new Error('aggregated summary already includes directories'); },
  });
  expect(readCatalogView).not.toHaveBeenCalled();
  const [entry] = view.entries();
  expect(view.layout()?.order).toEqual(['solo', 'local']);
  expect(view.projectState(entry!.key).online).toBe(true);
  expect(view.projectState(entry!.key).rows.map(r => r.id)).toEqual(['s-1', 'pin-1']);
  expect(view.projectState(entry!.key).taskRows.map(r => r.id)).toEqual(['s-1', 'pin-1']);

  // 2. Temporary bind(undefined) (e.g. pushing a Chat and swiping back) retains taskRows!
  view.bind(undefined);
  expect(view.projectState(entry!.key).taskRows.map(r => r.id)).toEqual(['s-1', 'pin-1']);

  // 3. Cold restart hydrates compact snapshot from Storage on frame 0 (live: false) before live network settles.
  await vi.waitFor(() => expect(storage.setItem).toHaveBeenCalled());
  const coldCache = createRemoteProjectCatalogCache();
  const hydrated = await coldCache.hydrateFromStorage(scopeKey, storage);
  expect(hydrated?.lease).toBeNull();
  const coldView = createRemoteProjectCatalog(() => {});
  coldView.bind({
    cacheKey: 'lease-2',
    seed: { snapshot: hydrated!.snapshot, live: false },
    current: () => true,
    readCatalog: () => new Promise(() => {}),
    readPage,
  });
  expect(coldView.entries().map(e => e.project.id)).toEqual(['solo']);
  expect(coldView.layout()?.order).toEqual(['solo', 'local']);
  expect(coldView.projectState(entry!.key).rows.map(r => r.id)).toEqual(['s-1', 'pin-1']);
  expect(coldView.projectState(entry!.key).online).toBe(false);

  // 4. retireAuthorization scrubs both memory and Storage partitions.
  await coldCache.retireAuthorization('hub-conn', 'auth-1', storage);
  expect(coldCache.peek(scopeKey)).toBeUndefined();
  expect(store.size).toBe(0);
});

test('suspends without emitting changes, skips confirmed empty worktrees on non-force refresh, and compacts persisted summaries', async () => {
  let changeCount = 0;
  const catalog = createRemoteProjectCatalog(() => { changeCount++; });
  const readPage = vi.fn(async (_t: unknown, p: string) => {
    if (p.startsWith('/api/git/worktrees')) {
      return [
        { path: '/repo', branch: 'main' },
        { path: '/repo-empty-wt', branch: 'feat/empty' },
      ];
    }
    return page([]);
  });
  const readSummary = vi.fn(async () => ({
    hubId: 'hub-fixture',
    hostId: 'a',
    stale: false,
    revision: 1,
    pinnedSessionIds: [],
    directories: [
      { directory: '/repo', lastSyncedAt: 10, hasMore: false, cursor: null, sessions: [session('s-1', '/repo', 100)] },
      { directory: '/unrelated/other', lastSyncedAt: 10, hasMore: false, cursor: null, sessions: [session('other-1', '/unrelated/other', 90)] },
    ],
    unread: {
      revision: 2,
      sessions: {
        's-1': { directory: '/repo', unreadCount: 2, hasError: false, manual: false, revision: 2 },
        'zero-1': { directory: '/repo', unreadCount: 0, hasError: false, manual: false, revision: 1 },
      },
    },
  }));

  catalog.bind({
    cacheKey: 'stable-lease',
    current: () => true,
    readCatalog: async () => payload([host('a')], [project('a', 'solo', '/repo')]),
    readSummary,
    readPage,
  });
  await vi.waitFor(() => expect(catalog.entries()).toHaveLength(1));
  await catalog.refresh(false);
  const emptyDirCallsAfterFirst = readPage.mock.calls.filter(([, p]) => String(p).includes('repo-empty-wt')).length;
  expect(emptyDirCallsAfterFirst).toBe(1);

  // Non-force refresh skips the already-confirmed empty worktree directory.
  catalog.invalidate();
  await catalog.refresh(false);
  expect(readPage.mock.calls.filter(([, p]) => String(p).includes('repo-empty-wt')).length).toBe(1);

  // Explicit force refresh re-probes empty worktrees.
  await catalog.refresh(true);
  expect(readPage.mock.calls.filter(([, p]) => String(p).includes('repo-empty-wt')).length).toBe(2);

  // suspend() keeps in-memory entries warm without emitting a catalog change notification.
  const beforeSuspendChanges = changeCount;
  catalog.suspend();
  expect(changeCount).toBe(beforeSuspendChanges);
  expect(catalog.entries()).toHaveLength(1);

  // Persisted storage compacts away unrelated directories and zero-unread entries.
  const store = new Map<string, string>();
  const storage = {
    getItem: vi.fn(async (k: string) => store.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
    removeItem: vi.fn(async (k: string) => { store.delete(k); }),
  };
  const cache = createRemoteProjectCatalogCache();
  cache.write('scope-compact', catalog.exportSnapshot()!, { lease: 'lease-1', storage });
  await vi.waitFor(() => expect(storage.setItem).toHaveBeenCalled());
  const savedRaw = [...store.values()][0]!;
  const saved = JSON.parse(savedRaw);
  const savedSummary = saved.summaries[0][1];
  expect(savedSummary.directories.map((d: { directory: string }) => d.directory)).toEqual(['/repo']);
  expect(Object.keys(savedSummary.unread.sessions)).toEqual(['s-1']);
});

test('tracks projectOrderActivity.serverManaged across live reads, snapshot export, and cold storage hydration', async () => {
  const catalog = createRemoteProjectCatalog(() => {});
  catalog.bind({
    cacheKey: 'server-managed-scope',
    current: () => true,
    readCatalog: async () => payload([host('a')], [project('a', 'solo')]),
    readLayout: async () => ({
      hubProjectLayout: { hubId: 'hub-fixture', order: ['solo', 'local'], collapsed: {} },
      projectOrderActivity: { since: 100, byId: { solo: 200 }, serverManaged: true },
    }),
    readPage: async () => page([]),
  });
  await vi.waitFor(() => expect(catalog.ready()).toBe(true));
  expect(catalog.serverManagedOrder()).toBe(true);

  const store = new Map<string, string>();
  const storage = {
    getItem: vi.fn(async (k: string) => store.get(k) ?? null),
    setItem: vi.fn(async (k: string, v: string) => { store.set(k, v); }),
    removeItem: vi.fn(async (k: string) => { store.delete(k); }),
  };
  const cache = createRemoteProjectCatalogCache();
  cache.write('scope-managed', catalog.exportSnapshot()!, { lease: 'lease-1', storage });
  await vi.waitFor(() => expect(storage.setItem).toHaveBeenCalled());
  const coldCache = createRemoteProjectCatalogCache();
  const hydrated = await coldCache.hydrateFromStorage('scope-managed', storage);
  expect(hydrated?.snapshot.serverManaged).toBe(true);

  const coldView = createRemoteProjectCatalog(() => {});
  coldView.bind({
    cacheKey: 'server-managed-cold',
    seed: { snapshot: hydrated!.snapshot, live: false },
    current: () => true,
    readCatalog: () => new Promise(() => {}),
    readPage: async () => page([]),
  });
  expect(coldView.serverManagedOrder()).toBe(true);
});
