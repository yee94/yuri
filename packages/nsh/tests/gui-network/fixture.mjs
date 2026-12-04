import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { createConnection, createServer as tcpServer } from 'node:net';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { attachGuiNetwork } from '../../../web/server/lib/gui-network/runtime.js';
import { createHostHandshake, exportPublicKeyJwk, generateEcdhKeyPair } from '../../../web/server/lib/relay/e2ee.js';
import { createTunnelHost } from '../../../web/server/lib/relay/tunnel-host.js';

const { WebSocketServer } = createRequire(new URL('../../../web/package.json', import.meta.url))('ws');
const local = '127.0.0.1';
export const chunk = 16 * 1024;
export const windowSize = 128 * 1024;

async function listen(server) {
  server.listen(0, local);
  await once(server, 'listening');
  return server.address().port;
}

export async function productionHost() {
  let opens = 0;
  const server = httpServer((_, reply) => reply.writeHead(404).end());
  const port = await listen(server);
  const origin = `http://${local}:${port}`;
  const gui = attachGuiNetwork({
    server,
    uiAuthController: { resolveAuthContext: () => ({ type: 'client' }) },
    isRequestOriginAllowed: request => {
      if (request.headers.origin !== origin) return false;
      opens++;
      return true;
    },
  });
  return { origin, opens: () => opens, close() { gui.stop(); server.close(); } };
}

export async function authenticatedHost() {
  const identity = await generateEcdhKeyPair();
  const hostEncPubJwk = await exportPublicKeyJwk(identity.publicKey);
  const serverId = 'nsh-gui-fixture';
  const credential = randomUUID();
  const bearer = `Bearer ${credential}`;
  const urlToken = randomUUID();
  const lanes = [];
  const upgrades = [];
  const remoteTarget = { hubId: 'gui-hub', hostId: 'gui-remote', instanceId: 'gui-instance', scopeGeneration: 'gui-scope' };
  const remotePath = `/api/hosts/${remoteTarget.hostId}/api/gui-network/ws`;
  const hasBearer = request => request.headers.authorization === bearer;
  const hasScopedToken = request => new URL(request.url, origin).searchParams.get('yuri_url_token') === urlToken && !request.headers.authorization;
  const json = (reply, value) => reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  const server = httpServer((request, reply) => {
    if (request.url === '/fixture') return json(reply, { origin, relayUrl, serverId, hostEncPubJwk, credential, remoteTarget });
    if (!hasBearer(request)) return reply.writeHead(401).end();
    if (request.url === '/api/hosts') return json(reply, { supported: true, hubId: remoteTarget.hubId, hosts: [{ id: remoteTarget.hostId, instanceId: remoteTarget.instanceId, scopeGeneration: remoteTarget.scopeGeneration }] });
    if (request.url === '/api/remote-desktop') return json(reply, { supported: true, enabled: true });
    if (request.url === '/auth/url-token' && request.method === 'POST') return json(reply, { token: urlToken, expiresAt: Date.now() + 60_000 });
    return reply.writeHead(404).end();
  });
  const port = await listen(server);
  const origin = `http://${local}:${port}`;
  const relayUrl = `ws://${local}:${port}/relay`;
  const relay = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket) => {
    const url = new URL(request.url, origin);
    if (url.pathname !== remotePath) return;
    if (request.headers['x-yuri-target-instance'] !== remoteTarget.instanceId
      || request.headers['x-yuri-target-scope-generation'] !== remoteTarget.scopeGeneration) return socket.destroy();
    request.url = '/api/gui-network/ws' + url.search;
    request.remoteGuiFixture = true;
  });
  const gui = attachGuiNetwork({
    server,
    uiAuthController: { resolveAuthContext: request => hasBearer(request) || hasScopedToken(request) ? { type: 'client' } : null },
    isRequestOriginAllowed: request => {
      if (request.headers.origin !== origin) return false;
      upgrades.push(`${request.remoteGuiFixture ? 'remote-' : ''}${hasBearer(request) ? 'direct' : 'scoped'}`);
      return true;
    },
  });
  server.on('upgrade', (request, socket, head) => {
    if (!request.url.startsWith('/relay?')) return;
    if (request.headers.authorization) { socket.destroy(); return; }
    relay.handleUpgrade(request, socket, head, wire => {
      const audit = [];
      lanes.push(audit);
      const handshake = createHostHandshake(identity.privateKey);
      let inbound = Promise.resolve();
      let outbound = Promise.resolve();
      let mux, channel;
      wire.on('error', () => {});
      wire.on('close', () => mux?.close());
      wire.on('message', (raw, binary) => {
        inbound = inbound.then(async () => {
          if (binary) { await mux.handleFrame(await channel.decryptor.decrypt(new Uint8Array(raw))); return; }
          const action = await handshake.handleText(raw.toString());
          if (action.type !== 'established') return;
          channel = action.channel;
          mux = createTunnelHost({
            connectionId: 'nsh-gui-fixture', getLocalPort: () => port, getBufferedAmount: () => wire.bufferedAmount,
            authorizeRequest: async req => {
              audit.push(new URL(req.url, origin).pathname);
              return req.headers.upgrade === 'websocket' ? hasScopedToken(req) : hasBearer(req);
            },
            sendFrame: frame => {
              outbound = outbound.then(async () => {
                const encrypted = await channel.encryptor.encrypt(frame);
                if (wire.readyState === 1) wire.send(encrypted, { binary: true });
              });
              return outbound;
            },
          });
          wire.send(action.replyText);
        }).catch(() => wire.close(1011));
      });
    });
  });
  return { origin: origin + '/fixture', upgradeKinds: upgrades, lanes, close() {
    for (const wire of relay.clients) wire.terminate();
    relay.close(); gui.stop(); server.close();
  } };
}

