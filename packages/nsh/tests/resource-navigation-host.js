export function createHost(player) {
  let reads = 0, closes = 0, releases = 0, failNext = false;
  let speechOwner, finishSpeech, expireOnPrimary = false;
  const leases = new Set(), closed = new Set(), pending = [], sheetLeases = new Set();
  const listings = [], searches = [], readPaths = [];
  const pendingSearches = [];
  const authorized = input => input.expectedHost?.hostID === 'resource-route-fixture' && input.expectedHost?.lease === '00000000-0000-4000-8000-000000000001';
  const audit = () => ({ synthetic: true, reads, closes, releases, failNext, pending: pending.length, listings, searches, readPaths });
  return { async call(name, input) {
    if (name === 'speech.prepare') {
      speechOwner = input.owner;
      return { visible: true, provider: 'volcengine', mode: 'sanitized' };
    }
    if (name === 'speech.segment') {
      if (input.owner !== speechOwner || input.text !== 'Session Markdown\n\nLinked HTML details') throw Error('Expected one request for the complete Markdown');
      const event = { owner: input.owner, revision: input.revision };
      const subtitle = (text, startTime, endTime) => ({ text, words: [{ word: text, startTime, endTime }] });
      player.hostEvent('speech.playing', { ...event, subtitles: [subtitle('Linked HTML details', 3, 4), subtitle('Session Markdown', 0, 1)] });
      player.hostEvent('speech.position', { ...event, position: 0.25 });
      return await new Promise(resolve => {
        const timer = setTimeout(() => player.hostEvent('speech.position', { ...event, position: 3.25 }), 300);
        finishSpeech = () => { clearTimeout(timer); resolve(); };
      });
    }
    if (name === 'speech.stop' || name === 'speech.release') { finishSpeech?.(); finishSpeech = undefined; return null; }
    if (name === 'resources.present' && typeof input.fixtureAction === 'string') {
      if (input.fixtureAction === 'fail-next') failNext = true;
      else if (input.fixtureAction === 'release') for (const entry of pending.splice(0)) { closed.add(entry.lease); entry.resolve(true); }
      else if (input.fixtureAction === 'release-search') for (const resolve of pendingSearches.splice(0)) resolve({ status: 200, body: { data: [{ path: 'source.ts', type: 'file' }] } });
      else if (input.fixtureAction === 'expire-on-primary') expireOnPrimary = true;
      else if (input.fixtureAction !== 'inspect') throw Error('Unknown synthetic retirement control');
      return audit();
    }
    if (name === 'runtime.request') {
      if (!authorized(input)) throw Error('Synthetic resource authority rejected');
      if (input.path.startsWith('/api/fs/stat?')) return { status: 200, body: { isFile: true, size: 21, mtimeMs: 1, isBinary: false } };
      if (input.path.startsWith('/api/fs/list?')) {
        const directory = decodeURIComponent(input.path.split('path=')[1]);
        listings.push(directory);
        if (directory === '/fixture') {
          if (expireOnPrimary) { expireOnPrimary = false; setTimeout(() => player.hostEvent('resource.fixture.expire', {}), 750); }
          return { status: 200, body: { entries: [{ path: '/fixture/source.ts', isDirectory: false }, { path: '/fixture/note.md', isDirectory: false }] } };
        }
        if (directory === '/other/fixture') return { status: 200, body: { entries: [{ path: '/other/fixture/nested', isDirectory: true }] } };
        if (directory === '/other/fixture/nested') return { status: 200, body: { entries: [{ path: '/other/fixture/nested/sibling.ts', isDirectory: false }] } };
      }
      if (input.path.startsWith('/api/fs/find?')) {
        const query = Object.fromEntries(input.path.split('?')[1].split('&').map(pair => pair.split('=').map(decodeURIComponent)));
        const directory = query['location[directory]'], term = query.query;
        searches.push([directory, term]);
        if (directory === '/fixture' && term === 'source') {
          if (searches.length === 1) return await new Promise(resolve => pendingSearches.push(resolve));
          return { status: 200, body: { data: [{ path: 'source.ts', type: 'file' }] } };
        }
        if (directory === '/other/fixture/nested' && term === 'escape') return { status: 200, body: { data: [{ path: '../../../fixture/source.ts', type: 'file' }] } };
      }
      throw Error('Unexpected synthetic resource route');
    }
    if (name === 'resources.read') {
      if (!authorized(input)) throw Error('Synthetic resource authority rejected');
      if (input.path.endsWith('.md')) await new Promise(resolve => setTimeout(resolve, 300));
      readPaths.push(input.path);
      const image = ['/fixture/docs/images/cover.png', '/fixture/assets/图 #1.png'].includes(input.path);
      if (!image && !['/fixture/source.ts', '/fixture/note.md', '/fixture/page.html', '/fixture/docs/images.md', '/other/fixture/nested/sibling.ts'].includes(input.path)) throw Error('Unexpected synthetic resource path');
      const lease = 'route-source-' + (++reads); leases.add(lease);
      if (!input.path.endsWith('.ts')) sheetLeases.add(lease);
      if (image) return { kind: 'image', lease, size: 68, width: 1, height: 1,
        thumbnail: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=' };
      if (input.path === '/fixture/docs/images.md') return { kind: 'text', lease, size: 98,
        text: '# Markdown image fixture\n\n![Cover](./images/cover.png)\n\n![Diagram](../assets/图%20%231.png?v=1#light)\n\n![Outside](../../other/secret.png)' };
      const text = input.path.endsWith('.md') ? '---\nsecret: hidden-frontmatter\n---\n# Session Markdown\n\n```\n' + 'unspoken code\n'.repeat(90) + '```\n\n[Linked HTML](./page.html) &amp; details'
        : input.path.endsWith('.html') ? '<p>Session HTML</p>' : input.path.endsWith('sibling.ts') ? 'source-sibling-fixture' : 'source-parent-fixture';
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
