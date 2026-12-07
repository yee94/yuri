#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { WebSocket } from 'ws';

import { createRelayCore } from '../../relay-server/src/core.js';
import {
  LEGACY_RELAY_ROOT,
  PACKAGE_ROOT,
  allocateFreePort,
  buildWsRoute,
  createIdentity,
  resolveNativeBinary,
  resolveWasmPath,
  wait,
} from '../tests/helpers.mjs';

const REPORT_PATH = path.resolve(PACKAGE_ROOT, 'BENCHMARK.md');
const LEGACY_RELAY_BIN = path.resolve(LEGACY_RELAY_ROOT, 'bin/yuri-relay.js');

const args = process.argv.slice(2);
const WRITE_REPORT = args.includes('--write-report');
const JSON_OUTPUT = args.includes('--json');
const QUICK = args.includes('--quick');
const onlyIdx = args.indexOf('--only');
const ONLY_SUITES = onlyIdx !== -1 && args[onlyIdx + 1]
  ? new Set(args[onlyIdx + 1].split(',').map((s) => s.trim()).filter(Boolean))
  : null;

const shouldRun = (name) => !ONLY_SUITES || ONLY_SUITES.has(name);

const nsToMs = (ns) => Number(ns) / 1e6;

const stats = (samples) => {
  if (!samples.length) return { count: 0, min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: sorted[0],
    mean: sum / sorted.length,
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: sorted[sorted.length - 1],
  };
};

const fmt = (value, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : 'N/A');

const sampleRssKiB = (pid) => {
  if (!pid) return null;
  try {
    const out = execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const kib = Number.parseInt(out, 10);
    return Number.isFinite(kib) && kib > 0 ? kib : null;
  } catch {
    return null;
  }
};

const sampleRssMiB = (pid) => {
  const kib = sampleRssKiB(pid);
  return kib === null ? null : kib / 1024;
};

const directorySizeBytes = (dirPath) => {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) total += directorySizeBytes(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
};

const fileSizeBytes = (filePath) => {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return fs.statSync(filePath).size;
};

const httpReadyz = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/readyz', timeout: 500 }, (res) => {
    res.resume();
    resolve(res.statusCode === 200);
  });
  req.on('error', () => resolve(false));
  req.on('timeout', () => {
    req.destroy();
    resolve(false);
  });
});

const stripRelayEnv = () => {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith('YURI_RELAY_SERVER_') || key.startsWith('YURI_PUSH_RELAY_')) {
      delete clean[key];
    }
  }
  return clean;
};

const BENCH_LIMITS_ENV = {
  YURI_RELAY_SERVER_MAX_HOSTS: '2000',
  YURI_RELAY_SERVER_MAX_SOCKETS: '4096',
  YURI_RELAY_SERVER_MAX_CONNECTIONS: '2000',
  YURI_RELAY_SERVER_MAX_CLIENTS_PER_HOST: '500',
  YURI_RELAY_SERVER_MAX_CLIENTS_PER_IP: '500',
  YURI_RELAY_SERVER_MAX_PENDING_CLIENTS: '500',
  YURI_RELAY_SERVER_MAX_RAW_SOCKETS: '4096',
  YURI_RELAY_SERVER_MAX_RAW_SOCKETS_PER_IP: '1024',
  YURI_RELAY_SERVER_MAX_ADMISSIONS_PER_IP: '50000',
  YURI_RELAY_SERVER_MAX_HOST_CONTROL_ADMISSIONS_PER_IP: '50000',
  YURI_RELAY_SERVER_MAX_HOST_CONTROL_ADMISSIONS_PER_SERVER: '50000',
  YURI_RELAY_SERVER_MAX_ADMISSION_ENTRIES: '50000',
  YURI_RELAY_SERVER_MAX_REPLAY_ENTRIES: '50000',
  YURI_RELAY_SERVER_MAX_GLOBAL_QUEUED_BYTES: String(64 * 1024 * 1024),
  YURI_RELAY_SERVER_MAX_QUEUED_BYTES_PER_CONNECTION: String(4 * 1024 * 1024),
};

const spawnRelayTarget = async (target, extraEnv = {}) => {
  const port = await allocateFreePort();
  const cmd = target.kind === 'node' ? process.execPath : target.binary;
  const cmdArgs = target.kind === 'node'
    ? [target.script, '--host', '127.0.0.1', '--port', String(port), '--quiet']
    : ['--host', '127.0.0.1', '--port', String(port), '--quiet'];

  const env = { ...stripRelayEnv(), ...extraEnv };
  const startNs = process.hrtime.bigint();
  const child = spawn(cmd, cmdArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  let exited = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.resume();

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });

  const stop = async () => {
    if (exited) return;
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const done = await Promise.race([exitPromise.then(() => true), wait(3_000).then(() => false)]);
    if (!done && !exited) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await Promise.race([exitPromise, wait(2_000)]);
    }
  };

  const deadline = Date.now() + 15_000;
  let readyNs = null;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`${target.label} exited early before /readyz.\nstderr: ${stderr}`);
    }
    if (await httpReadyz(port)) {
      readyNs = process.hrtime.bigint();
      break;
    }
    await wait(2);
  }

  if (readyNs === null) {
    await stop();
    throw new Error(`${target.label} timed out waiting for /readyz.\nstderr: ${stderr}`);
  }

  return {
    child,
    pid: child.pid,
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    coldStartMs: nsToMs(readyNs - startNs),
    stop,
  };
};

const openBenchWs = (url, { buffered = true } = {}) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url, { perMessageDeflate: false });
  ws.messages = [];
  ws.waiters = [];
  if (buffered) {
    ws.on('message', (data, isBinary) => {
      const item = [Buffer.from(data), Boolean(isBinary)];
      const waiter = ws.waiters.shift();
      if (waiter) waiter(item);
      else ws.messages.push(item);
    });
  }
  ws.on('error', () => {});
  const timer = setTimeout(() => {
    ws.terminate();
    reject(new Error(`WebSocket open timed out: ${url}`));
  }, 10_000);
  const onCloseBeforeOpen = (code) => {
    clearTimeout(timer);
    reject(new Error(`WebSocket closed before open (code=${code})`));
  };
  ws.once('open', () => {
    clearTimeout(timer);
    ws.off('close', onCloseBeforeOpen);
    resolve(ws);
  });
  ws.once('close', onCloseBeforeOpen);
});

