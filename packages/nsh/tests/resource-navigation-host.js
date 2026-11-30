export function createHost() {
  let reads = 0, closes = 0, releases = 0, failNext = false;
  const leases = new Set(), closed = new Set(), pending = [], sheetLeases = new Set();
  const audit = () => ({ synthetic: true, reads, closes, releases, failNext, pending: pending.length });
  return { async call(name, input) {
    if (name === 'resources.present' && typeof input.fixtureAction === 'string') {
      if (input.fixtureAction === 'fail-next') failNext = true;
      else if (input.fixtureAction === 'release') for (const entry of pending.splice(0)) { closed.add(entry.lease); entry.resolve(true); }
      else if (input.fixtureAction !== 'inspect') throw Error('Unknown synthetic retirement control');
      return audit();
    }
    if (name === 'runtime.request') {
      if (input.path.startsWith('/api/fs/stat?')) return { status: 200, body: { isFile: true, size: 21, mtimeMs: 1, isBinary: false } };
      if (input.path.startsWith('/api/fs/list?')) return { status: 200, body: { entries: [{ path: '/fixture/source.ts', isDirectory: false }, { path: '/fixture/note.md', isDirectory: false }] } };
      throw Error('Unexpected synthetic resource route');
    }
    if (name === 'resources.read') {
      if (input.expectedHost?.hostID !== 'resource-route-fixture' || input.expectedHost?.lease !== '00000000-0000-4000-8000-000000000001' || !['/fixture/source.ts', '/fixture/note.md', '/fixture/page.html'].includes(input.path)) throw Error('Synthetic resource authority rejected');
      const lease = 'route-source-' + (++reads); leases.add(lease);
      if (!input.path.endsWith('.ts')) sheetLeases.add(lease);
      const text = input.path.endsWith('.md') ? '---\nsecret: hidden-frontmatter\n---\n# Session Markdown\n\n[Linked HTML](./page.html)'
        : input.path.endsWith('.html') ? '<p>Session HTML</p>' : 'source-parent-fixture';
      return { kind: 'text', lease, size: 21, text, stat: { size: 21, mtimeMs: 1, isBinary: false } };
    }
    if (name === 'resources.close') {
      if (!leases.has(input.lease)) throw Error('Unknown synthetic lease');
      closes++;
      if (closed.has(input.lease)) return true;
      if (failNext) { failNext = false; throw Error('Synthetic exact retirement rejected'); }
      if (sheetLeases.has(input.lease)) {
        await new Promise(resolve => setTimeout(resolve, 500));
        closed.add(input.lease);
        return true;
      }
      return await new Promise(resolve => pending.push({ lease: input.lease, resolve }));
    }
    if (name === 'resources.release') {
      if (!closed.has(input.lease)) throw Error('Original lease released before exact close ACK');
      releases++; return true;
    }
    if (name === 'resources.cancel') return true;
    throw Error('Unexpected synthetic native call: ' + name);
  } };
}