export async function controlledHost() {
  const server = httpServer((_, reply) => reply.writeHead(404).end());
  const port = await listen(server);
  const origin = `http://${local}:${port}`;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: chunk + 4 });
  const events = new EventEmitter();
  const attempts = [];
  let state = 'ready';
  let lastSocket;
  server.on('upgrade', (request, socket, head) => {
    if (request.headers.origin !== origin || request.url !== '/api/gui-network/ws') return socket.destroy();
    attempts.push(performance.now());
    sockets.handleUpgrade(request, socket, head, ws => {
      lastSocket = ws;
      ws.on('error', () => {});
      ws.on('close', () => events.emit('closed', ws));
      if (state === 'offline') { ws.terminate(); return; }
      ws.send(JSON.stringify({ type: 'ready', version: state === 'invalid' ? 2 : 1, httpOrigin: `http://localhost:${port}` }));
      events.emit('connected', ws);
      ws.on('message', (frame, binary) => {
        if (binary) events.emit('bytes', Number(frame.readUInt32BE(0)), frame.subarray(4));
        else {
          const value = JSON.parse(String(frame));
          if (value.type === 'open') {
            ws.send(JSON.stringify({ type: 'opened', id: value.id, credit: windowSize }));
            events.emit('opened', value, ws);
          } else if (value.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
          else events.emit(value.type, value);
        }
      });
    });
  });
  return { origin, attempts, events, lastSocket: () => lastSocket, socketCount: () => sockets.clients.size, mode: value => { state = value; }, close() {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close(); server.close();
  } };
}

export async function halfCloseTarget() {
  const clients = new Set();
  const server = tcpServer({ allowHalfOpen: true }, socket => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => {});
    const input = [];
    socket.on('data', data => input.push(data));
    socket.on('end', () => socket.write(Buffer.concat(input), () => socket.end()));
  });
  const port = await listen(server);
  return { port, close() { for (const client of clients) client.destroy(); server.close(); } };
}

export function launch(executable, origin, directPort, ...args) {
  const child = spawn(executable, [origin, String(directPort), ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async read() {
      const line = await lines.next();
      if (line.done) throw Error(`Swift exited: ${child.exitCode}`);
      return line.value;
    },
    send: line => child.stdin.write(`${line}\n`),
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    },
  };
}

export async function socks(port, hostname, destination) {
  const socket = createConnection({ port, host: local, allowHalfOpen: true });
  socket.setTimeout(8_000, () => socket.destroy(Error('TCP fixture timeout')));
  const chunks = [];
  const changes = new EventEmitter();
  let ended = false, failure, buffered = Buffer.alloc(0);
  socket.on('data', data => { chunks.push(data); changes.emit('update'); });
  socket.on('end', () => { ended = true; changes.emit('update'); });
  socket.on('error', error => { failure = error; changes.emit('update'); });
  socket.on('close', () => { ended = true; changes.emit('update'); });
  const changed = () => once(changes, 'update');
  const collect = () => {
    if (failure) throw failure;
    if (chunks.length) buffered = Buffer.concat([buffered, ...chunks.splice(0)]);
  };
  const read = async count => {
    collect();
    while (buffered.length < count) {
      if (ended) throw Error(`Unexpected end of SOCKS response (${buffered.length}/${count} bytes)`);
      await changed(); collect();
    }
    const value = buffered.subarray(0, count);
    buffered = buffered.subarray(count);
    return value;
  };
  try {
    socket.write(Buffer.from([5, 1, 0]));
    const hello = await read(2);
    if (!hello.equals(Buffer.from([5, 0]))) throw Error(`SOCKS greeting ${hello.toString('hex')}`);
    const host = Buffer.from(hostname);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([destination >> 8, destination & 255])]));
    const result = await read(10);
    if (result[1] !== 0) throw Error(`SOCKS CONNECT rejected: ${result[1]}`);
    return { socket, read, async eof() {
      collect();
      while (!ended && buffered.length === 0) { await changed(); collect(); }
      return ended && buffered.length === 0;
    } };
  } catch (error) { socket.destroy(); throw error; }
}