const nextWsMessage = (ws, timeoutMs = 10_000) => {
  if (ws.messages.length > 0) return Promise.resolve(ws.messages.shift());
  return new Promise((resolve, reject) => {
    const onClose = (code) => {
      clearTimeout(timer);
      const idx = ws.waiters.indexOf(wrapped);
      if (idx !== -1) ws.waiters.splice(idx, 1);
      reject(new Error(`WebSocket closed (code=${code}) while waiting for message`));
    };
    const timer = setTimeout(() => {
      ws.off('close', onClose);
      const idx = ws.waiters.indexOf(wrapped);
      if (idx !== -1) ws.waiters.splice(idx, 1);
      reject(new Error('WebSocket message timed out'));
    }, timeoutMs);
    const wrapped = (item) => {
      clearTimeout(timer);
      ws.off('close', onClose);
      resolve(item);
    };
    ws.waiters.push(wrapped);
    ws.once('close', onClose);
  });
};

const openPairedTunnel = async (wsUrl, host, control, { bufferClient = true, bufferData = true } = {}) => {
  const client = await openBenchWs(buildWsRoute(wsUrl, host.params('client')), { buffered: bufferClient });
  const [connBuf] = await nextWsMessage(control);
  const { connectionId } = JSON.parse(connBuf.toString('utf8'));
  const data = await openBenchWs(buildWsRoute(wsUrl, host.params('host-data', connectionId)), { buffered: bufferData });
  return { client, data, connectionId };
};

const closeSockets = (sockets) => {
  for (const ws of sockets) {
    try { ws.terminate(); } catch { /* ignore */ }
  }
};

// --- Rust WASM Core direct loader (for C vs D control-plane benchmark) ---

const loadRustWasmCoreAdapter = async (wasmPath) => {
  if (!wasmPath || !fs.existsSync(wasmPath)) return null;
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmModule = new WebAssembly.Module(wasmBytes);

  // Strategy 1: Use shared createWasmEngine exported by worker/src/index.ts (if present)
  const workerEntry = path.resolve(PACKAGE_ROOT, 'worker/src/index.ts');
  if (fs.existsSync(workerEntry)) {
    try {
      const workerMod = await import(workerEntry);
      if (typeof workerMod.createWasmEngine === 'function') {
        const engine = workerMod.createWasmEngine(wasmModule, {
          path: '/ws',
          limits: {
            maxHosts: 2000,
            maxSockets: 4096,
            maxAdmissionsPerIp: 50_000,
            maxHostControlAdmissionsPerIp: 50_000,
            maxHostControlAdmissionsPerServer: 50_000,
            maxAdmissionEntries: 50_000,
            maxReplayEntries: 50_000,
          },
        });
        if (typeof engine.admitConnection === 'function') {
          return {
            source: 'worker/src/index.ts#createWasmEngine.admitConnection',
            admit(urlPath, ip, nowMs) {
              return engine.admitConnection(urlPath, ip, nowMs);
            },
            destroy() {
              engine.destroy?.();
            },
          };
        }
        if (typeof engine.admit === 'function') {
          return {
            source: 'worker/src/index.ts#createWasmEngine.admit',
            admit(urlPath, ip, nowMs) {
              return engine.admit(urlPath, ip, nowMs);
            },
            destroy() {
              engine.destroy?.();
            },
          };
        }
        if (typeof engine.call === 'function') {
          return {
            source: 'worker/src/index.ts#createWasmEngine.call',
            admit(urlPath, ip, nowMs) {
              return engine.call({ op: 'admit', url: urlPath, ip, nowMs });
            },
            destroy() {
              engine.destroy?.();
            },
          };
        }
        engine.destroy?.();
      }
    } catch {
      // Fallback to direct C-ABI invocation below
    }
  }

  // Strategy 2: Direct C-ABI invocation matching docs/specs/yuri-relay-native.md §3.3
  const instance = new WebAssembly.Instance(wasmModule, {});
  const exports = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const writeUtf8 = (str) => {
    const bytes = encoder.encode(str);
    const ptr = exports.alloc(bytes.length);
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  };

  const configJson = JSON.stringify({
    path: '/ws',
    limits: {
      maxHosts: 2000,
      maxSockets: 4096,
      maxAdmissionsPerIp: 50_000,
      maxHostControlAdmissionsPerIp: 50_000,
      maxHostControlAdmissionsPerServer: 50_000,
      maxAdmissionEntries: 50_000,
      maxReplayEntries: 50_000,
    },
  });
  const cfgBuf = writeUtf8(configJson);
  const handle = exports.relay_create(cfgBuf.ptr, cfgBuf.len);
  exports.dealloc(cfgBuf.ptr, cfgBuf.len);
  if (!handle) {
    throw new Error('relay_create returned invalid handle 0');
  }

  const callJson = (payload) => {
    const reqBuf = writeUtf8(JSON.stringify(payload));
    const packed = BigInt(exports.relay_call(handle, reqBuf.ptr, reqBuf.len));
    exports.dealloc(reqBuf.ptr, reqBuf.len);
    const resPtr = Number(packed >> 32n);
    const resLen = Number(packed & 0xffffffffn);
    const text = decoder.decode(new Uint8Array(exports.memory.buffer, resPtr, resLen));
    exports.dealloc(resPtr, resLen);
    return JSON.parse(text);
  };

  // Probe exact op name supported by relay-wasm C-ABI
  const probeHost = createIdentity();
  const probeUrl = `/ws?${new URLSearchParams(probeHost.params('host-control')).toString()}`;
  const nowMs = Date.now();
  let admitOp = 'admit';
  for (const candidate of ['admit', 'admit_connection', 'admitConnection']) {
    try {
      const res = callJson({ op: candidate, url: probeUrl, ip: '198.51.100.1', nowMs });
      if (res && !res.error) {
        admitOp = candidate;
        break;
      }
    } catch {
      // try next candidate
    }
  }

  return {
    source: `direct-wasm-c-abi(${admitOp})`,
    admit(urlPath, ip, now) {
      return callJson({ op: admitOp, url: urlPath, ip, nowMs: now });
    },
    destroy() {
      exports.relay_destroy(handle);
    },
  };
};

