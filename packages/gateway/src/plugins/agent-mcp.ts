import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentExtensions } from './agent-contract.ts';
import { mcpProtocol } from './agent-mcp-protocol.ts';

type ServerConfig = {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  waitForTools: (signal: AbortSignal) => Promise<void>;
};
const base = path.dirname(fileURLToPath(import.meta.url));
const helper = path.join(path.basename(base) === 'chunks' ? path.dirname(base) : base, 'agent-mcp-stdio.mjs');

/** One authenticated stream owns the entire turn. Losing it never permits a replacement client. */
export async function withAgentMcp<T>(extensions: AgentExtensions, run: (server: ServerConfig) => Promise<T>): Promise<T> {
  const { signal } = extensions;
  signal.throwIfAborted();
  await access(helper);
  const peers = new Set<Socket>();
  let owner: Socket | undefined;
  let revoked = false;
  let listed = false;
  const discovery = new AbortController();
  async function waitForTools(cancel: AbortSignal) {
    if (!listed && !revoked) {
      const stop = AbortSignal.any([discovery.signal, cancel, AbortSignal.timeout(10_000)]);
      if (!stop.aborted) await new Promise<void>(resolve => stop.addEventListener('abort', () => resolve(), { once: true }));
    }
    cancel.throwIfAborted();
    signal.throwIfAborted();
    if (!listed || revoked) throw new Error('MCP tools unavailable');
  }
  let remaining = 16 * 1024 * 1024;
  const protocol = mcpProtocol(extensions, response => {
    if (!owner || revoked || signal.aborted) return;
    const line = JSON.stringify(response) + '\n';
    const size = Buffer.byteLength(line);
    remaining -= size;
    if (remaining < 0 || size + owner.writableLength > 2 * 1024 * 1024) return revoke();
    owner.write(line);
  }, () => {
    listed = true;
    discovery.abort();
  });
  const key = randomBytes(32).toString('hex');
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    if (owner || revoked || peers.size >= 8) return socket.destroy();
    peers.add(socket);
    const deadline = setTimeout(() => socket.destroy(), 5000);
    const disconnect = () => {
      clearTimeout(deadline);
      if (socket === owner) revoke();
      peers.delete(socket);
    };
    socket.once('close', disconnect);
    socket.once('end', disconnect);
    socket.setEncoding('utf8');
    let pending = '';
    socket.on('data', (chunk: string) => {
      if (revoked || signal.aborted || socket.destroyed) return;
      if (!owner) {
        pending += chunk;
        if (pending.length < 130) return;
        if (!/^[a-f0-9]{64}:[a-f0-9]{64}\n$/.test(pending)) return socket.destroy();
        const nonce = pending.slice(0, 64);
        const proof = (role: string) => createHmac('sha256', key).update(`${role}:${nonce}`).digest('hex');
        if (!timingSafeEqual(Buffer.from(pending.slice(65, 129)), Buffer.from(proof('client')))) return socket.destroy();
        clearTimeout(deadline);
        owner = socket;
        pending = '';
        for (const other of peers) if (other !== owner) other.destroy();
        server.close();
        socket.write(`${proof('host')}\n`);
        return;
      }
      if (socket !== owner) return socket.destroy();
      remaining -= Buffer.byteLength(chunk);
      if (remaining < 0) return revoke();
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      if (Buffer.byteLength(pending) > 256 * 1024) return revoke();
      for (const line of lines) {
        if (revoked || Buffer.byteLength(line) > 256 * 1024) return revoke();
        if (line.trim()) protocol.receive(line);
      }
    });
  });

  function revoke() {
    if (revoked) return;
    revoked = true;
    discovery.abort();
    protocol.close();
    for (const peer of peers) peer.destroy();
    if (server.listening) server.close();
  }

  // Keep sun_path below macOS's 104-byte limit even with long per-user temp roots.
  const root = tmpdir();
  const dir = process.platform === 'win32' ? undefined : await mkdtemp(path.join(Buffer.byteLength(root) < 80 ? root : '/tmp', 'yuri-mcp-'));
  const endpoint = dir ? path.join(dir, 's') : `\\\\.\\pipe\\yuri-mcp-${randomBytes(24).toString('hex')}`;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: endpoint }, () => {
        server.off('error', reject);
        server.on('error', revoke);
        resolve();
      });
    });
    signal.throwIfAborted();
    signal.addEventListener('abort', revoke, { once: true });
    const env: Record<string, string> = { YURI_MCP_ENDPOINT: endpoint, YURI_MCP_KEY: key };
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    const value = await run({ name: 'yuri', command: process.execPath, args: [helper], env, waitForTools });
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', revoke);
    revoke();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
