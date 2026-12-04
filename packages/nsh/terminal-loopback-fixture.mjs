// Loopback synthetic HTTP/WS plus the REAL production Host mux/E2EE. No PTY,
// terminal runtime, shell, real credential, Keychain or external network exists.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { createHostHandshake, exportPublicKeyJwk, generateEcdhKeyPair } from '../web/server/lib/relay/e2ee.js';
import { createTunnelHost } from '../web/server/lib/relay/tunnel-host.js';

const { WebSocketServer } = createRequire(new URL('../web/package.json', import.meta.url))('ws');

const keys = await generateEcdhKeyPair(), publicKey = await exportPublicKeyJwk(keys.publicKey);
let redirects = 0, directWS = 0, relayWS = 0;
let globalRequests = 0;
const globals = new Map();

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const wss = new WebSocketServer({ noServer: true });
wss.on('connection', (ws, _req, state) => {
  if (state.kind === 'terminal') {
    ws.send('connected');
    ws.send(Buffer.alloc(1_048_576, 42), { binary: true });
    ws.on('message', (message, isBinary) => {
      if (!isBinary) ws.send(message.toString('utf8'));
      else ws.send(message, { binary: true });
    });
    return;
  }
  if (state.kind === 'legacy') {
    ws.send('ready');
    ws.on('message', (message, isBinary) => {
      assert.equal(isBinary, false);
      ws.send(message.toString('utf8'));
    });
    return;
  }
  ws.on('message', (raw, isBinary) => {
    const message = isBinary ? new Uint8Array(raw) : raw.toString('utf8');
    state.inbound = state.inbound.then(async () => {
      if (typeof message === 'string') {
        const action = await state.handshake.handleText(message); if (action.type !== 'established') return;
        state.channel = action.channel;
        state.host = createTunnelHost({
          connectionId: 'terminal-fixture',
          getLocalPort: () => server.address().port,
          getBufferedAmount: () => ws.bufferedAmount,
          authorizeRequest: async req => {
            if (req.headers.upgrade === 'websocket') return state.scenario !== 'auth-denied' && new URL(req.url, `http://127.0.0.1:${server.address().port}`).searchParams.get('yuri_url_token') === `loopback-scoped:${state.scenario}`;
            return (req.headers.Authorization ?? req.headers.authorization) === `Bearer loopback-terminal:${state.scenario}`;
          },
          sendFrame: frame => {
            state.outbound = state.outbound.then(async () => ws.send(await state.channel.encryptor.encrypt(frame), { binary: true }));
            return state.outbound;
          },
        });
        ws.send(action.replyText);
        return;
      }
      await state.host.handleFrame(await state.channel.decryptor.decrypt(message));
    }).catch(error => { console.error(error.stack); ws.close(1011); });
  });
  ws.on('close', () => { state.host?.close(); });
});