// --- Benchmark Suites ---

const benchColdStart = async (target, iterations) => {
  // 1 warmup run to normalize OS page cache
  const warmup = await spawnRelayTarget(target);
  await warmup.stop();

  const samples = [];
  for (let i = 0; i < iterations; i += 1) {
    const proc = await spawnRelayTarget(target);
    samples.push(proc.coldStartMs);
    await proc.stop();
  }
  return stats(samples);
};

const benchIdleRss = async (target) => {
  const proc = await spawnRelayTarget(target);
  try {
    await wait(400);
    const readings = [];
    for (let i = 0; i < 3; i += 1) {
      const rss = sampleRssMiB(proc.pid);
      if (rss !== null) readings.push(rss);
      await wait(100);
    }
    return stats(readings).p50;
  } finally {
    await proc.stop();
  }
};

const prebuildSignedControlRequests = (count) => {
  const items = [];
  for (let i = 0; i < count; i += 1) {
    const host = createIdentity();
    const params = host.params('host-control');
    items.push({
      host,
      queryPath: `/ws?${new URLSearchParams(params).toString()}`,
    });
  }
  return items;
};

const benchProcessHandshakeQps = async (target, totalRequests, concurrency = 20) => {
  const warmupItems = prebuildSignedControlRequests(20);
  const items = prebuildSignedControlRequests(totalRequests);
  const proc = await spawnRelayTarget(target, BENCH_LIMITS_ENV);

  const runOne = async (item) => {
    const t0 = process.hrtime.bigint();
    const ws = await openBenchWs(`${proc.wsUrl.replace(/\/ws$/, '')}${item.queryPath}`);
    const [msgBuf] = await nextWsMessage(ws);
    const t1 = process.hrtime.bigint();
    const parsed = JSON.parse(msgBuf.toString('utf8'));
    if (parsed.type !== 'sync') {
      throw new Error(`Expected sync frame, got ${msgBuf.toString('utf8')}`);
    }
    ws.terminate();
    return nsToMs(t1 - t0);
  };

  try {
    // Warmup
    for (const item of warmupItems) {
      await runOne(item);
    }

    const latencies = new Array(items.length);
    let cursor = 0;
    const startNs = process.hrtime.bigint();

    const worker = async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= items.length) return;
        latencies[idx] = await runOne(items[idx]);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    const elapsedSec = Number(process.hrtime.bigint() - startNs) / 1e9;
    return {
      totalRequests: items.length,
      concurrency,
      elapsedSec,
      qps: items.length / elapsedSec,
      latencyMs: stats(latencies),
    };
  } finally {
    await proc.stop();
  }
};

const benchCoreHandshakeQps = async (wasmPath, totalRequests) => {
  const warmupItems = prebuildSignedControlRequests(50);
  const items = prebuildSignedControlRequests(totalRequests);

  // C. Legacy JS Core (packages/relay-server/src/core.js)
  const legacyCore = createRelayCore({
    limits: {
      maxHosts: 2000,
      maxSockets: 4096,
      maxAdmissionsPerIp: 50_000,
      maxHostControlAdmissionsPerIp: 50_000,
      maxHostControlAdmissionsPerServer: 50_000,
      maxAdmissionEntries: 50_000,
      maxReplayEntries: 50_000,
    },
  });

  for (const item of warmupItems) {
    const res = legacyCore.admitConnection(item.queryPath, '198.51.100.1');
    if (res.code) throw new Error(`Legacy JS Core warmup failed with code=${res.code}`);
  }

  const legacyLatencies = new Array(items.length);
  const legacyStartNs = process.hrtime.bigint();
  for (let i = 0; i < items.length; i += 1) {
    const t0 = process.hrtime.bigint();
    const res = legacyCore.admitConnection(items[i].queryPath, '198.51.100.2');
    const t1 = process.hrtime.bigint();
    if (res.code) throw new Error(`Legacy JS Core admit failed with code=${res.code}`);
    legacyLatencies[i] = nsToMs(t1 - t0);
  }
  const legacyElapsedSec = Number(process.hrtime.bigint() - legacyStartNs) / 1e9;
  legacyCore.dispose();

  const legacyResult = {
    totalRequests: items.length,
    elapsedSec: legacyElapsedSec,
    qps: items.length / legacyElapsedSec,
    latencyMs: stats(legacyLatencies),
  };

  // D. New Rust WASM Core
  let wasmResult = null;
  const wasmAdapter = await loadRustWasmCoreAdapter(wasmPath);
  if (wasmAdapter) {
    try {
      const wasmWarmupItems = prebuildSignedControlRequests(50);
      const wasmItems = prebuildSignedControlRequests(totalRequests);
      for (const item of wasmWarmupItems) {
        wasmAdapter.admit(item.queryPath, '198.51.100.1', Date.now());
      }
      const wasmLatencies = new Array(wasmItems.length);
      const wasmStartNs = process.hrtime.bigint();
      for (let i = 0; i < wasmItems.length; i += 1) {
        const now = Date.now();
        const t0 = process.hrtime.bigint();
        wasmAdapter.admit(wasmItems[i].queryPath, '198.51.100.2', now);
        const t1 = process.hrtime.bigint();
        wasmLatencies[i] = nsToMs(t1 - t0);
      }
      const wasmElapsedSec = Number(process.hrtime.bigint() - wasmStartNs) / 1e9;
      wasmResult = {
        source: wasmAdapter.source,
        totalRequests: wasmItems.length,
        elapsedSec: wasmElapsedSec,
        qps: wasmItems.length / wasmElapsedSec,
        latencyMs: stats(wasmLatencies),
      };
    } finally {
      wasmAdapter.destroy();
    }
  }

  return { legacyJsCore: legacyResult, rustWasmCore: wasmResult };
};

