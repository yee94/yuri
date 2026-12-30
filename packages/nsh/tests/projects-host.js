import { projectsFixtureAuthority } from './projects-fixture-authority.js';

/** Projects-only native engine fixture; never loaded by the production app. */
export function createHost(player) {
  const authority = projectsFixtureAuthority('fixture');
  const executionStartedAt = Date.now() - 440_000;
  let directoryReads = 0;
  let failedArchivePage = false;
  let restoreWrites = 0, restoreReads = 0, archiveHeadReads = 0;
  let settleWrites = 0, unsettleWrites = 0, settledTask = false, failSettleRead = false;
  let iconReads = 0;
  let pinnedSessionIds = [];
  let archivedAt = 0;
  let returnRefresh, releaseReturnRefresh;
  let unindexedTasksStarted = false;
  let taskCompleted = false;
  let extendedTasks = false;
  let releaseActiveRefresh, activeRefresh;
  let resumeFixture = false;
  let sessionOrder = { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} };
  return { call(name, input) {
    if (name === 'connection.list' && input && Object.keys(input).length === 0) return authority.snapshot();
    if (name === 'runtime.stream' || name === 'runtime.stop') { authority.accept(input); return true; }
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
    const archiveFixture = { id: 'fixture_extra_1', title: 'Extra fixture row 1', location: { directory: '/repo' }, time: { updated: 3, archived: archivedAt } };
    if (path === '/api/yuri/sessions/fixture_extra_1/archive' && input.method === 'PUT') {
      if (input.body?.directory !== '/repo' || !Number.isFinite(input.body?.archivedAt)) throw new Error('Invalid session archive request');
      archivedAt = input.body.archivedAt;
      return { status: 200, body: { session: { ...archiveFixture, time: { ...archiveFixture.time, archived: archivedAt } } } };
    }
    if (path === '/api/yuri/session-unread') return { status: 404, body: {} };
    if (path === '/api/yuri/sessions/archived-head/archive' && input.method === 'PUT') {
      if (input.body?.archivedAt !== 0 || input.body?.directory !== '/repo') throw new Error('Invalid archive restore request');
      restoreWrites++;
      return { status: 200, body: {} };
    }
    if (path === '/api/yuri/session-index/session/projects_session/pin') {
      if (input.method === 'POST') pinnedSessionIds = ['projects_session'];
      else if (input.method === 'DELETE') pinnedSessionIds = [];
      else throw new Error('Unexpected pin method');
      return { status: 204, body: null };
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
    if (path === '/api/session-folders/order' && input.method === 'POST') {
      if (!input.body?.scopeKey || !Array.isArray(input.body?.order)) throw new Error('Invalid session order write');
      sessionOrder = {
        revision: sessionOrder.revision + 1,
        sessionOrderByScope: { ...sessionOrder.sessionOrderByScope, [input.body.scopeKey]: input.body.order },
        sessionOrderActivityByScope: { ...sessionOrder.sessionOrderActivityByScope, [input.body.scopeKey]: input.body.activity ?? {} },
      };
      return { status: 200, body: sessionOrder };
    }
    if (path === '/api/config/settings' && input.method === 'PUT' && input.body?.promoteProjects) {
      return { status: 200, body: { ok: true } };
    }
    if ((input.method || 'GET') !== 'GET' || input.body !== undefined) throw new Error('Unexpected Projects home fixture write');
    const session = { id: 'projects_session', title: 'Native projects conversation', location: { directory: '/repo' }, time: { updated: Date.now() } };
    const sessions = [{ ...session, metadata: { yuri: { sessionStatus: { type: 'busy', changedAt: executionStartedAt } } } }, ...Array.from({ length: 4 }, (_, index) => ({ ...session, id: `fixture_extra_${index}`, title: `Extra fixture row ${index}`, time: { updated: 4 - index } }))];
    const linkedDirectory = '/linked/first';
    const linked = { ...session, id: 'linked-session', title: 'Linked session', location: { directory: linkedDirectory }, time: { updated: 1 },
      metadata: { yuri: { worktree: { projectId: 'p', projectDirectory: '/repo', worktreeRoot: linkedDirectory, path: linkedDirectory, branch: 'native-first-branch', name: 'first' } } } };
    let body;
    if (path === '/fixture/projects-read-count') body = `directory reads:${directoryReads}`;
    else if (path === '/fixture/projects-enable-paging') {
      extendedTasks = true;
      player.hostEvent('runtime.event', { key: 'global', expectedHost: input.expectedHost, data: JSON.stringify({ type: 'yuri:session-index-changed' }) });
      body = true;
    }
    else if (path === '/fixture/project-icon-reads') body = `icon reads:${iconReads}`;
    else if (path === '/fixture/projects-hold-active-refresh') {
      resumeFixture = true;
      activeRefresh = new Promise(resolve => { releaseActiveRefresh = resolve; });
      body = true;
    }
    else if (path === '/fixture/projects-finish-while-suspended') {
      taskCompleted = true;
      unindexedTasksStarted = false;
      activeRefresh = undefined;
      releaseActiveRefresh?.();
      body = true;
    }
    else if (path === '/fixture/projects-refresh-on-return') {
      returnRefresh = new Promise(resolve => { releaseReturnRefresh = resolve; });
      player.hostEvent('runtime.event', { key: 'global', expectedHost: input.expectedHost, data: JSON.stringify({ type: 'yuri:session-index-changed' }) });
      body = true;
    }
    else if (path === '/fixture/projects-release-return-refresh') { releaseReturnRefresh?.(); body = true; }
    else if (path === '/fixture/projects-restore-audit') body = `Restore PUT ${restoreWrites}, verify GET ${restoreReads}, archive head GET ${archiveHeadReads}`;
    else if (path === '/fixture/projects-settle-audit') body = `Settle POST ${settleWrites}, unsettle DELETE ${unsettleWrites}, archive PUT ${restoreWrites}`;
    else if (path === '/fixture/projects-task-complete') {
      player.hostEvent('runtime.event', { key: 'global', expectedHost: input.expectedHost, data: JSON.stringify({ type: 'session.execution.succeeded', data: { sessionID: 'projects_session' } }) });
      body = true;
    }
    else if (path === '/fixture/projects-task-complete-product') {
      taskCompleted = true;
      for (const [type, sequence] of [['session.execution.succeeded', 2], ['session.execution.started', 1]]) {
        const properties = { type, sequence, directory: '/repo', properties: { sessionID: 'projects_session' } };
        player.hostEvent('runtime.event', { key: 'global', expectedHost: input.expectedHost, data: JSON.stringify({ type: 'yuri:session-work', properties }) });
      }
      body = true;
    }
    else if (path === '/fixture/projects-task-start-without-index') {
      unindexedTasksStarted = true;
      for (const [sessionID, created] of [['fixture_extra_0', Date.now() - 320_000], ['fixture_extra_1', undefined]]) {
        player.hostEvent('runtime.event', { key: 'global', expectedHost: input.expectedHost, data: JSON.stringify({
          type: 'yuri:session-work', properties: { type: 'session.execution.started', directory: '/repo', created, properties: { sessionID } },
        }) });
      }
      body = true;
    }
    else if (path === '/api/debug/location') body = [{ directory: '/repo' }];
    else if (path === '/api/config/settings') body = { projects: [{ id: 'p', label: 'Native projects fixture', path: '/repo', ...(resumeFixture ? { iconImage: { updatedAt: 10, source: 'custom', mime: 'image/svg+xml' } } : {}) }] };
    else if (path === '/api/yuri/assistants/snapshot') body = { assistants: [] };
    else if (path === '/api/yuri/scheduled-tasks') body = { tasks: [] };
    else if (path.startsWith('/api/shell?')) body = { data: [] };
    else if (path === '/api/session/projects_session' || path.startsWith('/api/session/fixture_extra_')) body = { ...session, id: path.split('/').at(-1) };
    else if (path === '/api/form?location%5Bdirectory%5D=%2Frepo' || path === '/api/permission/request?location%5Bdirectory%5D=%2Frepo') body = { data: [] };
    else if (path === '/api/yuri/session-index') {
      if (failSettleRead) { failSettleRead = false; return { status: 503, body: { error: 'fixture settle read-back failure' } }; }
      if (extendedTasks) sessions.push(...Array.from({ length: 35 }, (_, index) => ({ ...session, id: `page_extra_${index}`, title: `Paged task ${index}`, time: { updated: 0 } })));
      body = { available: true, pinnedSessionIds, directories: [{ directory: '/repo',
        sessions: sessions.filter(row => row.id !== archiveFixture.id || !archivedAt).map(row => row.id === 'fixture_extra_3' || (row.id === 'fixture_extra_1' && settledTask)
           ? { ...row, time: { ...row.time, settled: 200 } } : row), hasMore: false },
         { directory: linkedDirectory, sessions: [linked], hasMore: true }] };
      if (returnRefresh) {
        const ready = returnRefresh;
        returnRefresh = undefined;
        body.directories[0].sessions[0].title = 'Conversation refreshed in background';
        return ready.then(() => ({ status: 200, body }));
      }
    }
    else if (path === '/api/session-folders/order') body = sessionOrder;
    else if (path.startsWith('/api/yuri/message-queue/worktrees/order')) body = { projectDirectory: '/repo', revision: 2, orderedPaths: ['/repo/second', '/repo/first'] };
    else if (path === '/api/session/active') {
      if (activeRefresh) return activeRefresh.then(() => ({ status: 200, body: { data: {} } }));
      body = { data: { ...(!taskCompleted ? { projects_session: { type: 'running' } } : {}),
        ...(unindexedTasksStarted ? { fixture_extra_0: { type: 'running' }, fixture_extra_1: { type: 'running' } } : {}),
      } };
    }
    else if (path.startsWith('/api/git/check?')) body = { isGitRepository: true };
    else if (path === '/api/git/status?directory=%2Frepo&mode=light') body = { current: 'main' };
    else if (path.startsWith('/api/git/worktrees')) body = [{ path: '/repo', branch: 'main', name: 'repo' }, { path: '/repo/first', branch: 'native-first-branch', name: 'first' }, { path: '/repo/second', branch: 'native-second-branch', name: 'second' }];
    else if (path === '/api/yuri/session-index/archives?tasks=true') {
      archiveHeadReads++;
      body = { data: restoreWrites ? [] : [{ ...session, id: 'archived-head', title: 'Archived head', time: { archived: 300 } }], cursor: { next: 'archive/+next' } };
    }
    else if (path === '/api/session/archived-head?directory=%2Frepo') {
      if (++restoreReads === 1) return { status: 503, body: { error: 'fixture read-back unavailable' } };
      body = { data: { ...session, id: 'archived-head' } };
    }
    else if (path === '/api/yuri/session-index/archives?tasks=true&cursor=archive%2F%2Bnext') {
      if (!failedArchivePage) { failedArchivePage = true; return { status: 503, body: { error: 'fixture archive page unavailable' } }; }
      body = { data: [{ ...session, id: 'archived-tail', title: 'Archived tail', location: { directory: '/repo/first' }, time: { archived: 100 } }], cursor: { next: null } };
    }
    else if (path === '/api/session?parentID=null&limit=30&order=desc&search=restore%20fixture') {
      body = { data: [{ ...session, id: 'archive-search', title: 'Restore fixture search result' }], cursor: { next: null } };
    }
    else if (path === '/api/session?parentID=fixture_extra_1&limit=50&order=desc') body = { data: [], cursor: { next: null } };
    else if (path.startsWith('/api/session?')) {
      directoryReads++;
      const directory = decodeURIComponent(path.match(/[?&]directory=([^&]*)/)?.[1] || '%2Frepo');
      body = { data: sessions.map((row, index) => ({ ...row, id: `tree_${directoryReads}_${index}`, location: { directory }, time: { updated: 0 } })), cursor: { next: directoryReads === 1 ? 'opaque-next' : null } };
    }
    else throw new Error('Unexpected projects request: ' + path);
    return { status: 200, body };
  } };
}
