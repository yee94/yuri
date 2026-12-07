export type ResourceRetirementOwner = { retire(): Promise<void> };
export type ResourceConnectionExit = { retireForConnection(retry: () => void): Promise<void> };

/** Only connection clears use this registry; ordinary navigation stays synchronous. */
export function createResourceConnectionClear<R>(nav: { routes(): readonly R[]; setRoutes(routes: R[]): void; popToRoot(): void }) {
  const owners = new Map<R, ResourceConnectionExit>();
  let generation = 0;
  return {
    register(route: R, owner: ResourceConnectionExit) { owners.set(route, owner); return () => { if (owners.get(route) === owner) owners.delete(route); }; },
    clear() {
      const exitGen = ++generation, captured = new Set(nav.routes().slice(1)), gates = [...captured].flatMap(r => owners.has(r) ? [owners.get(r)!] : []);
      if (!gates.length) { nav.popToRoot(); return; }
      let flight: Promise<void> | undefined;
      const retry = () => {
        if (generation !== exitGen || flight) return;
        flight = Promise.all(gates.map(o => o.retireForConnection(retry)))
          .then(() => { if (generation === exitGen) nav.setRoutes(nav.routes().filter(r => !captured.has(r))); })
          .catch(() => { /* Each captured page owns its visible error and retry. */ }).finally(() => { flight = undefined; });
      };
      retry();
    },
  };
}

/** Files routes keep their native page until the captured child has retired. */
export function createResourceRouteExit(input: { current(): boolean; pop(): void; changed(value: Readonly<{ pending: boolean; error: string }>): void }) {
  let owner: ResourceRetirementOwner | undefined, flight: Promise<void> | undefined, connectionRetry: (() => void) | undefined, pending = false, error = '', displayLive = true;
  const state = () => Object.freeze({ pending, error }), publish = () => { if (displayLive) input.changed(state()); };
  const requireOwner = () => { if (!owner) throw new Error('resource_retirement_owner_required'); return owner.retire(); };
  function run(start: () => Promise<void>, after?: () => void): Promise<void> {
    pending = true; error = '';
    try { flight = start(); } catch (cause) { flight = Promise.reject(cause); }
    flight = flight.then(() => { after?.(); }).catch(cause => { error = String(cause); throw cause; }).finally(() => { pending = false; flight = undefined; publish(); });
    publish(); return flight;
  }
  return {
    state, attach(value: ResourceRetirementOwner) { owner = value; },
    // Revoke the captured reader synchronously, before yielding to any completion.
    retireForConnection(retry: () => void): Promise<void> { connectionRetry = retry; return flight ?? run(requireOwner); },
    back(): Promise<void> {
      if (connectionRetry) { connectionRetry(); return Promise.resolve(); }
      return flight ?? (!displayLive || !input.current() ? Promise.resolve() : run(() => Promise.resolve().then(requireOwner), () => { if (displayLive && input.current()) input.pop(); }));
    },
    detachDisplay() {
      displayLive = false;
      // An external app teardown can remove a page without its Back action.
      // Preserve the retirement result in this owner even after its UI is gone.
      if (!flight && owner) flight = owner.retire().catch(cause => { error = String(cause); });
    },
  };
}