const benchSingleTunnelThroughput = async (target, frameConfigs) => {
  const proc = await spawnRelayTarget(target, BENCH_LIMITS_ENV);
  const sockets = [];
  const results = {};

  try {
    const host = createIdentity();
    const control = await openBenchWs(buildWsRoute(proc.wsUrl, host.params('host-control')));
    sockets.push(control);
    await nextWsMessage(control);

    const { client, data } = await openPairedTunnel(proc.wsUrl, host, control, {
      bufferClient: false,
      bufferData: false,
    });
    sockets.push(client, data);

    const sendBurst = async (frameBytes, frameCount, inFlightWindow = 32) => {
      const template = crypto.randomBytes(frameBytes);
      const latencies = new Array(frameCount);
      let sent = 0;
      let received = 0;
      let inFlight = 0;

      return new Promise((resolve, reject) => {
        const startNs = process.hrtime.bigint();

        const pump = () => {
          while (inFlight < inFlightWindow && sent < frameCount) {
            const frame = Buffer.from(template);
            frame.writeBigUInt64BE(process.hrtime.bigint(), 0);
            inFlight += 1;
            sent += 1;
            client.send(frame, { binary: true });
          }
        };

        const onMessage = (raw) => {
          const recvNs = process.hrtime.bigint();
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          const sentNs = buf.readBigUInt64BE(0);
          latencies[received] = nsToMs(recvNs - sentNs);
          received += 1;
          inFlight -= 1;
          if (received >= frameCount) {
            data.off('message', onMessage);
            const elapsedSec = Number(recvNs - startNs) / 1e9;
            const totalBytes = frameBytes * frameCount;
            resolve({
              frameBytes,
              frameCount,
              elapsedSec,
              mbPerSec: (totalBytes / (1024 * 1024)) / elapsedSec,
              framesPerSec: frameCount / elapsedSec,
              latencyMs: stats(latencies),
            });
            return;
          }
          pump();
        };

        const onClose = (code) => {
          data.off('message', onMessage);
          reject(new Error(`Tunnel closed mid-throughput benchmark (code=${code})`));
        };

        data.on('message', onMessage);
        data.once('close', onClose);
        pump();
      });
    };

    for (const cfg of frameConfigs) {
      // Warmup
      await sendBurst(cfg.bytes, Math.min(100, cfg.count), 16);
      // Measured
      results[cfg.label] = await sendBurst(cfg.bytes, cfg.count, cfg.window ?? 32);
    }

    return results;
  } finally {
    closeSockets(sockets);
    await proc.stop();
  }
};

const benchConcurrentMultiTunnel = async (target, {
  hostCount = 5,
  tunnelsPerHost = 10,
  chatMessagesPerTunnel = 40,
  fileChunksPerTunnel = 20,
} = {}) => {
  const proc = await spawnRelayTarget(target, BENCH_LIMITS_ENV);
  const sockets = [];
  let peakRssMiB = sampleRssMiB(proc.pid) ?? 0;

  const rssTimer = setInterval(() => {
    const rss = sampleRssMiB(proc.pid);
    if (rss !== null && rss > peakRssMiB) peakRssMiB = rss;
  }, 50);

  try {
    const tunnels = [];
    for (let h = 0; h < hostCount; h += 1) {
      const host = createIdentity();
      const control = await openBenchWs(buildWsRoute(proc.wsUrl, host.params('host-control')));
      sockets.push(control);
      await nextWsMessage(control);

      for (let t = 0; t < tunnelsPerHost; t += 1) {
        const pair = await openPairedTunnel(proc.wsUrl, host, control, { bufferData: false });
        sockets.push(pair.client, pair.data);
        tunnels.push({
          ...pair,
          kind: t < Math.floor(tunnelsPerHost * 0.8) ? 'chat' : 'file',
        });
      }
    }

    // Echo responder on each host-data end
    for (const tunnel of tunnels) {
      tunnel.data.on('message', (payload, isBinary) => {
        if (tunnel.data.readyState === WebSocket.OPEN) {
          tunnel.data.send(payload, { binary: isBinary });
        }
      });
    }

    const fileChunk = crypto.randomBytes(32 * 1024);
    const chatSizes = [256, 512, 1024, 2048];
    const chatPayloads = chatSizes.map((size) => JSON.stringify({
      type: 'delta',
      seq: 1,
      text: 'a'.repeat(Math.max(16, size - 48)),
    }));

    const rttSamples = [];
    let totalBytesTransferred = 0;
    let totalFrames = 0;

    const startNs = process.hrtime.bigint();

    await Promise.all(tunnels.map(async (tunnel, idx) => {
      if (tunnel.kind === 'chat') {
        for (let i = 0; i < chatMessagesPerTunnel; i += 1) {
          const msg = chatPayloads[(idx + i) % chatPayloads.length];
          const byteLen = Buffer.byteLength(msg, 'utf8');
          const t0 = process.hrtime.bigint();
          tunnel.client.send(msg);
          await nextWsMessage(tunnel.client);
          const t1 = process.hrtime.bigint();
          rttSamples.push(nsToMs(t1 - t0));
          // Round-trip transfers payload twice across relay (c->d and d->c)
          totalBytesTransferred += byteLen * 2;
          totalFrames += 2;
        }
      } else {
        for (let i = 0; i < fileChunksPerTunnel; i += 1) {
          const t0 = process.hrtime.bigint();
          tunnel.client.send(fileChunk, { binary: true });
          await nextWsMessage(tunnel.client);
          const t1 = process.hrtime.bigint();
          rttSamples.push(nsToMs(t1 - t0));
          totalBytesTransferred += fileChunk.length * 2;
          totalFrames += 2;
        }
      }
    }));

    const elapsedSec = Number(process.hrtime.bigint() - startNs) / 1e9;
    const finalRss = sampleRssMiB(proc.pid);
    if (finalRss !== null && finalRss > peakRssMiB) peakRssMiB = finalRss;

    return {
      tunnels: tunnels.length,
      elapsedSec,
      mbPerSec: (totalBytesTransferred / (1024 * 1024)) / elapsedSec,
      framesPerSec: totalFrames / elapsedSec,
      rttMs: stats(rttSamples),
      peakRssMiB,
    };
  } finally {
    clearInterval(rssTimer);
    closeSockets(sockets);
    await proc.stop();
  }
};

