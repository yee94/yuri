// Bun FFI parity check against the JS relay/search implementations.
// Run after `cargo build --release`: bun packages/gateway-native/scripts/cross-compat.mjs
import { CString, dlopen, FFIType, ptr, suffix, toArrayBuffer } from 'bun:ffi';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createImageFingerprintReader } from '../../web/server/lib/fs/image-fingerprint.js';
import { createFsSearchRuntime } from '../../web/server/lib/fs/search.js';
import * as e2ee from '../../web/server/lib/relay/e2ee.js';
import * as codec from '../../web/server/lib/relay/tunnel-codec.js';

const { pointer, cstring, u8, u32, usize } = {
  pointer: FFIType.ptr,
  cstring: FFIType.cstring,
  u8: FFIType.u8,
  u32: FFIType.u32,
  usize: FFIType.u64,
};
const library = path.join(import.meta.dir, '..', 'target', 'release', `libyuri_gateway_native.${suffix}`);
const { symbols } = dlopen(library, {
  yuri_native_version: { args: [], returns: pointer },
  yuri_native_free_string: { args: [pointer], returns: FFIType.void },
  yuri_native_free_bytes: { args: [pointer, usize], returns: FFIType.void },
  yuri_relay_generate_keypair: { args: [], returns: pointer },
  yuri_relay_derive_keys: { args: [cstring, cstring, cstring], returns: pointer },
  yuri_relay_encrypt_frame: { args: [pointer, usize, pointer, usize, pointer, usize, pointer], returns: pointer },
  yuri_relay_decrypt_frame: { args: [pointer, usize, pointer, usize, pointer], returns: pointer },
  yuri_tunnel_encode_frame: { args: [u8, u32, u8, pointer, usize, pointer], returns: pointer },
  yuri_tunnel_decode_frame: { args: [pointer, usize], returns: pointer },
  yuri_fs_find: { args: [cstring], returns: pointer },
  yuri_fs_stat_fast: { args: [cstring], returns: pointer },
});

const encoder = new TextEncoder();
const cString = (value) => encoder.encode(`${value}\0`);
// bun:ffi cannot take the address of an empty typed array; the ABI accepts NULL for length 0.
const bytesArgs = (bytes) => [bytes.length ? ptr(bytes) : null, bytes.length];

const takeString = (address) => {
  assert.ok(address, 'native returned NULL string');
  const value = new CString(address).toString();
  symbols.yuri_native_free_string(address);
  return value;
};
const takeJson = (address) => JSON.parse(takeString(address));

const takeBytes = (call) => {
  const length = new BigUint64Array(1);
  const address = call(ptr(length));
  if (!address) return null;
  const size = Number(length[0]);
  const copy = size ? new Uint8Array(toArrayBuffer(address, 0, size)).slice() : new Uint8Array(0);
  symbols.yuri_native_free_bytes(address, size);
  return copy;
};
const nativeEncrypt = (key, iv, plaintext) =>
  takeBytes((out) => symbols.yuri_relay_encrypt_frame(...bytesArgs(key), ...bytesArgs(iv), ...bytesArgs(plaintext), out));
const nativeDecrypt = (key, frame) =>
  takeBytes((out) => symbols.yuri_relay_decrypt_frame(...bytesArgs(key), ...bytesArgs(frame), out));

const randomBytes = (length) => {
  const out = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += 65536) {
    crypto.getRandomValues(out.subarray(offset, offset + 65536));
  }
  return out;
};

let checks = 0;
const check = (actual, expected, message) => {
  assert.deepStrictEqual(actual, expected, message);
  checks += 1;
};

// --- E2EE: both key origins (JS and Rust), both directions ----------------

const jsPair = async () => {
  const pair = await e2ee.generateEcdhKeyPair();
  return {
    publicJwk: await e2ee.exportPublicKeyJwk(pair.publicKey),
    privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
  };
};
const rustPair = async () => takeJson(symbols.yuri_relay_generate_keypair());

const jsDerive = async (own, peer, nonce) =>
  e2ee.deriveSessionKeys(
    await e2ee.importEcdhPrivateKey(own.privateJwk),
    await e2ee.importEcdhPublicKey(peer.publicJwk),
    nonce,
  );
const rustDerive = (own, peer, nonce) => {
  const keys = takeJson(
    symbols.yuri_relay_derive_keys(
      cString(JSON.stringify(own.privateJwk)),
      cString(JSON.stringify(peer.publicJwk)),
      cString(e2ee.bytesToBase64Url(nonce)),
    ),
  );
  assert.ok(!keys.error, keys.error);
  return {
    clientToHost: new Uint8Array(Buffer.from(keys.clientToHostB64, 'base64')),
    hostToClient: new Uint8Array(Buffer.from(keys.hostToClientB64, 'base64')),
  };
};

const sizes = [0, 1, 15, 16, 17, 1000, e2ee.MAX_PLAINTEXT_FRAME_BYTES];
const origins = [jsPair, rustPair];

