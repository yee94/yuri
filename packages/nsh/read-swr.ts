/** Request policy for a retained display owner. The caller validates and publishes its domain snapshot. */
export function createReadSWR(scope: () => unknown, staleTime = 10_000, now = Date.now) {
  let fresh: { scope: unknown; at: number } | undefined;
  let flight: { scope: unknown; revision: number; result: Promise<void>; next?: Promise<void> } | undefined;
  let invalidation = 0;
  let suspension = 0;
  function markFresh(at = now()) { fresh = { scope: scope(), at }; }
  function isFresh() {
    if (!fresh || !Object.is(fresh.scope, scope())) return false;
    const age = now() - fresh.at;
    return age >= 0 && age < staleTime;
  }

  function load(read: (current: () => boolean) => Promise<boolean>, force = true): Promise<void> {
    const key = scope();
    if (flight && Object.is(flight.scope, key)) {
      if (flight.revision === invalidation) return flight.result;
      const previous = flight;
      const suspendedAtStart = suspension;
      const followUp = () => {
        if (Object.is(scope(), key) && suspension === suspendedAtStart) return load(read, force);
      };
      return previous.next ??= previous.result.then(followUp, followUp);
    }
    if (!force && isFresh()) return Promise.resolve();

    fresh = undefined;
    const revision = invalidation;
    const current = () => flight === request && Object.is(scope(), key);
    let start!: (read: Promise<void>) => void;
    const result = new Promise<void>(resolve => { start = resolve; })
      .finally(() => { if (flight === request) flight = undefined; });
    const request = { scope: key, revision, result };
    flight = request;
    start((async () => {
      if (current() && await read(current) && current() && invalidation === revision) fresh = { scope: key, at: now() };
    })());
    return result;
  }

  function invalidate() { fresh = undefined; invalidation++; }
  function suspend() {
    suspension++;
    if (flight) invalidate();
    flight = undefined;
  }
  return { load, invalidate, suspend, isFresh, markFresh };
}