const benchBackpressureFairness = async (target, {
  probeCount = 10,
  baselineRounds = 15,
  loadedRounds = 50,
  probeIntervalMs = 10,
} = {}) => {
  const proc = await spawnRelayTarget(target, BENCH_LIMITS_ENV);
  const sockets = [];

  try {
    const host = createIdentity();
    const control = await openBenchWs(buildWsRoute(proc.wsUrl, host.params('host-control')));
    sockets.push(control);
    await nextWsMessage(control);

    const heavy = await openPairedTunnel(proc.wsUrl, host, control, {
      bufferClient: false,
      bufferData: false,
    });
    sockets.push(heavy.client, heavy.data);

    const probes = [];
    for (let i = 0; i < probeCount; i += 1) {
      const pair = await openPairedTunnel(proc.wsUrl, host, control, { bufferData: false });
      sockets.push(pair.client, pair.data);
      pair.data.on('message', (payload, isBinary) => {
        if (pair.data.readyState === WebSocket.OPEN) {
          pair.data.send(payload, { binary: isBinary });
        }
      });
      probes.push(pair);
    }

    const probePayload = crypto.randomBytes(128);
    const runProbePass = async (rounds) => {
      const samples = [];
      await Promise.all(probes.map(async (pair, idx) => {
        await wait((idx % 5) * 2);
        for (let r = 0; r < rounds; r += 1) {
          const t0 = process.hrtime.bigint();
          pair.client.send(probePayload, { binary: true });
          await nextWsMessage(pair.client);
          const t1 = process.hrtime.bigint();
          samples.push(nsToMs(t1 - t0));
          await wait(probeIntervalMs);
        }
      }));
      return stats(samples);
    };

    // Baseline probe RTT without heavy traffic
    const baselineRttMs = await runProbePass(baselineRounds);

    // Start high-rate 64KiB stream on heavy tunnel with sliding window 16
    const heavyFrame = crypto.randomBytes(64 * 1024);
    let heavyRunning = true;
    let heavyInFlight = 0;
    let heavyBytesReceived = 0;
    const heavyStartNs = process.hrtime.bigint();

    const pumpHeavy = () => {
      while (heavyRunning && heavyInFlight < 16 && heavy.client.readyState === WebSocket.OPEN) {
        heavyInFlight += 1;
        heavy.client.send(heavyFrame, { binary: true });
      }
    };

    const onHeavyMsg = (buf) => {
      heavyBytesReceived += buf.length;
      heavyInFlight -= 1;
      pumpHeavy();
    };
    heavy.data.on('message', onHeavyMsg);
    pumpHeavy();

    // Measure probe RTTs concurrently with heavy backpressure stream
    const loadedRttMs = await runProbePass(loadedRounds);
    heavyRunning = false;
    heavy.data.off('message', onHeavyMsg);

    const heavyElapsedSec = Number(process.hrtime.bigint() - heavyStartNs) / 1e9;
    return {
      probeCount,
      baselineRttMs,
      loadedRttMs,
      p99JitterMs: Math.max(0, loadedRttMs.p99 - baselineRttMs.p99),
      heavyThroughputMbPerSec: (heavyBytesReceived / (1024 * 1024)) / heavyElapsedSec,
    };
  } finally {
    closeSockets(sockets);
    await proc.stop();
  }
};

// --- Environment & Markdown Report Generation ---

