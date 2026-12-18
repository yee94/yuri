/** Request policy for a retained display owner. The caller validates and publishes its domain snapshot. */
export function createReadSWR(scope: () => unknown, staleTime = 10_000, now = Date.now) {
  let fresh: { scope: unknown; at: number } | undefined;
  let flight: {
    scope: unknown;
    revision: number;
    result: Promise<void>;
    next?: Promise<void>;
    nextRead?: (current: () => boolean) => Promise<boolean>;
    nextForce?: boolean;
  } | undefined;
  let invalidation = 0, suspension = 0;
  const markFresh = (at = now()) => { fresh = { scope: scope(), at }; };
  const isFresh = () => { const age = fresh && Object.is(fresh.scope, scope()) ? now() - fresh.at : -1; return age >= 0 && age < staleTime; };
  const invalidate = () => { fresh = undefined; invalidation++; };
  const suspend = () => { suspension++; if (flight) invalidate(); flight = undefined; };
  function load(read: (current: () => boolean) => Promise<boolean>, force = true): Promise<void> {
    const key = scope();
    if (flight && Object.is(flight.scope, key)) {
      if (flight.revision === invalidation) return flight.result;
      const previous = flight, suspendedAtStart = suspension;
      previous.nextRead = read;
      previous.nextForce = Boolean(previous.nextForce || force);
      const followUp = () =>
        Object.is(scope(), key) && suspension === suspendedAtStart
          ? load(previous.nextRead!, previous.nextForce!)
          : undefined;
      return previous.next ??= previous.result.then(followUp, followUp);
    }
    if (!force && isFresh()) return Promise.resolve();
    fresh = undefined;
    const revision = invalidation, current = () => flight === request && Object.is(scope(), key);
    let start!: (read: Promise<void>) => void;
    const result = new Promise<void>(resolve => { start = resolve; }).finally(() => { if (flight === request) flight = undefined; });
    const request = { scope: key, revision, result };
    flight = request;
    start((async () => { if (current() && await read(current) && current() && invalidation === revision) fresh = { scope: key, at: now() }; })());
    return result;
  }
  return { load, invalidate, suspend, isFresh, markFresh };
}
