import { describe, expect, it } from 'vitest';
import { createObservationBus, sanitizeObservationReason, type NetworkObservationEvent } from './observability.ts';

describe('createObservationBus (T6 observability)', () => {
  it('YR10 preserves only bounded route evidence and keeps unknown costs absent', () => {
    const bus = createObservationBus();
    const sample = { kind: 'route_evaluated', streamId: 's1', goal: 'bulk', decision: 'retained',
      relayCount: 2, candidateCount: 3, sampleAgeMs: 0, rttMs: 14.5, goodputBps: 98231,
      attemptRef: 'a1', routeRef: 'r2', confidence: 'high', queueMs: 1 } as const;
    bus.emit(sample);
    expect(bus.snapshot()[0]).toMatchObject(sample);
    bus.emit({ ...sample, routeRef: 'https://example.invalid/secret', attemptRef: 'a'.repeat(500),
      relayCount: 3, rttMs: Infinity, goodputBps: -1, queueMs: NaN, goal: 'token=private' });
    for (const field of ['routeRef','attemptRef','relayCount','rttMs','goodputBps','queueMs','goal']) {
      expect(bus.snapshot()[1]).not.toHaveProperty(field);
    }
  });

  it('records sanitized lifecycle events keyed by streamId with byte counters and handshake latency', () => {
    const bus = createObservationBus({ maxEvents: 16 });
    const received: NetworkObservationEvent[] = [];
    const unsubscribe = bus.subscribe((event) => received.push(event));

    bus.emit({
      streamId: 'stream-1',
      kind: 'selected',
      service: 'catalog',
      peerAlias: 'dev-macbook',
      pathKind: 'direct_tcp',
      reason: 'local_preferred',
    });
    bus.emit({
      streamId: 'stream-1',
      kind: 'ready',
      service: 'catalog',
      peerAlias: 'dev-macbook',
      pathKind: 'direct_tcp',
      handshakeMs: 14,
      businessBytesSent: 0,
      wireBytesSent: 128,
    });
    bus.emit({
      streamId: 'stream-1',
      kind: 'route_changed',
      service: 'catalog',
      peerAlias: 'dev-macbook',
      previousPathKind: 'direct_tcp',
      pathKind: 'relay',
      reason: 'network_switch',
    });
    bus.emit({
      streamId: 'stream-1',
      kind: 'closed',
      service: 'catalog',
      peerAlias: 'dev-macbook',
      pathKind: 'relay',
      businessBytesSent: 1024,
      businessBytesReceived: 2048,
      wireBytesSent: 1180,
      wireBytesReceived: 2200,
      retransmits: 1,
      queueDepth: 0,
    });

    unsubscribe();

    expect(received).toHaveLength(4);
    expect(received.map((e) => e.kind)).toEqual(['selected', 'ready', 'route_changed', 'closed']);
    expect(received[1]!.handshakeMs).toBe(14);
    expect(received[2]!.previousPathKind).toBe('direct_tcp');
    expect(received[2]!.pathKind).toBe('relay');
    expect(received[3]!.businessBytesSent).toBe(1024);
    expect(received[3]!.wireBytesReceived).toBe(2200);
    expect(bus.snapshot()).toHaveLength(4);
  });

  it('redacts URLs, raw filesystem paths, bearer tokens, login ticket URIs, and secret credentials from reasons and aliases', () => {
    const ticketHex = 'd'.repeat(64);
    const issuerHex = 'a'.repeat(64);
    const dirtyReason =
      `dial failed for https://secret.internal:8443/v1/chat?token=sk-live-123456 at /Users/alice/private/key.pem with Bearer eyJhbGciOiJIUzI1NiJ9.abc.def and yuri://login?issuer=${issuerHex}&ticket=${ticketHex} ticket=${ticketHex}`;
    const cleaned = sanitizeObservationReason(dirtyReason);
    expect(cleaned).not.toContain('sk-live-123456');
    expect(cleaned).not.toContain('https://secret.internal');
    expect(cleaned).not.toContain('/Users/alice/private/key.pem');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleaned).not.toContain(ticketHex);
    expect(cleaned).not.toContain('yuri://login');

    const bus = createObservationBus({ maxEvents: 8 });
    bus.emit({
      streamId: 's-2',
      kind: 'degraded',
      service: 'provider',
      peerAlias: 'C:\\Users\\bob\\secrets.key',
      reason: dirtyReason,
    });

    const [event] = bus.snapshot();
    expect(event!.peerAlias).not.toContain('C:\\Users\\bob');
    expect(event!.reason).not.toContain('sk-live-123456');
    expect(event!.reason).not.toContain('/Users/alice');
  });

  it('enforces bounded ring buffer retention and coalesces rate/degraded samples while never dropping revoked or closed events', () => {
    const bus = createObservationBus({ maxEvents: 5, coalesceDegradedWindowMs: 500 });
    const received: NetworkObservationEvent[] = [];
    bus.subscribe((event) => received.push(event));

    // Rapid degraded samples for same stream within coalesce window should coalesce
    bus.emit({ streamId: 's-3', kind: 'degraded', service: 'session', reason: 'loss', retransmits: 1, timestamp: 1000 });
    bus.emit({ streamId: 's-3', kind: 'degraded', service: 'session', reason: 'loss', retransmits: 2, timestamp: 1050 });
    bus.emit({ streamId: 's-3', kind: 'degraded', service: 'session', reason: 'loss', retransmits: 3, timestamp: 1100 });
    // Revoked and closed must NEVER be dropped
    bus.emit({ streamId: 's-3', kind: 'revoked', service: 'session', reason: 'device_revoked', timestamp: 1120 });
    bus.emit({ streamId: 's-3', kind: 'closed', service: 'session', reason: 'device_revoked', timestamp: 1121 });

    expect(received.filter((e) => e.kind === 'degraded')).toHaveLength(1);
    expect(received.some((e) => e.kind === 'revoked')).toBe(true);
    expect(received.some((e) => e.kind === 'closed')).toBe(true);

    // Fill past maxEvents=5 to verify bounded retention
    for (let i = 0; i < 10; i++) {
      bus.emit({ streamId: `fill-${i}`, kind: 'selected', service: 'catalog', timestamp: 2000 + i });
    }
    expect(bus.snapshot().length).toBeLessThanOrEqual(5);

    // Closing bus stops all further callbacks
    bus.close();
    const countBefore = received.length;
    bus.emit({ streamId: 'after-close', kind: 'closed', service: 'catalog', timestamp: 3000 });
    expect(received.length).toBe(countBefore);
  });
});
