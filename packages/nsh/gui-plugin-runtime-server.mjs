import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { createHostHandshake, exportPublicKeyJwk, generateEcdhKeyPair } from '../web/server/lib/relay/e2ee.js';
import { createTunnelHost } from '../web/server/lib/relay/tunnel-host.js';

const { WebSocketServer } = createRequire(new URL('../web/package.json', import.meta.url))('ws');

const keys = await generateEcdhKeyPair(), publicKey = await exportPublicKeyJwk(keys.publicKey);
let rpcCount = 0, redirected = 0;
let laneSequence = 0;
const lanes = new Map();
const started = new Set();
const produced = new Map();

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
    ws.on('message', (raw, isBinary) => {
      if (!isBinary) ws.send(raw.toString('utf8'));
      else ws.send(raw, { binary: true });
    });
    return;
  }
  ws.on('message', (raw, isBinary) => {
    const message = isBinary ? new Uint8Array(raw) : raw.toString('utf8');
    state.chain = state.chain.then(async () => {
      if (typeof message === 'string') {
        const action = await state.handshake.handleText(message);
        if (action.type !== 'established') return;
        state.channel = action.channel;
        const audit = { id: state.id, requests: [], pongs: 0, closed: false };
        lanes.set(state.id, audit);
        const sendFrame = frame => {
          state.outbound = state.outbound.then(async () => ws.send(await state.channel.encryptor.encrypt(frame), { binary: true }));
          return state.outbound;
        };
        state.mux = createTunnelHost({
          connectionId: 'gui-fixture',
          getLocalPort: () => server.address().port,
          getBufferedAmount: () => ws.bufferedAmount,
          authorizeRequest: async req => {
            audit.requests.push(req.url);
            if (req.headers.upgrade === 'websocket') return new URL(req.url, `http://127.0.0.1:${server.address().port}`).searchParams.get('yuri_url_token') === 'synthetic-scoped';
            return (req.headers.Authorization ?? req.headers.authorization) === 'Bearer synthetic-gui';
          },
          sendFrame,
        });
        state.ping = setInterval(() => sendFrame(new Uint8Array([11, 0, 0, 0, 0])).catch(() => {}), 200);
        ws.send(action.replyText);
        return;
      }
      const frame = await state.channel.decryptor.decrypt(message);
      if ((frame[0] & 0x7f) === 12) lanes.get(state.id).pongs++;
      await state.mux.handleFrame(frame);
    }).catch(error => { console.error(error); ws.close(); });
  });
  ws.on('close', () => {
    clearInterval(state.ping);
    const audit = lanes.get(state.id);
    if (audit) audit.closed = true;
    state.mux?.close();
  });
});

const server = http.createServer(async (req, res) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`), origin = `http://127.0.0.1:${port}`;
  if (url.pathname === '/config') return sendJson(res, 200, { origin, relayUrl: `ws://127.0.0.1:${port}/relay`, serverId: 'gui-fixture', hostEncPubJwk: publicKey });
  if (url.pathname === '/wrong') { redirected++; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('forbidden'); return; }
  if (url.pathname === '/stats') return sendJson(res, 200, { rpcCount, redirected, started: [...started], produced: Object.fromEntries(produced), lanes: [...lanes.values()] });
  assert.equal(req.headers.authorization, 'Bearer synthetic-gui');
  if (url.pathname === '/auth/url-token') return sendJson(res, 200, { token: 'synthetic-scoped', expiresAt: Date.now() + 60000 });
  if (url.pathname === '/api/system/free-port') return sendJson(res, 200, { port: 8123 });
  if (url.pathname === '/api/fs/stat') return sendJson(res, 200, { exists: true });
  if (url.pathname === '/api/yuri/events' || url.pathname === '/api/event') {
    const key = url.pathname === '/api/event' ? 'chat' : 'global';
    const tick = `data: ${JSON.stringify({ type: `gui.isolation.${key}.tick` })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(tick);
    const timer = setInterval(() => { if (!res.destroyed) res.write(tick); }, 100);
    res.on('close', () => clearInterval(timer));
    return;
  }
  if (url.pathname === '/api/rpc/synthetic/echo') {
    rpcCount++;
    assert.equal(req.headers.accept, 'application/json');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.headers['x-opencode-directory'], '/synthetic');
    assert.equal(req.headers['x-yuri-gui-revision'], 'a'.repeat(64));
    const body = await readBody(req);
    res.writeHead(422, { 'content-type': 'application/json', 'x-yuri-gui-code': 'full', 'set-cookie': 'hidden' });
    res.end(body);
    return;
  }
  assert.equal(req.headers.accept, 'application/javascript');
  const name = url.searchParams.get('path');
  started.add(name);
  if (name === 'void') { res.writeHead(204); res.end(); return; }
  if (name === 'empty' || name === 'missing') {
    res.writeHead(200, { 'content-type': 'text/plain', 'x-yuri-file-exists': name === 'empty' ? 'true' : 'false' });
    res.end('');
    return;
  }
  if (name === 'redirect') { res.writeHead(302, { Location: origin + '/wrong' }); res.end(); return; }
  if (name?.startsWith('pending-')) {
    req.on('close', () => { if (!res.writableEnded) res.destroy(); });
    return;
  }
  if (name === 'blocked') {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.write(Buffer.from([65]));
    res.on('close', () => { if (!res.writableEnded) res.destroy(); });
    return;
  }
  let remaining = name === 'large' || name === 'paused' ? 33 * 1024 * 1024 + 65536 : 1;
  produced.set(name, 0);
  res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'x-yuri-file-exists': 'true', 'set-cookie': 'hidden' });
  let closed = false;
  res.on('close', () => { closed = true; });
  function pump() {
    while (!closed && remaining > 0) {
      const size = Math.min(65536, remaining);
      remaining -= size;
      produced.set(name, produced.get(name) + size);
      const ok = res.write(Buffer.alloc(size, 65));
      if (!ok) {
        res.once('drain', pump);
        return;
      }
    }
    if (!closed && remaining === 0) res.end();
  }
  pump();
});

server.on('upgrade', (req, socket, head) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`), origin = `http://127.0.0.1:${port}`;
  if (url.pathname === '/relay') {
    assert.equal(req.headers.authorization ?? null, null);
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, { kind: 'relay', id: ++laneSequence, handshake: createHostHandshake(keys.privateKey), chain: Promise.resolve(), outbound: Promise.resolve() }));
    return;
  }
  if (url.pathname === '/api/terminal/ws') {
    assert.equal(url.searchParams.get('yuri_url_token'), 'synthetic-scoped');
    assert.equal(req.headers.origin, origin);
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, { kind: 'terminal' }));
    return;
  }
  socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  socket.destroy();
});

server.listen(0, '127.0.0.1', () => {
  console.log(`http://127.0.0.1:${server.address().port}/config`);
});