for (let round = 0; round < 12; round += 1) {
  const host = await origins[round % 2]();
  const client = await origins[(round >> 1) % 2]();
  const nonce = e2ee.generateHandshakeNonce();
  // Host side derives in JS, client side in Rust, and the reverse.
  const [jsOwner, jsPeer] = round % 4 < 2 ? [host, client] : [client, host];
  const js = await jsDerive(jsOwner, jsPeer, nonce);
  const rust = rustDerive(jsPeer, jsOwner, nonce);

  for (const direction of ['clientToHost', 'hostToClient']) {
    const jsEncryptor = e2ee.createFrameEncryptor(js[direction]);
    const jsDecryptor = e2ee.createFrameDecryptor(js[direction]);
    let counter = 0;
    for (const size of sizes) {
      const message = randomBytes(size);

      const fromJs = await jsEncryptor.encrypt(message);
      check(nativeDecrypt(rust[direction], fromJs), message, `JS -> Rust ${direction} ${size}`);
      // Same key + IV + plaintext must give identical bytes.
      check(nativeEncrypt(rust[direction], fromJs.slice(1, 13), message), fromJs, `identical bytes ${size}`);

      counter += 1;
      const iv = new Uint8Array(12);
      iv.set(randomBytes(4));
      new DataView(iv.buffer).setBigUint64(4, BigInt(counter));
      const fromRust = nativeEncrypt(rust[direction], iv, message);
      check(await jsDecryptor.decrypt(fromRust), message, `Rust -> JS ${direction} ${size}`);

      const tampered = fromRust.slice();
      tampered[tampered.length - 1] ^= 1;
      check(nativeDecrypt(rust[direction], tampered), null, 'tampered frame rejected');
    }
  }
}
check(nativeEncrypt(randomBytes(32), randomBytes(12), randomBytes(65537)), null, 'oversized plaintext rejected');

// --- Tunnel codec ---------------------------------------------------------

for (const frameType of Object.values(codec.TunnelFrameType)) {
  for (const [streamId, size, more] of [[0, 0, false], [1, 7, true], [0xffffffff, codec.MAX_TUNNEL_PAYLOAD_BYTES, false]]) {
    const payload = randomBytes(size);
    const expected = codec.encodeTunnelFrame(frameType, streamId, payload, more);
    const actual = takeBytes((out) =>
      symbols.yuri_tunnel_encode_frame(frameType, streamId, more ? 1 : 0, ...bytesArgs(payload), out));
    check(actual, expected, `encode type ${frameType}`);
    check(
      takeJson(symbols.yuri_tunnel_decode_frame(...bytesArgs(expected))),
      { frameType, streamId, hasMoreFragments: more, payloadB64: Buffer.from(payload).toString('base64') },
      `decode type ${frameType}`,
    );
  }
}

// --- Filename search and fingerprint --------------------------------------

const temp = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'yuri-native-parity-'));
try {
  const names = [
    'a', 'B/a', 'b2/a', 'a_b.ts', 'a-b.ts', 'a.b.ts', 'ab.TS', 'Ab.ts2', 'src/server/index.js',
    'src/Server.md', 's_e_r_v.md', 'node_modules/x.js', 'dist/y.js', '.hidden/z', '.env', 'logs/l',
    'ignored.log', 'sub/kept.log', 'sub/.gitignore', 'out/artifact', 'deep/er/est/File Name.txt', '中文/文件.md',
  ];
  for (const name of names) {
    await fsPromises.mkdir(path.dirname(path.join(temp, name)), { recursive: true });
    await fsPromises.writeFile(path.join(temp, name), name === 'sub/.gitignore' ? '!kept.log\n' : name);
  }
  await fsPromises.writeFile(path.join(temp, '.gitignore'), '*.log\n/out/\n');
  await new Promise((resolve, reject) => {
    spawn('git', ['init', '-q'], { cwd: temp }).on('close', (code) => (code ? reject(new Error('git init')) : resolve()));
  });

  // The legacy server runs on Node, whose readdir is byte-ordered; Bun's is not.
  const nodeOrderedFs = {
    readdir: async (...args) =>
      (await fsPromises.readdir(...args)).sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name))),
  };
  const { searchFilesystemFiles } = createFsSearchRuntime({
    fsPromises: nodeOrderedFs, path, spawn, resolveGitBinaryForSpawn: () => 'git',
  });
  for (const query of ['', 'a', 'ab', 'ts', 'serv', 'S R', 'file name', '文', 'log', 'zzz']) {
    for (const [includeHidden, respectGitignore] of [[false, true], [true, true], [false, false]]) {
      const options = { limit: 50, query, includeHidden, respectGitignore };
      const expected = await searchFilesystemFiles(temp, options);
      const { files } = takeJson(symbols.yuri_fs_find(cString(JSON.stringify({ root: temp, ...options }))));
      check(
        files.map(({ name, path: filePath, relativePath, extension }) => ({ name, path: filePath, relativePath, extension })),
        expected,
        `find ${JSON.stringify(options)}`,
      );
    }
  }

  const big = path.join(temp, 'big.bin');
  await fsPromises.writeFile(big, randomBytes(700 * 1024));
  const stat = takeJson(symbols.yuri_fs_stat_fast(cString(big)));
  const sha256 = await createImageFingerprintReader(fsPromises)(big);
  check(stat.fingerprint.sha256, sha256, 'fingerprint matches image-fingerprint.js');
  check(stat.fingerprint.sha256, createHash('sha256').update(await fsPromises.readFile(big)).digest('hex'));
  check(stat.fingerprint.mtimeMs, (await fsPromises.stat(big)).mtimeMs, 'mtimeMs matches fs.stat');
} finally {
  await fsPromises.rm(temp, { recursive: true, force: true });
}

console.log(`cross-compat OK: native ${takeString(symbols.yuri_native_version())}, ${checks} checks passed`);
