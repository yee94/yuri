import { createHost as draftHost } from './new-session-host.js';
import { createHost as chatHost } from './host.js';
import { assertNewSessionFixtureScope, fixtureRequest } from './new-session-request.js';

/** Own production-navigation fixture; all requests stay in this fake bridge. */
export function createHost(options = {}) {
  const startup = chatHost();
  const base = draftHost({ hostID: 'new-session-production', lease: 'new-session-production-lease' });
  const runtimeScope = base.call('connection.list', {}).runtimeScope;
  const remoteHost = draftHost({ hostID: runtimeScope.hostID, lease: runtimeScope.lease });
  let writes = 0;
  let remoteResult = '';
  let addedProject;
  const remoteProject = { id: 'remote-project', hostId: 'remote-host', remoteProjectId: 'remote-original', path: '/fixture/project', remoteState: 'ok', label: 'Remote draft project' };
  return { call(name, input) {
    if (name.startsWith('authorization.cache.')) return startup.call(name, input);
    if (name === 'runtime.remoteRequest') {
      assertNewSessionFixtureScope(input, runtimeScope);
      const target = input.remoteTarget;
      if (target?.hubId !== 'hub-fixture' || target.hostId !== 'remote-host' || target.instanceId !== 'remote-instance' || target.scopeGeneration !== 'remote-scope') throw new Error('Invalid remote fixture target');
      if (options.backgroundWork === true) {
        const ok = data => ({ status: 200, body: { data } });
        const child = { id: 'peer-child', parentID: 'existing-remote', directory: '/fixture/child', title: 'Remote worker' };
        if (input.path === '/api/session/active') return ok({ 'peer-child': { type: 'running' } });
        if (input.path.startsWith('/api/session?') && input.path.includes('parentID=existing-remote')) return ok([child]);
        if (input.path.startsWith('/api/session?') && input.path.includes('parentID=peer-child')) return ok([]);
        if (input.path.startsWith('/api/session/peer-child/message?directory=%2Ffixture%2Fchild')) return ok([{ type: 'assistant', id: 'answer', content: [{ type: 'text', text: 'Remote child reply' }] }]);
        if (input.path.startsWith('/api/session/peer-child')) return ok(child);
        if (input.path.startsWith('/api/session/existing-remote/message?')) return ok([
          { type: 'assistant', id: 'remote-answer', finish: 'stop', content: [{ type: 'text', text: 'Remote parent reply' }] },
          { type: 'user', id: 'remote-question', text: 'Check progress' },
        ]);
        if (input.path === '/api/session/existing-remote') return ok({ id: 'existing-remote', directory: remoteProject.path });
      }
      if (input.path === '/api/fs/home') return { status: 200, body: { home: '/remote-home' } };
      if (input.path === '/api/fs/list?path=%2Fremote-home') return { status: 200, body: { entries: [{ name: 'new-project', path: '/remote-home/new-project', isDirectory: true }] } };
      if (input.path === '/api/fs/list?path=%2Fremote-home%2Fnew-project') return { status: 200, body: { entries: [] } };
      if (input.path === '/projects' && input.method === 'POST' && input.body?.path === '/remote-home/new-project') {
        addedProject = { ...remoteProject, id: 'new-remote-project', remoteProjectId: 'new-original', path: input.body.path, label: 'New remote project' };
        remoteResult = 'registered on remote machine';
        return { status: 200, body: { project: addedProject, created: true } };
      }
      if (input.path.startsWith('/api/git/worktrees?')) return { status: 200, body: [] };
      if (input.path === '/model-favorites' && input.method === 'GET') return { status: 200, body: { favoriteModels: [] } };
      if (input.path.startsWith('/api/session?')) return { status: 200, body: { data: [{ id: 'existing-remote', directory: '/fixture/project', title: 'Existing remote session', time: { updated: 1 } }], cursor: {} } };
      if (input.path === '/api/session/existing-remote?directory=%2Ffixture%2Fproject') return { status: 200, body: { data: { id: 'existing-remote', title: 'Existing remote session' } } };
      if (input.method === 'GET' && /^\/api\/session\/existing-remote\/(message|inbox)\?/.test(input.path)) return { status: 200, body: { data: [] } };
      if (input.path === '/api/session/existing-remote/model?directory=%2Ffixture%2Fproject' && input.method === 'POST') {
        if (input.body?.model?.providerID !== 'remote' || input.body.model.id !== 'remote-model') throw new Error('Wrong model for existing remote session');
        remoteResult = 'existing remote session changed model';
        return { status: 200, body: {} };
      }
      if (/^\/api\/sessions\/[^/]+\/delivery\?/.test(input.path)) return { status: 200, body: { compactionRunning: false, data: [] } };
      if (input.path.startsWith('/api/config/catalog/providers?')) return { status: 200, body: { schemaVersion: 1, providers: [{ id: 'remote', name: 'Remote provider', models: { 'remote-model': { id: 'remote-model', name: 'Remote model only', variants: {} } } }] } };
      if (input.path.includes('/prompt?') && input.method === 'POST') {
        const session = remoteHost.call('runtime.request', { ...input, method: 'GET', path: input.path.replace('/prompt?', '?') }).body.data;
        if (session.model?.providerID !== 'remote' || session.model?.id !== 'remote-model' || session.agent !== 'plan') throw new Error('Remote dispatch lost selection');
        const result = remoteHost.call('runtime.request', input);
        remoteResult = 'remote prompt selected model and agent';
        return result;
      }
      return remoteHost.call('runtime.request', input);
    }
    if (name !== 'runtime.request') return base.call(name, input);
    assertNewSessionFixtureScope(input, runtimeScope);
    const route = fixtureRequest(input), { path: pathname, method, params } = route;
    const ok = body => ({ status: 200, body });
    const remoteMachine = { id: 'remote-host', name: 'Remote fixture machine', source: 'relay', state: 'connected', instanceId: 'remote-instance', scopeGeneration: 'remote-scope' };
    if (pathname === '/api/hosts/remote-host/connect' && method === 'POST') return ok({ host: remoteMachine });
    if (input.method && input.method !== 'GET') writes++;
    if (pathname === '/api/hosts') return ok({ supported: true, hubId: 'hub-fixture', hosts: [remoteMachine], projects: addedProject ? [remoteProject, addedProject] : [remoteProject] });
    if (pathname === '/__fixture/new-session-production/audit') {
      route.expect('GET');
      const stats = base.call('runtime.request', { path: '/__fixture/new-session/stats', method: 'GET' }).body;
      return ok({ writes, creates: stats.creates, prompts: stats.prompts.length, remote: remoteResult });
    }
    if (pathname === '/api/config/settings') {
      route.expect('GET');
      const settings = base.call(name, input).body;
      return ok({ ...settings, projects: [{ id: 'fixture-project', name: 'Native draft project', path: '/fixture/project' }] });
    }
    if (pathname === '/api/config/themes') { route.expect('GET'); return ok({ themes: [] }); }
    if (pathname === '/api/yuri/assistants/snapshot') { route.expect('GET'); return ok({ assistants: [] }); }
    if (pathname === '/api/yuri/scheduled-tasks') { route.expect('GET'); return ok({ tasks: [], failedProjectIds: [] }); }
    if (pathname === '/api/session-folders/order') { route.expect('GET'); return ok({ revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} }); }
    if (pathname === '/api/yuri/message-queue/worktrees/order') { route.expect('GET', ['projectDirectory'], ['projectDirectory']); return ok({ projectDirectory: params.get('projectDirectory'), revision: 0, orderedPaths: [] }); }
    if (pathname === '/api/git/worktrees') { route.expect('GET', ['directory'], ['directory']); return ok([]); }
    if (pathname === '/api/git/check') { route.expect('GET', ['directory'], ['directory']); return ok({ isGitRepository: false }); }
    if (pathname === '/api/session' && method === 'GET') { route.expect('GET', ['directory', 'search', 'limit', 'order', 'archived', 'parentID', 'cursor']); return ok({ data: [], cursor: {} }); }
    return base.call(name, input);
  } };
}
