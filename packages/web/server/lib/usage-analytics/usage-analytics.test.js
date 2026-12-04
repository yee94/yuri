import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createUsageAnalyticsStore,
  formatProviderLabel,
  normalizeModelId,
  normalizeProviderId,
  registerUsageAnalyticsRoutes,
} from './index.js';

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-usage-analytics-'));
  tempDirs.push(dir);
  return dir;
}

function createFakeOpenCodeDb(dbPath) {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      directory TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'assistant',
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX session_message_time_created_idx ON session_message (time_created);

    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      directory TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  return db;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe('usage-analytics normalization', () => {
  it('normalizes Magpie-encoded providers and model names cleanly', () => {
    expect(normalizeProviderId('magpie-remote-magpie%2Fcodex', 'codex/gpt-5.3-codex')).toBe('codex');
    expect(normalizeProviderId('magpie-us%2Fgroup', 'group/cc-claude-opus-4-5-20251101')).toBe('claude');
    expect(normalizeProviderId('anthropic', 'claude-sonnet-4-5')).toBe('claude');
    expect(formatProviderLabel('codex')).toBe('Codex');
    expect(formatProviderLabel('claude')).toBe('Claude');

    expect(normalizeModelId('group/cc-claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4.5');
    expect(normalizeModelId('codex/gpt-5.3-codex@1m')).toBe('gpt-5.3-codex');
    expect(normalizeModelId('agy-cli/gemini-2.5-pro[200k]')).toBe('gemini-2.5-pro');
  });
});

describe('usage-analytics store & routes', () => {
  it('aggregates v2 and v1 assistant turns, skips unsettled turns, and avoids double-counting on incremental sync', () => {
    const dir = makeTempDir();
    const srcPath = path.join(dir, 'opencode.db');
    const cachePath = path.join(dir, 'usage-analytics-cache.sqlite');
    const now = Date.UTC(2026, 4, 10, 12, 0, 0);

    const srcDb = createFakeOpenCodeDb(srcPath);
    srcDb.prepare('INSERT INTO session_v2 (id, directory) VALUES (?, ?)').run('ses_a', '/work/alpha');
    srcDb.prepare('INSERT INTO session_v2 (id, directory) VALUES (?, ?)').run('ses_b', '/work/beta');
    srcDb.prepare('INSERT INTO session (id, directory) VALUES (?, ?)').run('ses_legacy', '/work/legacy');

    const insertV2 = srcDb.prepare('INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)');
    // Settled Claude turn 2 hours ago (real OpenCode v2 omits "type" inside JSON data)
    insertV2.run('msg_1', 'ses_a', 'assistant', now - 2 * HOUR_MS, JSON.stringify({
      time: { created: now - 2 * HOUR_MS, completed: now - 2 * HOUR_MS + 3500 },
      agent: 'build',
      model: { providerID: 'magpie-us%2Fgroup', id: 'group/cc-claude-sonnet-4-5-20250929' },
      cost: 0.42,
      tokens: { input: 10000, output: 2000, reasoning: 500, cache: { read: 40000, write: 1000 } },
    }));
    // Settled Codex turn in same session_a 1 hour ago
    insertV2.run('msg_2', 'ses_a', 'assistant', now - 1 * HOUR_MS, JSON.stringify({
      time: { created: now - 1 * HOUR_MS, completed: now - 1 * HOUR_MS + 2000 },
      agent: 'plan',
      model: { providerID: 'magpie-remote-magpie%2Fcodex', id: 'codex/gpt-5.3-codex@1m' },
      cost: 0.18,
      tokens: { input: 5000, output: 1500, reasoning: 0, cache: { read: 15000, write: 0 } },
    }));
    // User message -> must be ignored
    insertV2.run('msg_user', 'ses_a', 'user', now - 1 * HOUR_MS, JSON.stringify({
      time: { created: now - 1 * HOUR_MS },
      text: 'hello',
    }));
    // Settled turn in previous 7d period (10 days ago) for comparison
    insertV2.run('msg_prev', 'ses_b', 'assistant', now - 10 * DAY_MS, JSON.stringify({
      time: { created: now - 10 * DAY_MS, completed: now - 10 * DAY_MS + 1000 },
      agent: 'build',
      model: { providerID: 'anthropic', id: 'claude-sonnet-4-5' },
      cost: 0.25,
      tokens: { input: 4000, output: 1000, reasoning: 0, cache: { read: 6000, write: 0 } },
    }));
    // Historical turn 25 days ago -> triggers backfill beyond initial 14d window
    insertV2.run('msg_old', 'ses_b', 'assistant', now - 25 * DAY_MS, JSON.stringify({
      time: { created: now - 25 * DAY_MS, completed: now - 25 * DAY_MS + 1000 },
      agent: 'build',
      model: { providerID: 'google', id: 'gemini-2.5-pro' },
      cost: 0.5,
      tokens: { input: 8000, output: 2000, reasoning: 0, cache: { read: 0, write: 0 } },
    }));
    // Unsettled in-flight streaming turn 10 seconds ago -> must NOT be ingested yet
    insertV2.run('msg_inflight', 'ses_a', 'assistant', now - 10 * 1000, JSON.stringify({
      time: { created: now - 10 * 1000 },
      model: { providerID: 'anthropic', id: 'claude-sonnet-4-5' },
      cost: 0.05,
      tokens: { input: 1000, output: 200, cache: { read: 0, write: 0 } },
    }));
    // Legacy v1 assistant message 3 days ago
    srcDb.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)').run(
      'v1_msg_1',
      'ses_legacy',
      now - 3 * DAY_MS,
      JSON.stringify({
        role: 'assistant',
        time: { created: now - 3 * DAY_MS, completed: now - 3 * DAY_MS + 1200 },
        providerID: 'deepseek',
        modelID: 'deepseek-reasoner',
        cost: 0.1,
        tokens: { input: 3000, output: 1000, reasoning: 500, cache: { read: 2000, write: 0 } },
      }),
    );

    const store = createUsageAnalyticsStore({
      cacheDbPath: cachePath,
      resolveSources: () => [{ path: srcPath, sizeBytes: 1024, mtimeMs: now }],
      nowProvider: () => now,
      autoScheduleBackfill: false,
    });

    const report7d = store.getAnalytics({ range: '7d', groupBy: 'provider', tzOffsetMinutes: 0 });
    expect(report7d.summary.turns).toBe(3); // msg_1, msg_2, v1_msg_1 (inflight skipped!)
    expect(report7d.summary.sessions).toBe(2); // ses_a (deduped across 2 providers!) + ses_legacy
    expect(report7d.summary.costUsd).toBeCloseTo(0.7, 4);
    expect(report7d.previousPeriod.costUsd).toBeCloseTo(0.25, 4);
    expect(report7d.previousPeriod.costDeltaPct).toBeCloseTo(180, 1);
    expect(report7d.meta.backfilling).toBe(true);
    expect(report7d.providers.map((p) => p.id)).toEqual(['claude', 'codex', 'deepseek']);

    // Force re-sync with same data -> counts must remain exact (no double counting)
    const report7dRepeat = store.getAnalytics({ range: '7d', refresh: true, tzOffsetMinutes: 0 });
    expect(report7dRepeat.summary.turns).toBe(3);
    expect(report7dRepeat.summary.costUsd).toBeCloseTo(0.7, 4);

    // Complete the in-flight message and re-sync -> picked up once
    srcDb.prepare('UPDATE session_message SET data = ? WHERE id = ?').run(
      JSON.stringify({
        type: 'assistant',
        time: { created: now - 10 * 1000, completed: now - 2 * 1000 },
        model: { providerID: 'anthropic', id: 'claude-sonnet-4-5' },
        cost: 0.05,
        tokens: { input: 1000, output: 200, cache: { read: 0, write: 0 } },
      }),
      'msg_inflight',
    );
    const reportAfterComplete = store.getAnalytics({ range: '7d', refresh: true, tzOffsetMinutes: 0 });
    expect(reportAfterComplete.summary.turns).toBe(4);
    expect(reportAfterComplete.summary.costUsd).toBeCloseTo(0.75, 4);

    // Run backfill chunk -> picks up 45d-old Gemini turn
    store.runBackfillChunk();
    const report90d = store.getAnalytics({ range: '90d', tzOffsetMinutes: 0 });
    expect(report90d.meta.backfilling).toBe(false);
    expect(report90d.providers.some((p) => p.id === 'gemini')).toBe(true);
    expect(report90d.summary.turns).toBe(6);

    // Provider filter narrows summary and heatmap accurately
    const claudeOnly = store.getAnalytics({ range: '7d', provider: 'claude', tzOffsetMinutes: 0 });
    expect(claudeOnly.summary.turns).toBe(2);
    expect(claudeOnly.summary.sessions).toBe(1);
    expect(claudeOnly.providers).toHaveLength(1);

    store.close();
    srcDb.close();
  });

  it('returns clean emptyReason when no OpenCode DB exists and wires Express route', async () => {
    const dir = makeTempDir();
    const store = createUsageAnalyticsStore({
      cacheDbPath: path.join(dir, 'empty-cache.sqlite'),
      resolveSources: () => [],
      autoScheduleBackfill: false,
    });

    const handlers = new Map();
    const fakeApp = {
      get: (route, handler) => handlers.set(route, handler),
    };
    registerUsageAnalyticsRoutes(fakeApp, { getUsageAnalyticsStore: async () => store });
    expect(handlers.has('/api/usage/analytics')).toBe(true);

    let statusCode = 200;
    let payload = null;
    const headers = {};
    const res = {
      setHeader: (k, v) => { headers[k] = v; },
      status: (code) => { statusCode = code; return res; },
      json: (body) => { payload = body; return res; },
    };

    await handlers.get('/api/usage/analytics')({ query: { range: '24h', groupBy: 'model' } }, res);
    expect(statusCode).toBe(200);
    expect(headers['Cache-Control']).toBe('no-store');
    expect(payload.meta.emptyReason).toBe('no_opencode_db');
    expect(payload.buckets.length).toBeGreaterThanOrEqual(24);
    expect(payload.heatmap).toHaveLength(371);

    store.close();
  });
});
