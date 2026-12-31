import { createRequire } from 'node:module';
import { createTsFallbackEngine } from '../../gateway/src/core/native-engine.ts';
import { createHostHandshake } from '../../gateway/src/test/legacy-relay/e2ee.ts';

// Exercise the same gateway codec for both Swift transport fixtures, without the FFI binary.
const { Effect } = createRequire(new URL('../../gateway/package.json', import.meta.url))('effect');
export const engine = createTsFallbackEngine();
export const generateKeys = () => Effect.runPromise(engine.generateRelayKeyPair());
export const handshake = keys => createHostHandshake(engine, keys.privateJwk, { batch: false });
export const encodeTunnelFrame = (type, id, bytes) => Effect.runSync(engine.encodeTunnelFrame(type, id, bytes));
export const decodeTunnelFrame = frame => Effect.runSync(engine.decodeTunnelFrame(frame));
