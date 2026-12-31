// Loopback only: synthetic bytes, ephemeral E2EE keys, production Host mux/codec.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { require as loadTS } from 'tsx/cjs/api';

const { createTunnelHost } = loadTS('../../../gateway/src/test/legacy-relay/tunnel-host.ts', import.meta.url);
const { engine, generateKeys, handshake, decodeTunnelFrame, encodeTunnelFrame } = await import('../relay-fixture.mjs');

const { WebSocket, WebSocketServer } = createRequire(new URL('../../../web/package.json', import.meta.url))('ws');

// Exercise the legacy status-only upgrade rejection wire that native clients still consume.
function dialWithUpgradeStatus(url, options, events) {
  const socket = new WebSocket(url, options.protocols, { headers: options.headers });
  socket.on('open', () => events.open(socket.protocol));
  socket.on('message', (data, binary) => events.message(binary ? data : data.toString()));
  socket.on('error', error => events.close(1011, error.message));
  socket.on('close', (code, reason) => events.close(code, reason.toString()));
  return { send: data => socket.send(data), close: () => socket.close(), isOpen: () => socket.readyState === WebSocket.OPEN };
}

const keys = await generateKeys();
const publicKey = keys.publicJwk;
const encodeJsonPayload = value => new TextEncoder().encode(JSON.stringify(value));
let relayConnections = 0;
let urlMints = 0;
const binary = Buffer.from(Array.from({ length: 300_000 }, (_, index) => index % 251));
const statuses = { unauthorized: 401, disabled: 403, unsupported: 501, occupied: 409, redirect: 302 };

function sendJson(res, status, value) {
  const payload = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(payload);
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
wss.on('connection', (ws, _req, data) => {
  if (data.kind === 'desktop') {
    ws.send('ready');
    if (data.scenario === 'messages') ws.send(binary, { binary: true });
    ws.on('message', (message, isBinary) => {
      const text = isBinary ? Buffer.from(message).toString('utf8') : message.toString('utf8');
      if (text === 'revoke') { ws.close(4001, ''); return; }
      if (text === 'oversize') { ws.send(Buffer.alloc(1024 * 1024 + 1), { binary: true }); return; }
      if (text === 'flood') { for (let index = 0; index < 40; index++) ws.send('queued'); return; }
      if (text === 'done') { ws.close(1000, ''); return; }
      ws.send(text);
    });
    return;
  }
  ws.on('message', (raw, isBinary) => {
    const message = isBinary ? new Uint8Array(raw) : raw.toString('utf8');
    data.inbound = data.inbound.then(async () => {
      if (typeof message === 'string') {
        const action = await data.handshake.handleText(message);
        if (action.type !== 'established') return;
        assert.equal(action.batch, false);
        data.channel = action;
        data.host = createTunnelHost({
          engine,
          ...(statuses[data.scenario] ? { dial: dialWithUpgradeStatus } : {}),
          connectionId: 'native-fixture',
          getLocalPort: () => server.address().port,
          getBufferedAmount: () => ws.bufferedAmount,
          authorizeRequest: async req => {
            const uri = new URL(req.url, originFor(server.address().port));
            if (req.headers.get('upgrade') === 'websocket') return ['/api/remote-desktop/ws', '/api/dictation/ws'].includes(uri.pathname) && uri.searchParams.get('yuri_url_token') === `fixture-url-${data.scenario}` && data.scenario !== 'unpaired';
            return req.headers.get('authorization') === `Bearer fixture-only:relay:${data.scenario}`;
          },
          sendFrame: frame => {
            const decoded = decodeTunnelFrame(frame);
            if (decoded.frameType === 7) {
              const malformed = {
                'bad-open': [7, encodeJsonPayload({ protocol: 1 })],
                'bad-close': [10, encodeJsonPayload({ status: 401, reason: '' })],
                'bad-abort': [5, encodeJsonPayload({ status: 401 })],
                'bad-text': [8, new Uint8Array([255])],
                'control-fragment': [7 | 128, encodeJsonPayload({})],
              }[data.scenario];
              if (malformed) frame = encodeTunnelFrame(malformed[0], decoded.streamId, malformed[1]);
            }
            data.outbound = data.outbound.then(async () => ws.send(await data.channel.encryptor.encrypt(frame), { binary: true }));
            return data.outbound;
          },
        });
        ws.send(action.replyText);
        return;
      }
      await data.host.handleFrame(await data.channel.decryptor.decrypt(message));
    }).catch(error => { console.error(error.stack ?? error); ws.close(1011); });
  });
  ws.on('close', () => { data.host?.close(); });
});

const voiceSettingsReads = new Map();
const server = http.createServer(async (req, res) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const origin = `http://127.0.0.1:${port}`;
  if (url.pathname === '/config') {
    const scenario = url.searchParams.get('scenario');
    return sendJson(res, 200, { origin, relayUrl: `ws://127.0.0.1:${port}/relay/${scenario}`, serverId: 'desktop-fixture', hostEncPubJwk: publicKey });
  }
  if (url.pathname === '/redirect-target') { throw new Error('credential-bearing redirect followed'); }
  const bearer = req.headers.authorization;
  const scenario = bearer?.startsWith('Bearer fixture-only:') ? bearer.split(':').at(-1) : undefined;
  assert.ok(scenario, 'all HTTP must authenticate');
  if (url.pathname === '/api/voice/settings') {
    assert.equal(req.method, 'GET');
    if (scenario === 'voice-settings-flight') {
      const reads = (voiceSettingsReads.get(bearer) ?? 0) + 1;
      voiceSettingsReads.set(bearer, reads);
      await new Promise(resolve => setTimeout(resolve, 150));
      return sendJson(res, 200, { reads });
    }
    return sendJson(res, 200, { sttProvider: 'local', sttLocalModel: 'synthetic-only' });
  }
  if (url.pathname === '/api/stt/transcribe') {
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['content-type'], 'audio/wav');
    assert.deepEqual(new Uint8Array(await readBody(req)), new Uint8Array([82, 73, 70, 70]));
    return sendJson(res, 200, { transcript: 'synthetic transport only' });
  }
  if (url.pathname === '/auth/url-token') {
    assert.equal(req.method, 'POST'); urlMints++;
    if (scenario === 'cancel-mint' || scenario === 'switch-mint') await new Promise(resolve => setTimeout(resolve, 600));
    if (scenario === 'mint-denied') return sendJson(res, 403, { error: 'unauthorized' });
    return sendJson(res, 200, { token: scenario === 'bearer-url' ? bearer.slice(7) : scenario === 'bad-mint' ? 'invalid\r\nheader' : `fixture-url-${scenario}`, expiresAt: Date.now() + (scenario === 'expired-url' ? -60_000 : 60_000) });
  }
  if (url.pathname === '/api/remote-desktop') {
    assert.equal(req.method, 'GET');
    if (scenario === 'stale') await new Promise(resolve => setTimeout(resolve, 150));
    return sendJson(res, 200, { supported: true, enabled: true, relayConnections, urlMints });
  }
  res.writeHead(404);
  res.end();
});

