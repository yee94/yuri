/**
 * Head-to-head benchmark comparing Legacy Node.js Express backend (`packages/web/server`)
 * against the vNext Yuri Gateway (`packages/gateway` on Bun + Effect v4 + Rust FFI `packages/gateway-native`).
 *
 * Run with: `bun run --cwd packages/gateway bench`
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Effect, Layer } from 'effect';
import { GatewayConfigLive } from '../src/core/config.ts';
import { NativeEngine, NativeEngineLive } from '../src/core/native-engine.ts';
import { startGatewayServer } from '../src/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const legacyRoot = path.join(repoRoot, 'packages/web/server');

interface BenchRow {
  metric: string;
  legacyNode: string;
  vnextGateway: string;
  delta: string;
}

function getProcessRssMb(pid: number): number {
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const kb = Number(out);
    return Number.isFinite(kb) && kb > 0 ? Math.round((kb / 1024) * 10) / 10 : 0;
  } catch {
    return 0;
  }
}

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<number> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) {
        return performance.now() - start;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

async function benchHttp(url: string, headers: Record<string, string>, totalRequests = 400, concurrency = 20) {
  const latencies: number[] = [];
  let cursor = 0;
  const start = performance.now();
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= totalRequests) break;
      const t0 = performance.now();
      const res = await fetch(url, { headers });
      await res.arrayBuffer();
      latencies.push(performance.now() - t0);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedMs = performance.now() - start;
  latencies.sort((a, b) => a - b);
  return {
    rps: Math.round((totalRequests / elapsedMs) * 1000),
    p50: Math.round(percentile(latencies, 0.5) * 100) / 100,
    p95: Math.round(percentile(latencies, 0.95) * 100) / 100,
    p99: Math.round(percentile(latencies, 0.99) * 100) / 100,
  };
}

function runNodeScript(code: string): Record<string, number> {
  const out = execFileSync('node', ['--input-type=module', '-e', code], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const lines = out.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]!) as Record<string, number>;
}

async function measureProcessColdStartAndRss() {
  const legacyData = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-bench-legacy-'));
  const gatewayData = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-bench-vnext-'));
  const legacyPort = 39000 + Math.floor(Math.random() * 1000);
  const gatewayPort = legacyPort + 1000;

  let legacyChild: ReturnType<typeof spawn> | null = null;
  let gatewayChild: ReturnType<typeof spawn> | null = null;

  try {
    // 1. Legacy Node.js Express server cold start + RSS (with OPENCODE_SKIP_START=true for fair apples-to-apples host startup)
    const legacyT0 = performance.now();
    legacyChild = spawn('node', ['packages/web/server/index.js', '--port', String(legacyPort)], {
      cwd: repoRoot,
      env: {
        ...process.env,
        YURI_HOST: '127.0.0.1',
        YURI_DATA_DIR: legacyData,
        YURI_API_ONLY: 'true',
        OPENCODE_SKIP_START: 'true',
        NODE_ENV: 'production',
      },
      stdio: 'ignore',
    });
    await waitForHealth(`http://127.0.0.1:${legacyPort}/health`);
    const legacyColdMs = Math.round(performance.now() - legacyT0);
    const legacyIdleRssMb = getProcessRssMb(legacyChild.pid!);
    const legacyHttp = await benchHttp(`http://127.0.0.1:${legacyPort}/health`, {}, 500, 25);
    const legacyLoadedRssMb = getProcessRssMb(legacyChild.pid!);
    legacyChild.kill('SIGTERM');
    legacyChild = null;

    // 2. vNext Yuri Gateway (Bun + Effect v4 + Rust FFI + Built-in OpenCode) cold start + RSS
    const gwT0 = performance.now();
    gatewayChild = spawn('bun', ['run', 'packages/gateway/src/cli.ts', '--port', String(gatewayPort)], {
      cwd: repoRoot,
      env: {
        ...process.env,
        YURI_HOST: '127.0.0.1',
        YURI_DATA_DIR: gatewayData,
        YURI_API_ONLY: 'true',
        NODE_ENV: 'production',
      },
      stdio: 'ignore',
    });
    await waitForHealth(`http://127.0.0.1:${gatewayPort}/health`);
    const gwColdMs = Math.round(performance.now() - gwT0);
    const gwIdleRssMb = getProcessRssMb(gatewayChild.pid!);
    const gwHttp = await benchHttp(`http://127.0.0.1:${gatewayPort}/health`, {}, 500, 25);
    const gwLoadedRssMb = getProcessRssMb(gatewayChild.pid!);
    gatewayChild.kill('SIGTERM');
    gatewayChild = null;

    return {
      legacyColdMs,
      gwColdMs,
      legacyIdleRssMb,
      gwIdleRssMb,
      legacyLoadedRssMb,
      gwLoadedRssMb,
      legacyHttp,
      gwHttp,
    };
  } finally {
    try { legacyChild?.kill('SIGKILL'); } catch {}
    try { gatewayChild?.kill('SIGKILL'); } catch {}
    fs.rmSync(legacyData, { recursive: true, force: true });
    fs.rmSync(gatewayData, { recursive: true, force: true });
  }
}

async function main() {
  console.log('Running apples-to-apples benchmark: Legacy Node.js Express vs vNext Yuri Gateway (Bun + Effect v4 + Rust FFI)...\n');

  const rows: BenchRow[] = [];

  // A. Process Cold Start, RSS Memory, HTTP Throughput
  const proc = await measureProcessColdStartAndRss();
  rows.push({
    metric: 'Cold Start to /health 200',
    legacyNode: `${proc.legacyColdMs} ms`,
    vnextGateway: `${proc.gwColdMs} ms`,
    delta: `${(proc.legacyColdMs / Math.max(1, proc.gwColdMs)).toFixed(2)}x faster`,
  });
  rows.push({
    metric: 'Idle RSS Memory (includes Built-in OpenCode in vNext)',
    legacyNode: `${proc.legacyIdleRssMb} MB (excl. external opencode)`,
    vnextGateway: `${proc.gwIdleRssMb} MB`,
    delta: `${Math.round(((proc.legacyIdleRssMb - proc.gwIdleRssMb) / Math.max(1, proc.legacyIdleRssMb)) * 100)}% lower`,
  });
  rows.push({
    metric: 'Post-Load RSS Memory (500 reqs)',
    legacyNode: `${proc.legacyLoadedRssMb} MB`,
    vnextGateway: `${proc.gwLoadedRssMb} MB`,
    delta: `${Math.round(((proc.legacyLoadedRssMb - proc.gwLoadedRssMb) / Math.max(1, proc.legacyLoadedRssMb)) * 100)}% lower`,
  });
  rows.push({
    metric: 'HTTP /health Throughput (c=25, n=500)',
    legacyNode: `${proc.legacyHttp.rps} req/s (p95 ${proc.legacyHttp.p95}ms)`,
    vnextGateway: `${proc.gwHttp.rps} req/s (p95 ${proc.gwHttp.p95}ms)`,
    delta: `${(proc.gwHttp.rps / Math.max(1, proc.legacyHttp.rps)).toFixed(2)}x throughput`,
  });

  // B. Relay E2EE Frame Encrypt + Decrypt (4 KiB frames x 2000)
  const cryptoRounds = 2000;
  const legacyCrypto = runNodeScript(`
    import { performance } from 'node:perf_hooks';
    import { generateEcdhKeyPair, deriveSessionKeys, createFrameEncryptor, createFrameDecryptor, generateHandshakeNonce } from './packages/web/server/lib/relay/e2ee.js';
    const a = await generateEcdhKeyPair();
    const b = await generateEcdhKeyPair();
    const nonce = generateHandshakeNonce();
    const ka = await deriveSessionKeys(a.privateKey, b.publicKey, nonce);
    const kb = await deriveSessionKeys(b.privateKey, a.publicKey, nonce);
    const enc = createFrameEncryptor(ka.clientToHost);
    const dec = createFrameDecryptor(kb.clientToHost);
    const payload = new Uint8Array(4096).fill(42);
    const t0 = performance.now();
    for (let i = 0; i < ${cryptoRounds}; i++) {
      const f = await enc.encrypt(payload);
      await dec.decrypt(f);
    }
    const ms = performance.now() - t0;
    console.log(JSON.stringify({ ms, opsPerSec: Math.round((${cryptoRounds} / ms) * 1000) }));
  `);

  const rustBench = await Effect.runPromise(
    Effect.gen(function* () {
      const ne = yield* NativeEngine;
      const kp1 = yield* ne.generateRelayKeyPair();
      const kp2 = yield* ne.generateRelayKeyPair();
      const nonce = new Uint8Array(16).fill(9);
      const k1 = yield* ne.deriveRelayKeys(kp1.privateJwk, kp2.publicJwk, nonce);
      const k2 = yield* ne.deriveRelayKeys(kp2.privateJwk, kp1.publicJwk, nonce);
      const payload = new Uint8Array(4096).fill(42);
      const iv = new Uint8Array(12);
      iv[0] = 1; iv[1] = 2; iv[2] = 3; iv[3] = 4;

      const tCrypto = performance.now();
      for (let i = 1; i <= cryptoRounds; i++) {
        iv[11] = i & 0xff;
        iv[10] = (i >>> 8) & 0xff;
        const f = yield* ne.encryptRelayFrame(k1.clientToHost, iv, payload);
        yield* ne.decryptRelayFrame(k2.clientToHost, f);
      }
      const cryptoMs = performance.now() - tCrypto;

      // Tunnel codec x 10,000
      const codecRounds = 10_000;
      const small = new Uint8Array(512).fill(7);
      const tCodec = performance.now();
      for (let i = 1; i <= codecRounds; i++) {
        const frame = yield* ne.encodeTunnelFrame(2, i, small, false);
        yield* ne.decodeTunnelFrame(frame);
      }
      const codecMs = performance.now() - tCodec;

      // FS Find on packages/web/server x 10
      const fsRounds = 10;
      const tFs = performance.now();
      let fsCount = 0;
      for (let i = 0; i < fsRounds; i++) {
        const res = yield* ne.fsFind({ root: legacyRoot, query: 'route', limit: 50, type: 'file' });
        fsCount = res.length;
      }
      const fsMs = (performance.now() - tFs) / fsRounds;

      // Git status fast on monorepo x 10
      const gitRounds = 10;
      const tGit = performance.now();
      for (let i = 0; i < gitRounds; i++) {
        yield* ne.gitStatusFast(repoRoot);
      }
      const gitMs = (performance.now() - tGit) / gitRounds;

      return {
        mode: ne.mode,
        cryptoMs,
        cryptoOps: Math.round((cryptoRounds / cryptoMs) * 1000),
        codecMs,
        codecOps: Math.round((codecRounds / codecMs) * 1000),
        fsMs: Math.round(fsMs * 100) / 100,
        fsCount,
        gitMs: Math.round(gitMs * 100) / 100,
      };
    }).pipe(Effect.provide(NativeEngineLive.pipe(Layer.provide(GatewayConfigLive())))),
  );

  rows.push({
    metric: `Relay E2EE 4KiB Enc+Dec (${cryptoRounds} rounds)`,
    legacyNode: `${Math.round(legacyCrypto.ms!)} ms (${legacyCrypto.opsPerSec} ops/s)`,
    vnextGateway: `${Math.round(rustBench.cryptoMs)} ms (${rustBench.cryptoOps} ops/s) [${rustBench.mode}]`,
    delta: `${(rustBench.cryptoOps / Math.max(1, legacyCrypto.opsPerSec!)).toFixed(2)}x throughput`,
  });

  // C. Tunnel Frame Codec (10,000 rounds)
  const legacyCodec = runNodeScript(`
    import { performance } from 'node:perf_hooks';
    import { encodeTunnelFrame, decodeTunnelFrame } from './packages/web/server/lib/relay/tunnel-codec.js';
    const small = new Uint8Array(512).fill(7);
    const t0 = performance.now();
    for (let i = 1; i <= 10000; i++) {
      const f = encodeTunnelFrame(2, i, small, false);
      decodeTunnelFrame(f);
    }
    const ms = performance.now() - t0;
    console.log(JSON.stringify({ ms, opsPerSec: Math.round((10000 / ms) * 1000) }));
  `);
  rows.push({
    metric: 'Tunnel Frame Codec 512B (10k rounds)',
    legacyNode: `${Math.round(legacyCodec.ms!)} ms (${legacyCodec.opsPerSec} ops/s)`,
    vnextGateway: `${Math.round(rustBench.codecMs)} ms (${rustBench.codecOps} ops/s) [${rustBench.mode}]`,
    delta: `${(rustBench.codecOps / Math.max(1, legacyCodec.opsPerSec!)).toFixed(2)}x throughput`,
  });

  // D. FS Find (packages/web/server 700+ files)
  const legacyFs = runNodeScript(`
    import fsPromises from 'node:fs/promises';
    import path from 'node:path';
    import { spawn } from 'node:child_process';
    import { performance } from 'node:perf_hooks';
    import { createFsSearchRuntime } from './packages/web/server/lib/fs/search.js';
    const rt = createFsSearchRuntime({ fsPromises, path, spawn, resolveGitBinaryForSpawn: () => 'git' });
    const t0 = performance.now();
    let count = 0;
    for (let i = 0; i < 10; i++) {
      const r = await rt.searchFilesystemFiles(${JSON.stringify(legacyRoot)}, { query: 'route', limit: 50, includeHidden: false, respectGitignore: true });
      count = r.length;
    }
    console.log(JSON.stringify({ avgMs: Math.round(((performance.now() - t0) / 10) * 100) / 100, count }));
  `);
  rows.push({
    metric: 'FS Find (`packages/web/server`, avg of 10)',
    legacyNode: `${legacyFs.avgMs} ms (${legacyFs.count} files)`,
    vnextGateway: `${rustBench.fsMs} ms (${rustBench.fsCount} files) [${rustBench.mode}]`,
    delta: `${(legacyFs.avgMs! / Math.max(0.01, rustBench.fsMs)).toFixed(2)}x faster`,
  });

  // E. Git Status Snapshot (Yuri monorepo, avg of 10)
  const legacyGit = runNodeScript(`
    import { performance } from 'node:perf_hooks';
    import simpleGit from './packages/web/node_modules/simple-git/dist/esm/index.js';
    const git = simpleGit(${JSON.stringify(repoRoot)});
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      await git.status();
    }
    console.log(JSON.stringify({ avgMs: Math.round(((performance.now() - t0) / 10) * 100) / 100 }));
  `);
  rows.push({
    metric: 'Git Status Snapshot (monorepo, avg of 10)',
    legacyNode: `${legacyGit.avgMs} ms (simple-git)`,
    vnextGateway: `${rustBench.gitMs} ms [${rustBench.mode}]`,
    delta: `${(legacyGit.avgMs! / Math.max(0.01, rustBench.gitMs)).toFixed(2)}x faster`,
  });

  // F. SQLite Session Index + FTS5 Trigram Search (1,000 rows insert + 200 FTS5 queries)
  const legacySqlite = runNodeScript(`
    import { performance } from 'node:perf_hooks';
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE docs USING fts5(session_id, body, tokenize="trigram")');
    const ins = db.prepare('INSERT INTO docs(session_id, body) VALUES (?, ?)');
    const t0 = performance.now();
    db.exec('BEGIN');
    for (let i = 0; i < 1000; i++) ins.run('ses_' + i, 'Yuri effect gateway benchmark message content number ' + i + ' wecom channel');
    db.exec('COMMIT');
    const insMs = performance.now() - t0;
    const q = db.prepare('SELECT session_id FROM docs WHERE docs MATCH ? LIMIT 20');
    const t1 = performance.now();
    for (let i = 0; i < 200; i++) q.all('wecom');
    const qMs = performance.now() - t1;
    console.log(JSON.stringify({ insMs: Math.round(insMs * 10) / 10, qMs: Math.round(qMs * 10) / 10 }));
  `);

  const bunSqliteResult = await (async () => {
    const modName = 'bun:sqlite';
    const { Database } = (await import(/* @vite-ignore */ modName)) as {
      Database: new (p: string) => {
        exec: (s: string) => void;
        prepare: (s: string) => { run: (...a: unknown[]) => void; all: (...a: unknown[]) => unknown[] };
      };
    };
    const db = new Database(':memory:');
    db.exec('CREATE VIRTUAL TABLE docs USING fts5(session_id, body, tokenize="trigram")');
    const ins = db.prepare('INSERT INTO docs(session_id, body) VALUES (?, ?)');
    const t0 = performance.now();
    db.exec('BEGIN');
    for (let i = 0; i < 1000; i++) {
      ins.run(`ses_${i}`, `Yuri effect gateway benchmark message content number ${i} wecom channel`);
    }
    db.exec('COMMIT');
    const insMs = performance.now() - t0;
    const q = db.prepare('SELECT session_id FROM docs WHERE docs MATCH ? LIMIT 20');
    const t1 = performance.now();
    for (let i = 0; i < 200; i++) q.all('wecom');
    const qMs = performance.now() - t1;
    return { insMs: Math.round(insMs * 10) / 10, qMs: Math.round(qMs * 10) / 10 };
  })();

  rows.push({
    metric: 'SQLite FTS5 Trigram (1k inserts + 200 queries)',
    legacyNode: `ins ${legacySqlite.insMs}ms / q ${legacySqlite.qMs}ms (node:sqlite)`,
    vnextGateway: `ins ${bunSqliteResult.insMs}ms / q ${bunSqliteResult.qMs}ms (bun:sqlite)`,
    delta: `${((legacySqlite.insMs! + legacySqlite.qMs!) / Math.max(0.1, bunSqliteResult.insMs + bunSqliteResult.qMs)).toFixed(2)}x faster`,
  });

  // G. Built-in OpenCode In-Process Session CRUD Latency (200 create+get ops, zero external process)
  const inProcData = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-bench-inproc-'));
  const gw = await startGatewayServer({ port: 0, host: '127.0.0.1', dataDir: inProcData, listen: false });
  const tok = await gw.ensureDesktopLocalClientToken();
  const authH = { Authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const tInProc = performance.now();
  for (let i = 0; i < 200; i++) {
    const r = await gw.fetch(
      new Request('http://127.0.0.1/api/session', {
        method: 'POST',
        headers: authH,
        body: JSON.stringify({ directory: repoRoot, title: `bench-${i}` }),
      }),
    );
    await r.json();
  }
  const inProcMs = performance.now() - tInProc;
  await gw.stop();
  fs.rmSync(inProcData, { recursive: true, force: true });

  rows.push({
    metric: 'Built-in OpenCode Session Create (200 ops, portless)',
    legacyNode: 'N/A (requires external opencode HTTP hop)',
    vnextGateway: `${Math.round(inProcMs)} ms (${Math.round((200 / inProcMs) * 1000)} ops/s, 0 extra procs)`,
    delta: 'Zero external process / loopback hop',
  });

  // Print markdown table
  console.log('| Metric | Legacy Node.js (`packages/web/server`) | vNext Gateway (Bun + Effect v4 + Rust) | Delta |');
  console.log('|---|---|---|---|');
  for (const r of rows) {
    console.log(`| ${r.metric} | ${r.legacyNode} | ${r.vnextGateway} | ${r.delta} |`);
  }
  console.log('\nBENCHMARK_JSON=' + JSON.stringify(rows));
}

await main();
