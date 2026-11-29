import { projectsFixtureAuthority } from './projects-fixture-authority.js';

/** Projects-only native engine fixture; never loaded by the production app. */
export function createHost(player) {
  const authority = projectsFixtureAuthority('fixture');
  let directoryReads = 0;
  let failedArchivePage = false;
  let restoreWrites = 0, restoreReads = 0, archiveHeadReads = 0;
  let settleWrites = 0, unsettleWrites = 0, settledTask = false, failSettleRead = false;
  let remoteCatalogReads = 0, iconReads = 0;
  return { call(name, input) {
    if (name === 'connection.list' && input && Object.keys(input).length === 0) return authority.snapshot();
    if (name === 'resources.read') {
      authority.accept(input);
      if (input.source?.kind !== 'projectIcon' || input.source.projectID !== 'p' || !input.requestId) throw new Error('Invalid project icon request');
      iconReads++;
      if (input.source.updatedAt === 12) return 'https://example.invalid/image.png';
      if (input.source.updatedAt === 11) return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPZkAAAAASUVORK5CYII=';
      if (input.source.updatedAt !== 10) throw new Error('Unexpected project icon version');
      return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCI+PHJlY3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0Ii8+PC9zdmc+';
    }
    if (name === 'resources.cancel') return true;
    if (name !== 'runtime.request') throw new Error('Unexpected native call');
    authority.accept(input);
    const path = input.path;
    if (path === '/api/yuri/sessions/archived-head/archive' && input.method === 'PUT') {
      if (input.body?.archivedAt !== 0 || input.body?.directory !== '/repo') throw new Error('Invalid archive restore request');
      restoreWrites++;
      return { status: 200, body: {} };
    }
    if (path === '/api/yuri/session-index/session/fixture_extra_1/settle') {
      if (input.method === 'POST') {
        if (++settleWrites === 1) return { status: 500, body: { error: 'fixture settle rollback' } };
        settledTask = true;
        failSettleRead = true;
        return { status: 204, body: null };
      }
      if (input.method === 'DELETE') {
        unsettleWrites++;
        settledTask = false;
        return { status: 204, body: null };
      }
    }
    if ((input.method || 'GET') !== 'GET' || input.body !== undefined) throw new Error('Unexpected Projects home fixture write');
    const session = { id: 'projects_session', title: 'Native projects conversation', location: { directory: '/repo' }, time: { updated: Date.now() } };
    const sessions = [session, ...Array.from({ length: 4 }, (_, index) => ({ ...session, id: `fixture_extra_${index}`, title: `Extra fixture row ${index}`, time: { updated: 4 - index } }))];
    const linkedDirectory = '/linked/first';
    const linked = { ...session, id: 'linked-session', title: 'Linked session', location: { directory: linkedDirectory }, time: { updated: 1 },
      metadata: { yuri: { worktree: { projectId: 'p', projectDirectory: '/repo', worktreeRoot: linkedDirectory, path: linkedDirectory, branch: 'native-first-branch', name: 'first' } } } };
    let body;
    if (path === '/fixture/projects-read-count') body = `directory reads:${directoryReads}`;
    else if (path === '/fixture/project-icon-reads') body = `icon reads:${iconReads}`;
    else if (path === '/api/hosts') {
      remoteCatalogReads++;
      if (remoteCatalogReads === 2) return { status: 503, body: { error: 'private_fixture_error' } };
      if (remoteCatalogReads === 3) return { status: 401, body: { error: 'private_fixture_error' } };
      if (remoteCatalogReads === 5) return { status: 404, body: {} };
      const replacement = remoteCatalogReads === 4;
      body = {
        supported: true, hubId: replacement ? 'other-hub' : 'fixture-hub',
        hosts: [
          { id: 'a', name: 'Machine A', source: 'ssh', state: 'connected', instanceId: 'instance-a' },
          { id: 'b', name: 'Machine B', source: 'ssh', state: 'offline', available: false, instanceId: 'instance-b' },
        ],
        projects: [
          { id: 'a/repo', hostId: 'a', instanceId: 'instance-a', remoteProjectId: 'same', path: '/same/repo', paths: ['/same/repo', '/another/dir'],
            label: replacement ? 'Unexpected Hub project' : 'Remote workspace', remoteState: 'ok', ignored: 'private_fixture_marker' },
          { id: 'b/repo', hostId: 'b', instanceId: 'instance-b', remoteProjectId: 'same', path: '/same/repo', label: 'Offline workspace', remoteState: 'host-unavailable' },
        ],
      };
    }
    else if (path === '/fixture/projects-restore-audit') body = `Restore PUT ${restoreWrites}, verify GET ${restoreReads}, archive head GET ${archiveHeadReads}`;
    else if (path === '/fixture/projects-settle-audit') body = `Settle POST ${settleWrites}, unsettle DELETE ${unsettleWrites}, archive PUT ${restoreWrites}`;
    else if (path === '/fixture/projects-task-complete') {
      player.hostEvent('runtime.event', { key: 'global', expectedHost: input.expectedHost, data: JSON.stringify({ type: 'session.execution.succeeded', data: { sessionID: 'projects_session' } }) });
      body = true;
    }
    else if (path === '/api/debug/location') body = [{ directory: '/repo' }];
    else if (path === '/api/form?location%5Bdirectory%5D=%2Frepo' || path === '/api/permission/request?location%5Bdirectory%5D=%2Frepo') body = { data: [] };
    else if (path === '/api/yuri/session-index') {
      if (failSettleRead) { failSettleRead = false; return { status: 503, body: { error: 'fixture settle read-back failure' } }; }
      body = { available: true, supportsTaskSettle: true, pinnedSessionIds: [], directories: [{ directory: '/repo',
        sessions: sessions.map(row => row.id === 'fixture_extra_3' || (row.id === 'fixture_extra_1' && settledTask)
           ? { ...row, time: { ...row.time, settled: 200 } } : row), hasMore: false },
         { directory: linkedDirectory, sessions: [linked], hasMore: true }] };
    }
    else if (path === '/api/session-folders/order') body = { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} };
    else if (path.startsWith('/api/yuri/message-queue/worktrees/order')) body = { projectDirectory: '/repo', revision: 2, orderedPaths: ['/repo/second', '/repo/first'] };
    else if (path === '/api/session/active') body = { data: { projects_session: { type: 'running' } } };
    else if (path.startsWith('/api/git/check?')) body = { isGitRepository: true };
    else if (path === '/api/git/status?directory=%2Frepo&mode=light') body = { current: 'main' };
    else if (path.startsWith('/api/git/worktrees')) body = [{ path: '/repo', branch: 'main', name: 'repo' }, { path: '/repo/first', branch: 'native-first-branch', name: 'first' }, { path: '/repo/second', branch: 'native-second-branch', name: 'second' }];
    else if (path === '/api/session?limit=30&archived=true') {
      archiveHeadReads++;
      body = { data: restoreWrites ? [] : [{ ...session, id: 'archived-head', title: 'Archived head', time: { archived: 300 } }], cursor: { next: 'archive/+next' } };
    }
    else if (path === '/api/session/archived-head?directory=%2Frepo') {
      if (++restoreReads === 1) return { status: 503, body: { error: 'fixture read-back unavailable' } };
      body = { data: { ...session, id: 'archived-head' } };
    }
    else if (path === '/api/session?limit=30&archived=true&cursor=archive%2F%2Bnext') {
      if (!failedArchivePage) { failedArchivePage = true; return { status: 503, body: { error: 'fixture archive page unavailable' } }; }
      body = { data: [{ ...session, id: 'archived-tail', title: 'Archived tail', location: { directory: '/repo/first' }, time: { archived: 100 } }], cursor: { next: null } };
    }
    else if (path === '/api/session?parentID=null&limit=30&order=desc&search=restore%20fixture') {
      body = { data: [{ ...session, id: 'archive-search', title: 'Restore fixture search result' }], cursor: { next: null } };
    }
    else if (path.startsWith('/api/session?')) {
      directoryReads++;
      const directory = decodeURIComponent(path.match(/[?&]directory=([^&]*)/)?.[1] || '%2Frepo');
      body = { data: sessions.map((row, index) => ({ ...row, id: `tree_${directoryReads}_${index}`, location: { directory }, time: { updated: 0 } })), cursor: { next: directoryReads === 1 ? 'opaque-next' : null } };
    }
    else throw new Error('Unexpected projects request: ' + path);
    return { status: 200, body };
  } };
}