server.on('upgrade', async (req, socket, head) => {
  const port = server.address().port;
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const origin = `http://127.0.0.1:${port}`;
  const reject = (status, extraHeaders = '') => {
    socket.write(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n${extraHeaders}\r\n`);
    socket.destroy();
  };
  if (url.pathname.startsWith('/relay/')) {
    assert.deepEqual([...url.searchParams.keys()], ['v', 'role', 'serverId']);
    assert.equal(req.headers.authorization ?? null, null);
    assert.equal(url.searchParams.get('serverId'), 'desktop-fixture');
    const scenario = url.pathname.split('/').at(-1);
    if (scenario === 'carrier-redirect') return reject(302, `Location: ${origin}/redirect-target\r\n`);
    relayConnections++;
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, { kind: 'relay', scenario, handshake: handshake(keys), inbound: Promise.resolve(), outbound: Promise.resolve() }));
    return;
  }
  const bearer = req.headers.authorization;
  const scenario = bearer?.startsWith('Bearer fixture-only:') ? bearer.split(':').at(-1) : undefined;
  if (url.pathname === '/api/remote-desktop/ws' || url.pathname === '/api/dictation/ws') {
    const scoped = url.searchParams.get('yuri_url_token');
    const mode = scoped ? 'relay' : 'direct';
    const wsScenario = scoped?.startsWith('fixture-url-') ? scoped.slice('fixture-url-'.length) : scenario;
    assert.ok(wsScenario, 'missing socket credential');
    assert.equal(req.headers.origin, origin, 'real origin gate');
    if (mode === 'relay') { assert.equal(bearer ?? null, null); assert.ok('x-yuri-relay-connection' in req.headers); }
    else { assert.ok(bearer?.startsWith('Bearer fixture-only:direct:')); assert.equal(url.search, ''); }
    if (statuses[wsScenario]) return reject(statuses[wsScenario], `Location: ${origin}/redirect-target\r\n`);
    if (wsScenario === 'voice-denied') return reject(403);
    if (wsScenario === 'cancel-upgrade' || wsScenario === 'upgrade-timeout') await new Promise(resolve => setTimeout(resolve, 600));
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req, { kind: 'desktop', scenario: wsScenario }));
    return;
  }
  reject(400);
});

function originFor(port) { return `http://127.0.0.1:${port}`; }
server.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ configURL: `${originFor(server.address().port)}/config` }));
});
