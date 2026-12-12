import { settingsEngineFixtureScope } from './settings-engine-fixture-scope.js';

export function createHost() {
  const scope = settingsEngineFixtureScope('provider-tour');
  let first = true;
  let catalogFailed = false;
  return { call(name, input) {
    if (name === 'desktop.localServer.checkOpenCode') return { isOpenCodeReady: true };
    if (name === 'connection.list') return scope.connection(input);
    if (name !== 'runtime.request') throw new Error('Unexpected call');
    scope.admit(input);
    const { path, method } = input;
    if (method === 'GET' && path === '/api/integration') {
      if (!catalogFailed) {
        catalogFailed = true;
        return { status: 502, body: { code: 'SHARED_SERVICE_BINARY_NOT_FOUND', error: 'OpenCode executable not found' } };
      }
      return { status: 200, body: { data: [{ id: 'example', name: 'Example', methods: [{ type: 'key' }, { type: 'env' }], connections: [] }] } };
    }
    if (path === '/api/integration/deepseek' && first) {
      first = false;
      return { status: 502, body: { message: 'Failed to start server' } };
    }
    if (method === 'GET' && path.startsWith('/api/integration/')) {
      const id = path.slice('/api/integration/'.length);
      const methods = [{ type: 'env', names: ['FIXTURE_KEY'] }];
      if (id !== 'github-copilot') methods.push({ type: 'key' });
      if (id === 'openai' || id === 'github-copilot') methods.push({ type: 'oauth', id, label: 'Sign in' });
      return { status: 200, body: { data: { id, methods } } };
    }
    if (method === 'POST' && path === '/api/integration/anthropic/connect/key' && input.body.key === 'fixture') return { status: 200, body: {} };
    throw new Error('Unexpected provider request');
  } };
}
