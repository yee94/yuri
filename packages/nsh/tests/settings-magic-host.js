import { settingsEngineFixtureScope } from './settings-engine-fixture-scope.js';
import { fixtureRequest } from './new-session-request.js';

export function createHost() {
  const scope = settingsEngineFixtureScope('fixture-magic');
  const base = '/api/magic-prompts';
  const visible = 'git.commit.generate.visible', instructions = 'git.commit.generate.instructions';
  let overrides = { [visible]: 'Saved visible prompt', [instructions]: 'Saved instructions' };
  const writes = [];
  let reads = 0;
  return { call(name, input) {
    if (name === 'connection.list') return scope.connection(input);
    if (name !== 'runtime.request') throw new Error('Unexpected Magic Prompts fixture call');
    scope.admit(input);
    const route = fixtureRequest(input);
    if (route.path === '/fixture/magic-prompts/audit') {
      route.expect('GET');
      return { status: 200, body: { reads, writes } };
    }
    const result = () => ({ status: 200, body: { version: 1, overrides: { ...overrides } } });
    if (route.path === base && route.method === 'GET') {
      route.expect('GET');
      if (++reads === 1) return { status: 503, body: { message: 'fixture_magic_offline' } };
      return result();
    }
    if (route.path === base && route.method === 'DELETE') {
      route.expect('DELETE');
      writes.push(['DELETE', route.path]);
      overrides = {};
      return result();
    }
    const id = route.path.slice(base.length + 1);
    if (route.path === `${base}/${id}` && [visible, instructions].includes(id)) {
      if (route.method === 'DELETE') {
        route.expect('DELETE');
        writes.push(['DELETE', route.path]);
        delete overrides[id];
        return result();
      }
      route.expect('PUT');
      if (Object.keys(input.body ?? {}).join(',') !== 'text') throw new Error('Expected one prompt body');
      writes.push(['PUT', route.path, input.body.text]);
      if (writes.length === 1) return { status: 409, body: { message: 'fixture_magic_conflict' } };
      overrides[id] = input.body.text;
      return result();
    }
    throw new Error('Unexpected Magic Prompts fixture request');
  } };
}
