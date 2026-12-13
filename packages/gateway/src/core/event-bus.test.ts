import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it, vi } from 'vitest';
import { buildGatewayConfig, GatewayConfig } from './config.ts';
import { CanonicalEventBus, CanonicalEventBusLive, observeCanonicalEvents } from './event-bus.ts';
import { SqliteManagerLive } from './sqlite.ts';

it('catches up a scoped consumer across pages before live delivery and isolates other subscribers', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-bus-'));
  const runtime = ManagedRuntime.make(CanonicalEventBusLive.pipe(
    Layer.provide(SqliteManagerLive),
    Layer.provide(Layer.succeed(GatewayConfig, buildGatewayConfig({ dataDir, runtime: 'test' }))),
  ));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const bus = await runtime.runPromise(Effect.gen(function* () { return yield* CanonicalEventBus; }));
    const publish = (value: number, persist = true) => bus.publishSync!({ type: 'test.update', properties: { value }, persist });
    const cursor = publish(-1).seq;
    for (let i = 0; i < 505; i++) publish(i);
    bus.publishSync!({ type: 'test.other' });
    const all: unknown[] = [], live: unknown[] = [];
    await runtime.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* observeCanonicalEvents(bus, { name: 'live', handle(event) { live.push(event.properties.value); } });
      yield* observeCanonicalEvents(bus, {
        name: 'catch-up', afterSeq: cursor, types: new Set(['test.update']),
        handle(event) {
          const value = event.properties.value;
          all.push(value);
          if (value === 0) publish(505);
          if (value === 500) publish(506, false);
          if (value === 507) throw new Error('isolated');
        },
      });
      publish(507);
      publish(508);
    })));
    publish(509);
    expect(all).toEqual(Array.from({ length: 509 }, (_, i) => i));
    expect(live).toEqual([505, 506, 507, 508]);
    expect(warn).toHaveBeenCalledWith('[catch-up] event handling failed');
  } finally {
    warn.mockRestore();
    await runtime.dispose();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
