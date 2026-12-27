// This file is copied verbatim into dist-gateway. Keep it standalone for private CLI environments.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { connect } from 'node:net';

const endpoint = process.env.YURI_MCP_ENDPOINT;
const key = process.env.YURI_MCP_KEY;
delete process.env.YURI_MCP_ENDPOINT;
delete process.env.YURI_MCP_KEY;
const fail = () => process.exit(1);
if (!endpoint || !/^[a-f0-9]{64}$/.test(key ?? '')) fail();
const socket = connect({ path: endpoint });
socket.on('error', fail);
process.stdin.on('error', fail);
process.stdout.on('error', fail);
const deadline = setTimeout(fail, 5000);
const nonce = randomBytes(32).toString('hex');
const proof = (role) => createHmac('sha256', key).update(`${role}:${nonce}`).digest('hex');
socket.once('connect', () => socket.write(`${nonce}:${proof('client')}\n`));
let response = '';
function authenticate(chunk) {
  response += chunk.toString('latin1');
  if (response.length < 65) return;
  if (response.length !== 65 || !timingSafeEqual(Buffer.from(response, 'latin1'), Buffer.from(`${proof('host')}\n`))) fail();
  clearTimeout(deadline);
  socket.off('data', authenticate);
  socket.pipe(process.stdout, { end: false });
  process.stdin.pipe(socket);
}
socket.on('data', authenticate);
socket.once('close', () => {
  if (response.length !== 65) fail();
  process.stdin.destroy();
  process.stdout.end(() => process.exit(0));
});
