import { createHost as createNewSessionHost } from './new-session-production-host.js';
import { fixtureRequest } from './new-session-request.js';

const primary = '/fixture/project';
const member = '/fixture/member-directory';
const worktree = '/linked/linked-checkout';
const emptyWorktree = '/linked/empty-checkout';
const session = (id, directory, updated) => ({ id, directory, title: `Flat session ${id}`, time: { updated }, hasChildren: false });

export function createHost() {
  const base = createNewSessionHost();
  return { call(name, input) {
    if (name === 'runtime.request' && input.path === '/api/hosts') {
      const { body } = base.call(name, input);
      return { status: 200, body: { ...body, projects: body.projects.map(project => ({ ...project, paths: [primary, member] })) } };
    }
    if (name === 'runtime.remoteRequest') {
      const { path, params } = fixtureRequest(input);
      const directory = params.get('directory');
      if (path === '/api/git/worktrees') return { status: 200, body: directory === primary ? [
        { path: primary, branch: 'main' }, { path: worktree, branch: 'feature-flat' }, { path: emptyWorktree, branch: 'empty-branch' },
      ] : [] };
      if (path === '/api/session' && directory) {
        const data = directory === primary
          ? [session('primary', primary, 80), session('older', primary, 50)]
          : directory === member ? [session('member', member, 70)]
          : directory === worktree ? [session('linked', worktree, 90), session('linked-older', worktree, 60)] : [];
        return { status: 200, body: { data } };
      }
    }
    return base.call(name, input);
  } };
}
