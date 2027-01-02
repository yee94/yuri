import { describe, expect, it } from 'vitest';
import type { Message } from './model';
import {
  createSwarmTranscriptCache,
  type SwarmTranscriptCacheEntry,
  type SwarmTranscriptCacheKey,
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
});
