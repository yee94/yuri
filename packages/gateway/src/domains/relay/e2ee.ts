/**
 * Layer 2: responder handshake and stateful frame encryption over `NativeEngine`.
 * MUST stay byte-compatible with packages/web/server/lib/relay/e2ee.js and the UI client.
 */
import crypto from 'node:crypto';
import { Effect } from 'effect';
import type { NativeEngineService } from '../../core/native-engine.ts';

const PROTOCOL_VERSION = 1;
const HEADER_BYTES = 13;
const GCM_TAG_BYTES = 16;
const IV_PREFIX_BYTES = 4;
export const RelayCloseCode = { RekeyMismatch: 1008, ChannelFailure: 1011 } as const;

export interface FrameEncryptor {
  readonly encrypt: (plaintext: Uint8Array) => Promise<Uint8Array>;
}

export interface FrameDecryptor {
  readonly decrypt: (frame: Uint8Array) => Promise<Uint8Array>;
}

export function createFrameEncryptor(engine: NativeEngineService, key: Uint8Array): FrameEncryptor {
  const prefix = crypto.randomBytes(IV_PREFIX_BYTES);
  let counter = 0n;
  return {
    encrypt(plaintext) {
      const iv = Buffer.alloc(12);
      prefix.copy(iv, 0);
      iv.writeBigUInt64BE(++counter, IV_PREFIX_BYTES);
      return Effect.runPromise(engine.encryptRelayFrame(key, iv, plaintext));
    },
  };
}

/**
 * Counters must strictly increase: the relay WebSocket preserves order, so a regression means replay
 * or tampering. The first failure poisons the direction permanently.
 */
export function createFrameDecryptor(engine: NativeEngineService, key: Uint8Array): FrameDecryptor {
  let last = 0n;
  let failed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const decryptNext = async (frame: Uint8Array) => {
    if (failed) throw new Error('relay channel already failed');
    try {
      if (frame.length < HEADER_BYTES + GCM_TAG_BYTES) throw new Error('encrypted frame too short');
      const counter = Buffer.from(frame.subarray(1 + IV_PREFIX_BYTES, HEADER_BYTES)).readBigUInt64BE(0);
      if (counter <= last) throw new Error('frame counter regression');
      const plaintext = await Effect.runPromise(engine.decryptRelayFrame(key, frame));
      last = counter;
      return plaintext;
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  return {
    decrypt(frame) {
      const result = queue.then(() => decryptNext(frame));
      queue = result.catch(() => {});
      return result;
    },
  };
}

export type HandshakeAction =
  | { readonly type: 'ignore' }
  | { readonly type: 'send-text'; readonly text: string }
  | { readonly type: 'fail'; readonly closeCode: number; readonly reason: string }
  | {
      readonly type: 'established';
      readonly batch: boolean;
      readonly replyText: string;
      readonly encryptor: FrameEncryptor;
      readonly decryptor: FrameDecryptor;
    };

/**
 * A repeated identical `hello` re-sends `ready`; a different key or nonce is a rekey attack; plaintext
 * after `ready` fails the channel.
 */
export function createHostHandshake(engine: NativeEngineService, hostPrivateJwk: JsonWebKey, options: { batch?: boolean } = {}) {
  let accepted: string | null = null;
  let readyText = '';
  const fail = (reason: string, closeCode: number = RelayCloseCode.ChannelFailure): HandshakeAction => ({ type: 'fail', closeCode, reason });

  return {
    async handleText(raw: string): Promise<HandshakeAction> {
      let hello: { t?: unknown; v?: unknown; nonce?: unknown; batch?: unknown; clientPubJwk?: JsonWebKey } | null = null;
      try {
        hello = JSON.parse(raw);
      } catch {
        hello = null;
      }
      if (hello?.t !== 'hello' || hello.v !== PROTOCOL_VERSION || typeof hello.nonce !== 'string' || !hello.clientPubJwk) {
        return accepted === null ? { type: 'ignore' } : fail('plaintext frame on established channel');
      }
      const { kty, crv, x, y } = hello.clientPubJwk;
      // The nonce feeds key derivation, so it is part of the identity of an accepted handshake.
      const fingerprint = JSON.stringify({ crv, kty, x, y, nonce: hello.nonce });
      if (accepted !== null) {
        return fingerprint === accepted
          ? { type: 'send-text', text: readyText }
          : fail('rekey mismatch', RelayCloseCode.RekeyMismatch);
      }
      if (kty !== 'EC' || crv !== 'P-256' || typeof x !== 'string' || typeof y !== 'string') return fail('malformed hello');
      if (!/^[A-Za-z0-9_-]+$/.test(hello.nonce)) return fail('malformed hello');
      let keys;
      try {
        const nonce = new Uint8Array(Buffer.from(hello.nonce, 'base64url'));
        keys = await Effect.runPromise(engine.deriveRelayKeys(hostPrivateJwk, { kty, crv, x, y }, nonce));
      } catch {
        return fail('key derivation failed');
      }
      const batch = options.batch !== false && hello.batch === true;
      accepted = fingerprint;
      readyText = JSON.stringify({ t: 'ready', v: PROTOCOL_VERSION, ...(batch ? { batch: true } : {}) });
      return {
        type: 'established',
        batch,
        replyText: readyText,
        encryptor: createFrameEncryptor(engine, keys.hostToClient),
        decryptor: createFrameDecryptor(engine, keys.clientToHost),
      };
    },
  };
}
