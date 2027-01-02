import { describe, expect, it, vi } from 'vitest';
import type { Message } from './model';
import type { SwarmSessionOpenResult } from './swarm-catalog-client';
import {
  createSwarmTranscriptCache,
  createSwarmTranscriptPrefetcher,
  isSettledSwarmTextMessage,
  matchesMobileSwarmHistoryAccount,
  matchesMobileSwarmHistorySession,
  mobileSwarmHistoryCacheKey,
  parseMobileSwarmHistoryCacheKey,
  projectSettledSwarmTextMessages,
  type SwarmTranscriptCacheEntry,
  type SwarmTranscriptCacheKey,
  type SwarmTranscriptSessionPartition,
} from './swarm-transcript-cache';

function makeMessage(id: string, text: string): Message {
  return {
    id,
    role: 'assistant',
    text,
    reasoning: '',
    tools: [],
    cards: [],
    files: [],
    error: '',
  };
}

function makeKey(overrides: Partial<SwarmTranscriptCacheKey> = {}): SwarmTranscriptCacheKey {
  return {
    surface: 'desktop',
    accountScope: 'iss-1:acc-1:net-1',
    hostId: 'local',
    lease: 'lease-1',
    deviceId: 'dev-peer',
    instanceId: 'gw-peer',
    sid: 'sid-1',
    writerEpoch: 2,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<SwarmTranscriptCacheEntry> = {}): SwarmTranscriptCacheEntry {
  return {
    sid: 'sid-1',
    writerEpoch: 2,
    contentRevision: 5,
    pageDigest: 'a'.repeat(64),
    messages: [makeMessage('m1', 'hello')],
    next: 'cur-1',
    hasLoadedOlder: false,
    sourceDeviceName: 'Mac Studio',
    updatedAt: 1000,
    ...overrides,
  };
}

describe('swarm-transcript-cache', () => {
  it('isolates entries across surface, accountScope, hostId, lease, deviceId, instanceId, sid, and writerEpoch', () => {
    const cache = createSwarmTranscriptCache();
    const baseKey = makeKey();
    expect(cache.set(baseKey, makeEntry())).toBe(true);

    expect(cache.get(baseKey)?.messages[0]?.text).toBe('hello');
    expect(cache.get(makeKey({ surface: 'mobile' }))).toBeNull();
    expect(cache.get(makeKey({ accountScope: 'iss-2:acc-1:net-1' }))).toBeNull();
    expect(cache.get(makeKey({ hostId: 'ssh-host' }))).toBeNull();
    expect(cache.get(makeKey({ lease: 'lease-2' }))).toBeNull();
    expect(cache.get(makeKey({ deviceId: 'dev-other' }))).toBeNull();
    expect(cache.get(makeKey({ instanceId: 'gw-other' }))).toBeNull();
    expect(cache.get(makeKey({ sid: 'sid-2' }))).toBeNull();
    expect(cache.get(makeKey({ writerEpoch: 3 }))).toBeNull();
  });

  it('rejects incomplete keys or mismatched entry sid/writerEpoch', () => {
    const cache = createSwarmTranscriptCache();
    expect(cache.set(makeKey({ accountScope: '' }), makeEntry())).toBe(false);
    expect(cache.set(makeKey({ lease: '  ' }), makeEntry())).toBe(false);
    expect(cache.set(makeKey({ writerEpoch: 0 }), makeEntry({ writerEpoch: 0 }))).toBe(false);
    expect(cache.set(makeKey({ sid: 'sid-1' }), makeEntry({ sid: 'sid-other' }))).toBe(false);
    expect(cache.set(makeKey({ writerEpoch: 2 }), makeEntry({ writerEpoch: 3 }))).toBe(false);
    expect(cache.stats().entries).toBe(0);
  });

  it('enforces bounded entry count and byte-budget LRU eviction and rejects oversized entries', () => {
    const cache = createSwarmTranscriptCache({ maxEntries: 2, maxBytes: 8_192, maxItemBytes: 4_096 });
    const k1 = makeKey({ sid: 'sid-1' });
    const k2 = makeKey({ sid: 'sid-2' });
    const k3 = makeKey({ sid: 'sid-3' });

    expect(cache.set(k1, makeEntry({ sid: 'sid-1' }))).toBe(true);
    expect(cache.set(k2, makeEntry({ sid: 'sid-2' }))).toBe(true);
    // Touch k1 so k2 becomes LRU
    expect(cache.get(k1)).not.toBeNull();
    expect(cache.set(k3, makeEntry({ sid: 'sid-3' }))).toBe(true);

    expect(cache.get(k2)).toBeNull();
    expect(cache.get(k1)).not.toBeNull();
    expect(cache.get(k3)).not.toBeNull();
    expect(cache.stats().entries).toBe(2);

    // Oversized item is rejected and drops any prior entry for that key so stale data does not linger
    const huge = makeEntry({ sid: 'sid-1', messages: [makeMessage('m-big', 'x'.repeat(3_000))] });
    expect(cache.set(k1, huge)).toBe(false);
    expect(cache.get(k1)).toBeNull();
    expect(cache.stats().entries).toBe(1);
  });

  it('does not let a late window overwrite a newer transcript for the same writer', () => {
    const cache = createSwarmTranscriptCache();
    const key = makeKey();
    expect(cache.set(key, makeEntry({ contentRevision: 9 }))).toBe(true);
    expect(cache.set(key, makeEntry({ contentRevision: 8 }))).toBe(false);
    expect(cache.get(key)?.contentRevision).toBe(9);
  });

  it('clears pageDigest in place without losing messages, and supports session & scope invalidation', () => {
    const cache = createSwarmTranscriptCache();
    const kEpoch1 = makeKey({ writerEpoch: 1 });
    const kEpoch2 = makeKey({ writerEpoch: 2 });
    const kOtherAcc = makeKey({ accountScope: 'iss-other:acc-2:net-1', writerEpoch: 2 });

    cache.set(kEpoch1, makeEntry({ writerEpoch: 1, pageDigest: '1'.repeat(64) }));
    cache.set(kEpoch2, makeEntry({ writerEpoch: 2, pageDigest: '2'.repeat(64) }));
    cache.set(kOtherAcc, makeEntry({ writerEpoch: 2, pageDigest: '3'.repeat(64) }));

    cache.clearPageDigest(kEpoch2);
    expect(cache.get(kEpoch2)?.pageDigest).toBeUndefined();
    expect(cache.get(kEpoch2)?.messages).toHaveLength(1);

    // Invalidate older epochs for session while keeping epoch 2
    const { writerEpoch: _e, ...partition } = kEpoch2;
    expect(cache.invalidateSession(partition, 2)).toBe(1);
    expect(cache.get(kEpoch1)).toBeNull();
    expect(cache.get(kEpoch2)).not.toBeNull();
    expect(cache.get(kOtherAcc)).not.toBeNull();

    // Invalidate scope for account 1 leaves account 2 untouched
    expect(cache.invalidateScope({ surface: 'desktop', accountScope: 'iss-1:acc-1:net-1' })).toBe(1);
    expect(cache.get(kEpoch2)).toBeNull();
    expect(cache.get(kOtherAcc)).not.toBeNull();
  });

  it('skips prefetch when memory already holds the page, coalesces concurrent intents, bounds hover storms, and lets formal open join in-flight', async () => {
    let clock = 10_000;
    const cache = createSwarmTranscriptCache();
    const prefetcher = createSwarmTranscriptPrefetcher(cache, {
      maxConcurrentHover: 2,
      cooldownMs: 3_000,
      now: () => clock,
    });
    const part = (sid: string): SwarmTranscriptSessionPartition => ({
      surface: 'desktop',
      accountScope: 'iss-1:acc-1:net-1',
      hostId: 'local',
      lease: 'lease-1',
      deviceId: 'dev-peer',
      instanceId: 'gw-peer',
      sid,
    });
    const makeRes = (sid: string, text: string, overrides: Partial<SwarmSessionOpenResult> = {}): SwarmSessionOpenResult => ({
      sid,
      messages: [makeMessage(`m-${sid}`, text)],
      pageDigest: 'f'.repeat(64),
      unchanged: false,
      next: 'cur-prev',
      writerEpoch: 2,
      contentRevision: 7,
      eventCut: 9,
      liveState: { status: 'running', updatedAt: clock },
      readOnly: false,
      ...overrides,
    });

    // 1. Memory-first: already cached session skips network completely for both hover and press.
    cache.set(makeKey({ sid: 'sid-warm' }), makeEntry({ sid: 'sid-warm' }));
    const warmFetcher = vi.fn(async () => makeRes('sid-warm', 'remote'));
    expect(await prefetcher.prefetch({ partition: part('sid-warm'), writerEpoch: 2, mode: 'hover', fetcher: warmFetcher })).toBeNull();
    expect(await prefetcher.prefetch({ partition: part('sid-warm'), writerEpoch: 2, mode: 'press', fetcher: warmFetcher })).toBeNull();
    expect(warmFetcher).not.toHaveBeenCalled();

    // 2. Coalesce hover + press + formal open joinInflight into 1 single fetch; hover cap bounds rapid sweep to 2.
    let resolve1!: (v: SwarmSessionOpenResult) => void;
    let resolve2!: (v: SwarmSessionOpenResult) => void;
    let resolve3!: (v: SwarmSessionOpenResult) => void;
    const f1 = vi.fn(() => new Promise<SwarmSessionOpenResult>(r => { resolve1 = r; }));
    const f2 = vi.fn(() => new Promise<SwarmSessionOpenResult>(r => { resolve2 = r; }));
    const f3 = vi.fn(() => new Promise<SwarmSessionOpenResult>(r => { resolve3 = r; }));

    const p1a = prefetcher.prefetch({ partition: part('sid-1'), writerEpoch: 2, mode: 'hover', fetcher: f1 });
    const p1b = prefetcher.prefetch({ partition: part('sid-1'), writerEpoch: 2, mode: 'press', fetcher: f1 });
    const p2 = prefetcher.prefetch({ partition: part('sid-2'), writerEpoch: 2, mode: 'hover', fetcher: f2 });
    // 3rd concurrent hover is dropped to avoid sweep storm, but explicit press is allowed.
    expect(await prefetcher.prefetch({ partition: part('sid-3'), writerEpoch: 2, mode: 'hover', fetcher: f3 })).toBeNull();
    expect(f3).not.toHaveBeenCalled();
    const p3Press = prefetcher.prefetch({ partition: part('sid-3'), writerEpoch: 2, mode: 'press', fetcher: f3 });
    expect(f1).toHaveBeenCalledTimes(1);
    expect(f2).toHaveBeenCalledTimes(1);
    expect(f3).toHaveBeenCalledTimes(1);

    // Formal open joins sid-1 in-flight and receives full liveState from writer.
    const joined = prefetcher.joinInflight(part('sid-1'));
    expect(prefetcher.joinInflight(part('sid-1'), 3)).toBeNull();
    expect(joined).not.toBeNull();
    resolve1(makeRes('sid-1', 'from-writer'));
    const joinedRes = await joined!;
    expect(joinedRes.liveState?.status).toBe('running');
    expect((await p1a)?.messages[0]?.text).toBe('from-writer');
    expect((await p1b)?.messages[0]?.text).toBe('from-writer');
    // Cached in memory without liveState fields.
    const cached = cache.get(makeKey({ sid: 'sid-1' }));
    expect(cached?.messages[0]?.text).toBe('from-writer');
    expect(cached?.pageDigest).toBe('f'.repeat(64));
    expect('liveState' in (cached as unknown as Record<string, unknown>)).toBe(false);

    // 3. Scope invalidation during in-flight prevents late completion from polluting cache.
    expect(prefetcher.dropScope({ surface: 'desktop', accountScope: 'iss-1:acc-1:net-1' })).toBe(2);
    expect(prefetcher.joinInflight(part('sid-2'))).toBeNull();
    resolve2(makeRes('sid-2', 'stale-after-revoke'));
    resolve3(makeRes('sid-3', 'stale-after-revoke'));
    await Promise.all([p2, p3Press]);
    expect(cache.get(makeKey({ sid: 'sid-2' }))).toBeNull();
    expect(cache.get(makeKey({ sid: 'sid-3' }))).toBeNull();

    // 4. Failure cooldown throttles repeated hover on failing session, and 403/404 trigger invalidation callbacks.
    const failFetch = vi.fn(async () => {
      throw Object.assign(new Error('offline'), { code: 'session_source_unavailable', status: 503 });
    });
    expect(await prefetcher.prefetch({ partition: part('sid-fail'), mode: 'hover', fetcher: failFetch })).toBeNull();
    expect(await prefetcher.prefetch({ partition: part('sid-fail'), mode: 'hover', fetcher: failFetch })).toBeNull();
    expect(failFetch).toHaveBeenCalledTimes(1);
    clock += 3_001;
    expect(await prefetcher.prefetch({ partition: part('sid-fail'), mode: 'hover', fetcher: failFetch })).toBeNull();
    expect(failFetch).toHaveBeenCalledTimes(2);

    const onRevoked = vi.fn();
    cache.set(makeKey({ sid: 'sid-rev' }), makeEntry({ sid: 'sid-rev' }));
    await prefetcher.prefetch({
      partition: part('sid-rev-trigger'),
      mode: 'press',
      fetcher: async () => {
        throw Object.assign(new Error('revoked'), { code: 'revoked', status: 403 });
      },
      onRevoked,
    });
    expect(onRevoked).toHaveBeenCalledTimes(1);
    expect(cache.get(makeKey({ sid: 'sid-rev' }))).toBeNull();
  });

  it('builds strictly isolated mobile durable history keys and projects settled text only within bounds', () => {
    const key1 = mobileSwarmHistoryCacheKey({
      accountScope: 'iss-1:acc-1:net-1:yuri:phone-1:inst-1',
      membershipEpoch: 2,
      deviceId: 'dev-mac',
      instanceId: 'gw-mac',
      sid: 'sid-1',
      writerEpoch: 3,
    });
    expect(key1).not.toBeNull();
    expect(parseMobileSwarmHistoryCacheKey(key1!)).toEqual({
      accountScope: 'iss-1:acc-1:net-1:yuri:phone-1:inst-1',
      membershipEpoch: 2,
      deviceId: 'dev-mac',
      instanceId: 'gw-mac',
      sid: 'sid-1',
      writerEpoch: 3,
    });
    expect(matchesMobileSwarmHistoryAccount(key1!, 'iss-1:acc-1:net-1:yuri:phone-1:inst-1')).toBe(true);
    expect(matchesMobileSwarmHistoryAccount(key1!, 'iss-2:acc-1:net-1:yuri:phone-1:inst-1')).toBe(false);
    expect(
      matchesMobileSwarmHistorySession(
        key1!,
        { accountScope: 'iss-1:acc-1:net-1:yuri:phone-1:inst-1', deviceId: 'dev-mac', instanceId: 'gw-mac', sid: 'sid-1' },
        3,
      ),
    ).toBe(false);
    expect(
      matchesMobileSwarmHistorySession(
        key1!,
        { accountScope: 'iss-1:acc-1:net-1:yuri:phone-1:inst-1', deviceId: 'dev-mac', instanceId: 'gw-mac', sid: 'sid-1' },
        4,
      ),
    ).toBe(true);
    expect(
      mobileSwarmHistoryCacheKey({
        accountScope: '',
        membershipEpoch: 1,
        deviceId: 'dev-mac',
        instanceId: 'gw-mac',
        sid: 'sid-1',
        writerEpoch: 1,
      }),
    ).toBeNull();

    const streaming = new Set(['m-streaming']);
    const messages: Message[] = [
      { ...makeMessage('u1', 'User prompt'), role: 'user', time: { created: 100 } },
      {
        id: 'a-settled',
        role: 'assistant',
        text: 'Final answer',
        reasoning: 'Secret chain of thought',
        tools: [{ type: 'tool', name: 'bash', state: { status: 'completed', output: 'raw secret output' } }],
        cards: [{ type: 'card', title: 'diff' }],
        files: [{ type: 'file', uri: 'file:///secret.txt' }],
        error: '',
        finish: 'stop',
        time: { created: 101, completed: 105 },
        content: [{ type: 'text', text: 'Final answer' }],
        contextRaw: { secret: 'do-not-store' },
      },
      { ...makeMessage('m-streaming', 'Halfway...'), time: { created: 106, completed: 107 } },
      { ...makeMessage('a-unsettled', 'Still generating'), time: { created: 108 } },
      { ...makeMessage('a-tool-calls', 'Calling tool'), finish: 'tool-calls', time: { created: 109, completed: 110 } },
      {
        ...makeMessage('a-running-tool', 'Running tool'),
        tools: [{ type: 'tool', name: 'bash', state: { status: 'running' } }],
        time: { created: 111, completed: 112 },
      },
      { ...makeMessage('a-live', 'Context live'), contextLive: true, time: { created: 113, completed: 114 } },
      { ...makeMessage('a-error', 'Errored'), error: 'failed', time: { created: 115, completed: 116 } },
    ];

    expect(isSettledSwarmTextMessage(messages[1]!, streaming)).toBe(true);
    expect(isSettledSwarmTextMessage(messages[2]!, streaming)).toBe(false);
    expect(isSettledSwarmTextMessage(messages[3]!, streaming)).toBe(false);
    expect(isSettledSwarmTextMessage(messages[4]!, streaming)).toBe(false);
    expect(isSettledSwarmTextMessage(messages[5]!, streaming)).toBe(false);
    expect(isSettledSwarmTextMessage(messages[6]!, streaming)).toBe(false);
    expect(isSettledSwarmTextMessage(messages[7]!, streaming)).toBe(false);

    const projected = projectSettledSwarmTextMessages(messages, streaming, 2);
    expect(projected.map(m => m.id)).toEqual(['u1', 'a-settled']);
    expect(projected[1]).toEqual({
      id: 'a-settled',
      role: 'assistant',
      text: 'Final answer',
      reasoning: '',
      tools: [],
      cards: [],
      files: [],
      error: '',
      finish: 'stop',
      time: { created: 101, completed: 105 },
    });
    expect(projected[1]!.contextRaw).toBeUndefined();
    expect(projected[1]!.content).toBeUndefined();
  });
});
