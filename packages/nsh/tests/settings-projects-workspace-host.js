import { settingsEngineFixtureScope } from './settings-engine-fixture-scope.js';

export function createHost() {
  const scope = settingsEngineFixtureScope('workspace-settings-fixture');
  let project = { id: 'fixture', path: '/repo', label: 'Fixture project', paths: ['/repo', '/notes'] };
  let patchCount = 0, hideNextRead = false;
  const settings = () => ({ projects: [project, { id: 'other', path: '/unrelated' }], patchCount });
  return { call(name, input) {
    if (name === 'connection.list') return scope.connection(input);
    if (name !== 'runtime.request') throw new Error('Unexpected project fixture call');
    scope.admit(input);
    const { path, method, body } = input;
    const ok = body => ({ status: 200, body });
    if (method === 'PATCH' && path === '/api/yuri/workspaces/fixture') {
      patchCount++;
      if (JSON.stringify(body) !== JSON.stringify({ paths: ['/docs', '/repo'] })) throw new Error('Unexpected workspace write');
      if (patchCount === 1) return { status: 404, body: {} };
      if (patchCount !== 2) throw new Error('Workspace PATCH replayed');
      project = { ...project, path: '/docs', paths: body.paths };
      hideNextRead = true;
      return ok({});
    }
    if (method !== 'GET') throw new Error('Unexpected project fixture method');
    if (path === '/api/config/settings') {
      if (hideNextRead) { hideNextRead = false; return { status: 503, body: {} }; }
      return ok(settings());
    }
    if (path === '/api/fs/list') return ok({ path: '/', entries: [{ name: 'docs', path: '/docs', isDirectory: true }] });
    if (path === '/api/fs/list?path=%2Fdocs') return ok({ path: '/docs', entries: [] });
    if (path === '/api/fs/home') return ok({ home: '/home/fixture' });
    if (path.startsWith('/api/fs/read?')) return { status: 404, body: {} };
    if (path.startsWith('/api/git/check?')) return ok({ isGitRepository: false });
    if (path.startsWith('/api/config/catalog/providers?')) return ok({ schemaVersion: 1, providers: [] });
    return ok({});
  } };
}
