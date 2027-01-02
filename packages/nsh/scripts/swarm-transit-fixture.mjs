// YR01 real SDK peers. No compatibility link and no listener on the serving endpoint.
import { createServer } from 'node:net';

export const hops = Number(process.env.YURI_TANDEM_TEST_HOPS ?? 0);
if (![0, 1, 2].includes(hops)) throw new Error('Expected 0, 1 or 2 relay hops');
const failFirst = process.env.YURI_TANDEM_TEST_FAIL_FIRST === '1';
if (failFirst && !hops) throw new Error('A transit hop is required for fault injection');
const operators = {};
export const transitDirectory = hops ? {
  link: false,
  relayOperators: operators,
  allowRelayEdge: (a, b) => {
    if (failFirst && a.instanceId === 'R0') return b.instanceId === (hops === 1 ? 'gateway-host-a' : 'R2');
    if (a.instanceId === `R${hops}`) return b.instanceId === 'gateway-host-a';
    if (a.instanceId === 'R1') return b.instanceId === 'R2';
    return b.instanceId === 'R1' || (failFirst && b.instanceId === 'R0');
  },
} : {};

export async function joinRelays(Tandem, host, authority, store, nativeLibPath, epoch) {
  const nodes = [];
  let broken, attempts = 0;
  for (let i = failFirst ? 0 : 1; i <= hops; i++) {
    const relay = await Tandem.open('yuri', {
      instanceId: `R${i}`, directoryUrl: authority.directoryUrl, issuerId: authority.issuerId,
      interfaceWatchIntervalMs: 0, nativeLibPath,
    }, store(), {});
    nodes.push(relay);
    const requestId = `join-R${i}`;
    await relay.account.signIn({ requestId, accountId: host.self.accountId, networkId: host.self.networkId });
    await host.account.approve({ requestId: `approve-R${i}`, joinRequestId: requestId, expectedEpoch: epoch++ });
    await relay.account.claimDecision(requestId);
    if (!relay.relayStatus().available) throw new Error(`R${i} unavailable: ${relay.relayStatus().reason}`);
    if (i === 0) {
      // The directory signs this real first candidate. Drop its connection before ready.
      const address = relay.getDirectEndpoints().find(ep => ep.path === 'lan' || ep.path === 'ipv6').address;
      const host = address.slice(0, address.lastIndexOf(':'));
      broken = createServer(socket => {
        socket.on('error', () => socket.destroy());
        socket.once('data', () => { attempts++; socket.end(); });
      });
      await new Promise((resolve, reject) => broken.once('error', reject).listen(0, host.replace(/^\[|\]$/g, ''), resolve));
      operators[relay.self.deviceId] = `${host}:${broken.address().port}`;
    }
  }
  return {
    epoch,
    verify(paths) {
      if (!hops) return;
      const bytes = nodes.map(n => n.relayStatus().wireBytesTx);
      if (failFirst) {
        if (attempts !== 2 || bytes.shift() !== 0) throw new Error(`YR01 expected one failed admission per open, got ${attempts}`);
        console.log(`YR01 failed first admissions=${attempts}, first candidate business bytes=0`);
      }
      if (paths.join(',') !== `relay/${hops},relay/${hops}` || bytes.some(n => !(n > 0))) throw new Error(`YR01 wrong path ${paths}, bytes ${bytes}`);
      console.log(`YR01/YR12 link=false hops=${hops} requests=1 resumed SSE=1 forwarded bytes=${bytes}`);
    },
    async close() { broken?.close(); await Promise.all(nodes.map(n => n.close())); },
  };
}