const detectRustVersion = () => {
  try {
    return execFileSync('rustc', ['-V'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unavailable';
  }
};

const collectEnvironmentInfo = () => {
  const cpus = os.cpus();
  return {
    dateUtc: new Date().toISOString().slice(0, 10),
    platform: `${process.platform} (${process.arch})`,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model?.trim() || 'unknown',
    cpuCores: cpus.length,
    totalMemoryGiB: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
    nodeVersion: process.version,
    rustVersion: detectRustVersion(),
  };
};

const ratio = (a, b, higherIsBetter = true) => {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return 'N/A';
  const factor = higherIsBetter ? b / a : a / b;
  return `${factor.toFixed(2)}x`;
};

const buildMarkdownReport = (report) => {
  const { env, artifacts, coldStart, idleRss, handshake, coreHandshake, throughput, multiTunnel, fairness } = report;

  const lines = [
    '# Yuri Native Relay (`@yuriai/relay-native`) Benchmark Report',
    '',
    '> Head-to-Head same-machine benchmark comparing Legacy Node.js Relay (`packages/relay-server`) against New Rust Native Relay & WASM Core (`packages/relay-native`).',
    '',
    '## Test Environment',
    '',
    '| Item | Value |',
    '|---|---|',
    `| Date (UTC) | ${env.dateUtc} |`,
    `| OS / Arch | ${env.platform} (kernel ${env.osRelease}) |`,
    `| CPU | ${env.cpuModel} (${env.cpuCores} logical cores) |`,
    `| RAM | ${env.totalMemoryGiB} GiB |`,
    `| Node.js | ${env.nodeVersion} |`,
    `| Rust | ${env.rustVersion} |`,
    '',
    '## Executive Summary (Node.js vs Rust Native)',
    '',
    '| Benchmark | Legacy Node.js Relay | Rust Native Relay | Improvement |',
    '|---|---:|---:|---:|',
  ];

  if (coldStart) {
    lines.push(`| Cold Start (P50 to \`/readyz\` 200) | ${fmt(coldStart.node.p50)} ms | ${fmt(coldStart.rust.p50)} ms | **${ratio(coldStart.node.p50, coldStart.rust.p50, false)} faster** |`);
  }
  if (idleRss) {
    lines.push(`| Idle RSS | ${fmt(idleRss.node)} MiB | ${fmt(idleRss.rust)} MiB | **${ratio(idleRss.node, idleRss.rust, false)} lower** |`);
  }
  if (artifacts) {
    const nodeRuntimeMiB = artifacts.nodeRuntimeBytes ? artifacts.nodeRuntimeBytes / (1024 * 1024) : null;
    const rustBinMiB = artifacts.rustRelayBytes ? artifacts.rustRelayBytes / (1024 * 1024) : null;
    lines.push(`| Runtime + Relay Artifact Size | ${fmt(nodeRuntimeMiB)} MiB (node binary + JS) | ${fmt(rustBinMiB)} MiB (\`yuri-relay\`) | **${ratio(nodeRuntimeMiB, rustBinMiB, false)} smaller** |`);
  }
  if (handshake) {
    lines.push(`| Handshake Auth QPS (500 P-256 WS) | ${fmt(handshake.node.qps, 1)} req/s | ${fmt(handshake.rust.qps, 1)} req/s | **${ratio(handshake.node.qps, handshake.rust.qps, true)}** |`);
  }
  if (coreHandshake?.rustWasmCore) {
    lines.push(`| Workers Control-Plane Core (JS Core vs Rust WASM) | ${fmt(coreHandshake.legacyJsCore.qps, 1)} ops/s | ${fmt(coreHandshake.rustWasmCore.qps, 1)} ops/s | **${ratio(coreHandshake.legacyJsCore.qps, coreHandshake.rustWasmCore.qps, true)}** |`);
  }
  if (throughput?.node?.['64KiB'] && throughput?.rust?.['64KiB']) {
    lines.push(`| Single-Tunnel 64KiB Throughput | ${fmt(throughput.node['64KiB'].mbPerSec, 1)} MB/s | ${fmt(throughput.rust['64KiB'].mbPerSec, 1)} MB/s | **${ratio(throughput.node['64KiB'].mbPerSec, throughput.rust['64KiB'].mbPerSec, true)}** |`);
  }
  if (multiTunnel) {
    lines.push(`| 50 Concurrent Tunnels Peak RSS | ${fmt(multiTunnel.node.peakRssMiB)} MiB | ${fmt(multiTunnel.rust.peakRssMiB)} MiB | **${ratio(multiTunnel.node.peakRssMiB, multiTunnel.rust.peakRssMiB, false)} lower** |`);
    lines.push(`| 50 Concurrent Tunnels RTT P99 | ${fmt(multiTunnel.node.rttMs.p99)} ms | ${fmt(multiTunnel.rust.rttMs.p99)} ms | **${ratio(multiTunnel.node.rttMs.p99, multiTunnel.rust.rttMs.p99, false)} lower** |`);
  }
  if (fairness) {
    lines.push(`| Backpressure Probe RTT P99 (1 heavy + 10 probes) | ${fmt(fairness.node.loadedRttMs.p99)} ms | ${fmt(fairness.rust.loadedRttMs.p99)} ms | **${ratio(fairness.node.loadedRttMs.p99, fairness.rust.loadedRttMs.p99, false)} lower** |`);
  }

  lines.push('', '## Detailed Metrics', '');

  if (coldStart || idleRss || artifacts) {
    lines.push('### 1 & 2. Cold Start, Idle RSS & Artifact Sizes', '');
    lines.push('| Metric | Legacy Node.js | Rust Native | Rust WASM |');
    lines.push('|---|---:|---:|---:|');
    if (coldStart) {
      lines.push(`| Cold Start P50 / Min / Max (ms) | ${fmt(coldStart.node.p50)} / ${fmt(coldStart.node.min)} / ${fmt(coldStart.node.max)} | ${fmt(coldStart.rust.p50)} / ${fmt(coldStart.rust.min)} / ${fmt(coldStart.rust.max)} | N/A |`);
    }
    if (idleRss) {
      lines.push(`| Idle RSS (MiB) | ${fmt(idleRss.node)} | ${fmt(idleRss.rust)} | N/A |`);
    }
    if (artifacts) {
      const wasmKiB = artifacts.wasmBytes ? `${fmt(artifacts.wasmBytes / 1024, 1)} KiB (gzip: ${fmt(artifacts.wasmGzipBytes / 1024, 1)} KiB)` : 'N/A';
      const pushMiB = artifacts.rustPushRelayBytes ? `${fmt(artifacts.rustPushRelayBytes / (1024 * 1024))} MiB` : 'N/A';
      const relayMiB = artifacts.rustRelayBytes ? `${fmt(artifacts.rustRelayBytes / (1024 * 1024))} MiB` : 'N/A';
      const nodeMiB = artifacts.nodeRuntimeBytes ? `${fmt(artifacts.nodeRuntimeBytes / (1024 * 1024))} MiB + ${fmt(artifacts.legacySrcBytes / 1024, 1)} KiB JS` : 'N/A';
      lines.push(`| Primary Binary / Bundle | ${nodeMiB} | ${relayMiB} (\`yuri-relay\`) | ${wasmKiB} |`);
      lines.push(`| Push Binary | shares Node runtime | ${pushMiB} (\`yuri-push-relay\`) | N/A (not in Workers) |`);
    }
    lines.push('');
  }

  if (handshake || coreHandshake) {
    lines.push('### 3. Handshake Auth QPS (Real P-256 ECDSA + SHA-256)', '');
    lines.push('| Target | Requests | QPS (ops/s) | P50 (ms) | P99 (ms) | Speedup |');
    lines.push('|---|---:|---:|---:|---:|---:|');
    if (handshake) {
      lines.push(`| A. Legacy Node.js Relay (WS end-to-end) | ${handshake.node.totalRequests} | ${fmt(handshake.node.qps, 1)} | ${fmt(handshake.node.latencyMs.p50)} | ${fmt(handshake.node.latencyMs.p99)} | 1.00x |`);
      lines.push(`| B. Rust Native Relay (WS end-to-end) | ${handshake.rust.totalRequests} | ${fmt(handshake.rust.qps, 1)} | ${fmt(handshake.rust.latencyMs.p50)} | ${fmt(handshake.rust.latencyMs.p99)} | ${ratio(handshake.node.qps, handshake.rust.qps, true)} |`);
    }
    if (coreHandshake) {
      lines.push(`| C. Legacy JS Core (\`core.js\`, in-process) | ${coreHandshake.legacyJsCore.totalRequests} | ${fmt(coreHandshake.legacyJsCore.qps, 1)} | ${fmt(coreHandshake.legacyJsCore.latencyMs.p50, 3)} | ${fmt(coreHandshake.legacyJsCore.latencyMs.p99, 3)} | 1.00x |`);
      if (coreHandshake.rustWasmCore) {
        lines.push(`| D. Rust WASM Core (\`yuri_relay_wasm.wasm\`, no \`nodejs_compat\`) | ${coreHandshake.rustWasmCore.totalRequests} | ${fmt(coreHandshake.rustWasmCore.qps, 1)} | ${fmt(coreHandshake.rustWasmCore.latencyMs.p50, 3)} | ${fmt(coreHandshake.rustWasmCore.latencyMs.p99, 3)} | ${ratio(coreHandshake.legacyJsCore.qps, coreHandshake.rustWasmCore.qps, true)} |`);
      }
    }
    lines.push('');
  }

  if (throughput) {
    lines.push('### 4. Single-Tunnel Binary Frame Throughput', '');
    lines.push('| Frame Size | Target | Throughput (MB/s) | Frames/s | E2E P50 (ms) | E2E P99 (ms) | Speedup |');
    lines.push('|---|---|---:|---:|---:|---:|---:|');
    for (const label of Object.keys(throughput.node)) {
      const n = throughput.node[label];
      const r = throughput.rust[label];
      lines.push(`| ${label} | Legacy Node.js | ${fmt(n.mbPerSec, 1)} | ${fmt(n.framesPerSec, 0)} | ${fmt(n.latencyMs.p50)} | ${fmt(n.latencyMs.p99)} | 1.00x |`);
      lines.push(`| ${label} | Rust Native | ${fmt(r.mbPerSec, 1)} | ${fmt(r.framesPerSec, 0)} | ${fmt(r.latencyMs.p50)} | ${fmt(r.latencyMs.p99)} | ${ratio(n.mbPerSec, r.mbPerSec, true)} |`);
    }
    lines.push('');
  }

  if (multiTunnel) {
    lines.push(`### 5. Concurrent Multi-Tunnel Latency & Peak RSS (${multiTunnel.node.tunnels} Paired Tunnels)`, '');
    lines.push('| Target | Aggregate Throughput (MB/s) | Frames/s | RTT P50 (ms) | RTT P95 (ms) | RTT P99 (ms) | Peak RSS (MiB) |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    lines.push(`| Legacy Node.js | ${fmt(multiTunnel.node.mbPerSec, 1)} | ${fmt(multiTunnel.node.framesPerSec, 0)} | ${fmt(multiTunnel.node.rttMs.p50)} | ${fmt(multiTunnel.node.rttMs.p95)} | ${fmt(multiTunnel.node.rttMs.p99)} | ${fmt(multiTunnel.node.peakRssMiB)} |`);
    lines.push(`| Rust Native | ${fmt(multiTunnel.rust.mbPerSec, 1)} | ${fmt(multiTunnel.rust.framesPerSec, 0)} | ${fmt(multiTunnel.rust.rttMs.p50)} | ${fmt(multiTunnel.rust.rttMs.p95)} | ${fmt(multiTunnel.rust.rttMs.p99)} | ${fmt(multiTunnel.rust.peakRssMiB)} |`);
    lines.push('');
  }

  if (fairness) {
    lines.push(`### 6. Backpressure & Fairness (1 Heavy 64KiB Stream + ${fairness.node.probeCount} Low-Latency Probes)`, '');
    lines.push('| Target | Baseline Probe P99 (ms) | Under-Load Probe P50 (ms) | Under-Load Probe P95 (ms) | Under-Load Probe P99 (ms) | P99 Jitter (+ms) | Heavy Stream (MB/s) |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    lines.push(`| Legacy Node.js | ${fmt(fairness.node.baselineRttMs.p99)} | ${fmt(fairness.node.loadedRttMs.p50)} | ${fmt(fairness.node.loadedRttMs.p95)} | ${fmt(fairness.node.loadedRttMs.p99)} | ${fmt(fairness.node.p99JitterMs)} | ${fmt(fairness.node.heavyThroughputMbPerSec, 1)} |`);
    lines.push(`| Rust Native | ${fmt(fairness.rust.baselineRttMs.p99)} | ${fmt(fairness.rust.loadedRttMs.p50)} | ${fmt(fairness.rust.loadedRttMs.p95)} | ${fmt(fairness.rust.loadedRttMs.p99)} | ${fmt(fairness.rust.p99JitterMs)} | ${fmt(fairness.rust.heavyThroughputMbPerSec, 1)} |`);
    lines.push('');
  }

  lines.push(
    '## Reproduction',
    '',
    '```bash',
    '# 1. Build release native binaries and WASM module',
    'bun run --cwd packages/relay-native build',
    '',
    '# 2. Run full head-to-head benchmark and regenerate this report',
    'node packages/relay-native/bench/benchmark.mjs --write-report',
    '```',
    '',
  );

  return lines.join('\n');
};

const log = (...msg) => {
  if (!JSON_OUTPUT) console.error(...msg);
};

const main = async () => {
  const rustRelayBin = resolveNativeBinary('yuri-relay');
  const rustPushBin = resolveNativeBinary('yuri-push-relay');
  const wasmPath = resolveWasmPath();

  if (!rustRelayBin) {
    throw new Error(
      'Release binary "yuri-relay" not found. Build it first: bun run --cwd packages/relay-native build:native',
    );
  }

  const nodeTarget = { kind: 'node', label: 'Legacy Node.js Relay', script: LEGACY_RELAY_BIN };
  const rustTarget = { kind: 'native', label: 'Rust Native Relay', binary: rustRelayBin };

  const report = {
    env: collectEnvironmentInfo(),
    quick: QUICK,
    artifacts: null,
    coldStart: null,
    idleRss: null,
    handshake: null,
    coreHandshake: null,
    throughput: null,
    multiTunnel: null,
    fairness: null,
  };

  log(`Running Head-to-Head Relay Benchmark (${report.env.cpuModel}, Node ${report.env.nodeVersion}, ${report.env.rustVersion})`);

  if (shouldRun('artifacts') || shouldRun('idle-rss')) {
    const wasmBytes = fileSizeBytes(wasmPath);
    const wasmGzipBytes = wasmBytes !== null ? zlib.gzipSync(fs.readFileSync(wasmPath), { level: 9 }).length : null;
    report.artifacts = {
      nodeRuntimeBytes: fileSizeBytes(process.execPath),
      legacySrcBytes: directorySizeBytes(path.join(LEGACY_RELAY_ROOT, 'src')),
      rustRelayBytes: fileSizeBytes(rustRelayBin),
      rustPushRelayBytes: fileSizeBytes(rustPushBin),
      wasmBytes,
      wasmGzipBytes,
    };
  }

  if (shouldRun('cold-start')) {
    const iters = QUICK ? 3 : 5;
    log(`[1/6] Cold Start (${iters} runs each + 1 warmup)...`);
    const node = await benchColdStart(nodeTarget, iters);
    const rust = await benchColdStart(rustTarget, iters);
    report.coldStart = { node, rust };
    log(`      Node P50=${fmt(node.p50)}ms | Rust P50=${fmt(rust.p50)}ms (${ratio(node.p50, rust.p50, false)} faster)`);
  }

  if (shouldRun('idle-rss')) {
    log('[2/6] Idle RSS...');
    const node = await benchIdleRss(nodeTarget);
    const rust = await benchIdleRss(rustTarget);
    report.idleRss = { node, rust };
    log(`      Node=${fmt(node)}MiB | Rust=${fmt(rust)}MiB (${ratio(node, rust, false)} lower)`);
  }

  if (shouldRun('handshake')) {
    const count = QUICK ? 100 : 500;
    log(`[3/6] Handshake Auth QPS (${count} real P-256 host-control handshakes)...`);
    const node = await benchProcessHandshakeQps(nodeTarget, count, 20);
    const rust = await benchProcessHandshakeQps(rustTarget, count, 20);
    report.handshake = { node, rust };
    log(`      Process WS: Node=${fmt(node.qps, 1)} req/s | Rust=${fmt(rust.qps, 1)} req/s (${ratio(node.qps, rust.qps, true)})`);

    const core = await benchCoreHandshakeQps(wasmPath, count);
    report.coreHandshake = core;
    if (core.rustWasmCore) {
      log(`      Core Only:  JS Core=${fmt(core.legacyJsCore.qps, 1)} ops/s | Rust WASM=${fmt(core.rustWasmCore.qps, 1)} ops/s (${ratio(core.legacyJsCore.qps, core.rustWasmCore.qps, true)})`);
    } else {
      log(`      Core Only:  JS Core=${fmt(core.legacyJsCore.qps, 1)} ops/s | Rust WASM=skipped (wasm artifact not built)`);
    }
  }

  if (shouldRun('throughput')) {
    const configs = QUICK
      ? [
        { label: '1KiB', bytes: 1024, count: 1000, window: 32 },
        { label: '16KiB', bytes: 16 * 1024, count: 500, window: 32 },
        { label: '64KiB', bytes: 64 * 1024, count: 250, window: 24 },
      ]
      : [
        { label: '1KiB', bytes: 1024, count: 4000, window: 32 },
        { label: '16KiB', bytes: 16 * 1024, count: 2000, window: 32 },
        { label: '64KiB', bytes: 64 * 1024, count: 1000, window: 24 },
      ];
    log('[4/6] Single-Tunnel Throughput (1KiB / 16KiB / 64KiB)...');
    const node = await benchSingleTunnelThroughput(nodeTarget, configs);
    const rust = await benchSingleTunnelThroughput(rustTarget, configs);
    report.throughput = { node, rust };
    for (const cfg of configs) {
      log(`      ${cfg.label}: Node=${fmt(node[cfg.label].mbPerSec, 1)} MB/s | Rust=${fmt(rust[cfg.label].mbPerSec, 1)} MB/s (${ratio(node[cfg.label].mbPerSec, rust[cfg.label].mbPerSec, true)})`);
    }
  }

  if (shouldRun('multi-tunnel')) {
    const opts = QUICK
      ? { hostCount: 2, tunnelsPerHost: 10, chatMessagesPerTunnel: 20, fileChunksPerTunnel: 10 }
      : { hostCount: 5, tunnelsPerHost: 10, chatMessagesPerTunnel: 40, fileChunksPerTunnel: 20 };
    log(`[5/6] Concurrent Multi-Tunnel (${opts.hostCount * opts.tunnelsPerHost} paired tunnels mixed workload)...`);
    const node = await benchConcurrentMultiTunnel(nodeTarget, opts);
    const rust = await benchConcurrentMultiTunnel(rustTarget, opts);
    report.multiTunnel = { node, rust };
    log(`      Node=${fmt(node.mbPerSec, 1)} MB/s P99=${fmt(node.rttMs.p99)}ms PeakRSS=${fmt(node.peakRssMiB)}MiB | Rust=${fmt(rust.mbPerSec, 1)} MB/s P99=${fmt(rust.rttMs.p99)}ms PeakRSS=${fmt(rust.peakRssMiB)}MiB`);
  }

  if (shouldRun('fairness')) {
    const opts = QUICK
      ? { probeCount: 10, baselineRounds: 8, loadedRounds: 20, probeIntervalMs: 10 }
      : { probeCount: 10, baselineRounds: 15, loadedRounds: 50, probeIntervalMs: 10 };
    log('[6/6] Backpressure & Fairness (1 heavy 64KiB stream + 10 low-latency probes)...');
    const node = await benchBackpressureFairness(nodeTarget, opts);
    const rust = await benchBackpressureFairness(rustTarget, opts);
    report.fairness = { node, rust };
    log(`      Probe P99: Node=${fmt(node.loadedRttMs.p99)}ms (+${fmt(node.p99JitterMs)}ms) | Rust=${fmt(rust.loadedRttMs.p99)}ms (+${fmt(rust.p99JitterMs)}ms)`);
  }

  const markdown = buildMarkdownReport(report);

  if (WRITE_REPORT) {
    fs.writeFileSync(REPORT_PATH, markdown, 'utf8');
    log(`Benchmark report written to packages/relay-native/BENCHMARK.md`);
  }

  if (JSON_OUTPUT) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (!WRITE_REPORT) {
    process.stdout.write(markdown);
  }
};

main().catch((error) => {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
