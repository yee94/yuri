import { createSettingsFixtureScope } from './settings-raw-fixture-scope.mjs';

export function createHost() {
  const authority = createSettingsFixtureScope('synthetic-git-identity');
  const make = (id, name) => ({
    id, name, userName: name, userEmail: `${id}@example.invalid`, authType: 'ssh', color: 'keyword',
    icon: 'branch', host: null, sshKey: null, signCommits: false, signingKey: null,
  });
  const rows = [make('one', 'First profile'), make('two', 'Second profile')];
  const writes = [];
  let audit = 0;
  const reply = body => ({ status: 200, body });
  return { call(name, input) {
    if (name === 'connection.list') return authority.snapshot(input);
    if (name === 'git.identity.fixture.audit') return { audit: ++audit, writes, rows };
    if (name !== 'runtime.request') throw new Error('Unexpected Git identity fixture capability');
    authority.admit(input);
    const { path, method, body } = input;
    if (method === 'GET') {
      if (path === '/api/git/identities') return reply(rows);
      if (path === '/api/git/global-identity') return reply(make('global', 'System profile'));
      if (path === '/api/config/settings') return reply({ defaultGitIdentityId: 'two' });
      if (path === '/api/github/auth/status') return reply({ connected: false, accounts: [] });
      if (path === '/api/git/discover-credentials') return reply([]);
    }
    if (method === 'POST' && path === '/api/git/identities' && /^profile-/.test(body?.id) && !rows.some(row => row.id === body.id)) {
      writes.push({ method, id: body.id });
      rows.push(body);
      return reply(body);
    }
    if (method === 'PUT' && path === '/api/git/identities/one' && body?.id === 'one') {
      writes.push({ method, id: body.id });
      rows[0] = body;
      return { status: 503, body: { error: 'Synthetic lost identity acknowledgement' } };
    }
    throw new Error(`Unexpected Git identity fixture request: ${method} ${path}`);
  } };
}
