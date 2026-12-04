/** Mutable in-memory fake only: no filesystem or Git implementation. */
import { changesFixtureConnection, verifyChangesFixtureScope } from './chat-changes-fixture-scope.js';
export function createHost() {
  const saved = changesFixtureConnection('changes-write-fixture', 'synthetic-changes-write-lease');
  let staged = false, committed = false, removed = false, stages = 0, commits = 0;
  let secondRepoStaged = false;
  return { call(name, input) {
    if (name === 'connection.list') return saved;
    if (name !== 'runtime.request') throw new Error('Unexpected fixture native call: ' + name);
    verifyChangesFixtureScope(input, saved.runtimeScope);
    const route = input.path.split('?')[0];
    const firstRepo = input.path.includes('directory=%2Froot%2Fone');
    const secondRepo = input.path.includes('directory=%2Froot%2Ftwo');
    if (firstRepo || secondRepo) {
      const isStaged = secondRepo && secondRepoStaged;
      if (route === '/api/git/status') return { status: 200, body: { isClean: false, current: firstRepo ? 'branch-one' : 'branch-two', files: [{ path: 'same.ts', index: isStaged ? 'M' : ' ', working_dir: isStaged ? ' ' : 'M' }] } };
      if (route === '/api/git/file-diff' && input.path.includes('path=same.ts')) return { status: 200, body: { original: 'before', modified: firstRepo ? 'FIRST_REPO' : isStaged ? 'SECOND_REPO_STAGED' : 'SECOND_REPO_WORKING' } };
      if (route === '/api/git/remotes') return { status: 200, body: [] };
      if (route === '/api/git/stage' && secondRepo && input.method === 'POST' && input.body.paths.join(',') === 'same.ts') {
        secondRepoStaged = true;
        return { status: 200, body: { success: true } };
      }
      throw new Error('Unexpected multi-directory fixture route: ' + input.path);
    }
    if (route === '/api/git/status' && input.method === 'GET') {
      const files = [
        ...(!committed ? [{ path: 'folder/a.ts', index: staged ? 'M' : ' ', working_dir: staged ? ' ' : 'M' }] : []),
        ...(!removed ? [{ path: 'folder/b.ts', index: '?', working_dir: '?' }] : []),
      ];
      return { status: 200, body: { isClean: !files.length, current: 'fixture-branch', files, diffStats: { 'folder/a.ts': { insertions: 3, deletions: 2 } } } };
    }
    if (route === '/api/git/file-diff' && input.method === 'GET') {
      const stagedScope = input.path.endsWith('staged=true');
      if (input.path.includes('path=folder%2Fa.ts')) return { status: 200, body: { original: committed || !stagedScope && staged ? 'AFTER' : 'BEFORE', modified: !stagedScope || staged || committed ? 'AFTER' : 'BEFORE', isBinary: false } };
      if (input.path.includes('path=folder%2Fb.ts')) return { status: 200, body: { original: '', modified: stagedScope || removed ? '' : 'UNTRACKED', isBinary: false } };
      throw new Error('Unexpected fixture diff path');
    }
    if (route === '/api/git/stage' && input.method === 'POST') {
      if (input.body.paths.join(',') !== 'folder/a.ts') throw new Error('Unexpected staging selection');
      if (++stages === 1) return { status: 400, body: { message: 'Fake stage failure' } };
      staged = true; return { status: 200, body: { success: true } };
    }
    if (route === '/api/git/commit' && input.method === 'POST') {
      if (!staged || input.body.message !== 'Exact fixture commit' || input.body.files.join(',') !== 'folder/a.ts' || input.body.stageFiles.length !== 0) throw new Error('Unsafe fixture commit payload');
      if (++commits === 1) return { status: 400, body: { message: 'Fake commit failure' } };
      committed = true; return { status: 200, body: { success: true, commit: 'fixture-commit' } };
    }
    if (route === '/api/git/revert' && input.method === 'POST') {
      if (input.body.path !== 'folder/b.ts') throw new Error('Unexpected fixture revert');
      removed = true; return { status: 200, body: { success: true } };
    }
    if (route === '/api/git/remotes' && input.method === 'GET') return { status: 200, body: [] };
    throw new Error('Unexpected mutation fixture route: ' + input.method + ' ' + route);
  } };
}
