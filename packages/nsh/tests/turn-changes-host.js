import { assertFixtureRequestScope, createHost as baseHost } from './host.js';

export function createHost({ failFirstDiff = true, batch = false } = {}) {
  const base = baseHost();
  const scope = base.call('connection.list').runtimeScope;
  const directory = 'directory=%2Fworkspace%2Fproject';
  const opener = { id: 'turn-opener', type: 'user', text: 'Edit four files' };
  const files = ['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts', 'src/delta.ts'];
  let staged = false, diffReads = 0;
  return { call(name, input) {
    if (batch && name === 'resources.read') return { kind: 'text', lease: 'batch-preview', text: `# Preview ${input.path}` };
    if (name === 'runtime.request') {
      const { path, method } = input;
      const ok = body => ({ status: 200, body });
      if (path.startsWith('/api/session/ses_1/message?')) return ok({ data: [
        { id: 'interrupted-step', type: 'assistant', parentID: 'interrupted-opener', time: { created: 31000, completed: 39200 }, error: { type: 'aborted', message: 'Step interrupted' } },
        { id: 'interrupted-opener', type: 'user', text: 'Follow-up', time: { created: 31000 } },
        { id: 'turn-idle', type: 'idle', outcome: 'succeeded' },
        { id: 'turn-final', type: 'assistant', parentID: opener.id, finish: 'stop', snapshot: { start: 'before', end: 'after', files }, content: [
          ...(batch ? [{ type: 'tool', id: 'batch', name: 'patch', state: { status: 'completed', metadata: { files: ['docs/笔记.md', '../docs/笔记.md'].map(relativePath => ({ relativePath, patch: '@@ -0,0 +1 @@\n+# Batch edit' })) } } }] : []),
          { type: 'text', text: 'Four files updated.' },
        ] },
        opener,
      ] });
      if (path === `/api/session/ses_1/diff?${directory}&from=${opener.id}`) {
        assertFixtureRequestScope(input, scope);
        if (!input.expectedHost) throw new Error('Unscoped turn diff');
        if (++diffReads === 1 && failFirstDiff) return { status: 503, body: {} };
        // A settled turn diff is immutable for its signature; a cached card must not read it again.
        if (diffReads > (failFirstDiff ? 2 : 1)) return { status: 500, body: { error: 'Turn diff re-read' } };
        return ok({ data: files.map(file => ({ file, additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+HISTORICAL_CHANGE' })) });
      }
      if (path === `/api/session/ses_1/message/${opener.id}?${directory}`) return ok({ data: opener });
      if (path === `/api/session/ses_1/revert/stage?${directory}` && method === 'POST') {
        assertFixtureRequestScope(input, scope);
        if (input.body?.messageID !== opener.id || input.body?.files !== true) throw new Error('Wrong undo target');
        staged = true;
        return ok({ data: { revert: { messageID: opener.id } } });
      }
      if (staged && path.startsWith('/api/session/ses_1?')) return ok({ data: { id: 'ses_1', revert: { messageID: opener.id } } });
      if (path.startsWith('/api/git/status?')) return ok({ isClean: true, files: [] });
    }
    return base.call(name, input);
  } };
}
