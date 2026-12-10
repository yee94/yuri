/** Mutable in-memory fake only: no filesystem or Git implementation. */
import { changesFixtureConnection, verifyChangesFixtureScope } from '../chat-changes-fixture-scope.js';

export function createHost() {
  const saved = changesFixtureConnection('desktop-composer-status-fixture', 'synthetic-composer-status-lease');
  let added = 0;
  let committedExternal = false;
  return { call(name, input) {
    if (name === 'connection.list') return saved;
    if (name !== 'runtime.request') return null;
    verifyChangesFixtureScope(input, saved.runtimeScope);
    const route = input.path.split('?')[0];
    if (route === '/api/fixture/add-file') { added++; return { status: 200, body: {} }; }
    if (route === '/api/fixture/commit-external') { committedExternal = true; return { status: 200, body: {} }; }
    if (route === '/api/git/stage') { added++; return { status: 200, body: { success: true } }; }
    if (route === '/api/git/status') {
      if (input.path.includes('directory=%2Fclean') || committedExternal) {
        const rev = 'full:clean';
        if (input.path.includes(`since=${encodeURIComponent(rev)}`)) return { status: 200, body: { unchanged: true, revision: rev } };
        return { status: 200, body: { isClean: true, files: [], revision: rev } };
      }
      const files = [{ path: 'same.ts', index: ' ', working_dir: 'M' }];
      if (input.path.includes('directory=%2Froot%2Fone')) for (let index = 0; index < added; index++) files.push({ path: `added-${index}.ts`, index: '?', working_dir: '?' });
      const rev = `full:dirty-${added}`;
      if (input.path.includes(`since=${encodeURIComponent(rev)}`)) return { status: 200, body: { unchanged: true, revision: rev } };
      return { status: 200, body: { isClean: false, files, revision: rev, diffStats: { 'same.ts': { insertions: 3, deletions: 1 } } } };
    }
    return { status: 200, body: [] };
  } };
}