const server = http.createServer(async (req, res) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`), origin = `http://127.0.0.1:${port}`;
  if (url.pathname === '/config') return sendJson(res, 200, { origin, relayUrl: `ws://127.0.0.1:${port}/relay/${url.searchParams.get('scenario') || 'normal'}`, serverId: 'terminal-fixture', hostEncPubJwk: publicKey, redirects, directWS, relayWS, globalRequests });
  if (url.pathname === '/redirect-target') { redirects++; return sendJson(res, 200, { forbidden: true }); }
  const bearer = req.headers.authorization;
  const scenario = bearer?.split(':').at(-1) || 'normal';
  assert.ok(bearer?.startsWith('Bearer loopback-terminal:'));
  if (url.pathname === '/api/terminal/create') return sendJson(res, 200, { sessionId: 'pty', capabilities: { stream: { preferred: scenario === 'explicit-sse' ? 'sse' : 'ws', transports: scenario === 'explicit-sse' ? ['sse'] : ['ws'], ws: { path: '/api/terminal/ws', v: 2 } }, input: { preferred: 'http', transports: ['http'] } } });
  if (url.pathname === '/auth/url-token') return sendJson(res, scenario === 'mint-denied' ? 403 : 200, { token: `loopback-scoped:${scenario}`, expiresAt: Date.now() + 60000 });
  if (url.pathname === '/api/terminal/redirect') { res.writeHead(302, { Location: origin + '/redirect-target' }); res.end(); return; }
  if (url.pathname === '/api/terminal/overflow') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(' '.repeat(65537)); return; }
  if (url.pathname === '/api/terminal/missing/stream') return sendJson(res, 404, { error: 'missing' });
  if (url.pathname === '/api/terminal/pty/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const bytes = new TextEncoder().encode(': heartbeat\r\n\r\ndata: {"type":"connected"}\r\n\r\ndata: {"type":"data","data":"中文😀"}\r\n\r\n');
    // Real UTF-8 and SSE framing can split at every byte, including CRLF.
    for (const byte of bytes) res.write(Buffer.of(byte));
    const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': keepalive\n\n'); }, 1000);
    res.on('close', () => clearInterval(heartbeat));
    return;
  }
  if (url.pathname === '/api/terminal/pty/input') {
    assert.equal(req.headers['content-type'], 'text/plain');
    assert.deepEqual(await readBody(req), Buffer.from('中文\0\r\n'));
    return sendJson(res, 200, { success: true });
  }
  if (url.pathname === '/api/fs/read') {
    assert.equal(url.searchParams.get('directory'), '/tree 中文');
    res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Yuri-File-Exists': url.searchParams.get('path').endsWith('index.html') ? 'false' : 'true' });
    res.end('');
    return;
  }
  if (url.pathname === '/api/system/free-port') {
    for (const clientRes of globals.values()) if (!clientRes.destroyed) clientRes.write('data: native-tick\n\n');
    return sendJson(res, 200, { port: 8123, redirects });
  }
  if (url.pathname === '/api/yuri/events') {
    const id = ++globalRequests;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    globals.set(id, res);
    res.write(`data: native-global-${id}\n\n`);
    const timer = setInterval(() => { if (!res.destroyed) res.write(': heartbeat\n\n'); }, 1000);
    res.on('close', () => { clearInterval(timer); globals.delete(id); });
    return;
  }
  return sendJson(res, 200, { success: true });
});

server.on('upgrade', (req, socket, head) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`), origin = `http://127.0.0.1:${port}`;
  const reject = (status, extraHeaders = '') => {
    socket.write(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n${extraHeaders}\r\n`);
    socket.destroy();
  };
  if (url.pathname.startsWith('/relay/')) {
    assert.equal(req.headers.authorization ?? null, null);
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, { kind: 'relay', scenario: url.pathname.split('/').at(-1), handshake: createHostHandshake(keys.privateKey), inbound: Promise.resolve(), outbound: Promise.resolve() }));
    return;
  }
  const bearer = req.headers.authorization;
  const scenario = bearer?.split(':').at(-1) || 'normal';
  if (['/api/terminal/ws', '/api/dictation/ws', '/api/remote-desktop/ws'].includes(url.pathname)) {
    assert.equal(req.headers.origin, origin);
    const scoped = url.searchParams.get('yuri_url_token');
    assert.ok(bearer?.startsWith('Bearer loopback-terminal:') || scoped?.startsWith('loopback-scoped:'));
    if (scoped) assert.ok('x-yuri-relay-connection' in req.headers);
    const wsScenario = scoped?.split(':').at(-1) || scenario;
    if (wsScenario === 'auth-denied') return reject(403);
    if (wsScenario === 'fallback') return reject(501);
    if (wsScenario === 'ws-redirect') return reject(302, `Location: ${origin}/redirect-target\r\n`);
    if (scoped) relayWS++; else directWS++;
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, { kind: url.pathname === '/api/terminal/ws' ? 'terminal' : 'legacy' }));
    return;
  }
  reject(400);
});

server.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ configURL: `http://127.0.0.1:${server.address().port}/config` }));
});
