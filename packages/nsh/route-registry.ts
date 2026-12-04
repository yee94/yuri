type Tagged = { kind: string };

/** One renderer per route kind; a missing kind is a compile error, so new routes cannot be forgotten. */
export type RouteRenderers<R extends Tagged, C, V> = { [K in R['kind']]: (route: Extract<R, { kind: K }>, ctx: C) => V };

export type RouteStack<R> = { routes: () => readonly R[]; pop: (count?: number) => void };

/** Per-route facts every page needs; getters keep reads reactive when used inside JSX props. */
export type RouteContext = { readonly active: boolean; close: () => void };

export function routeContext<R>(stack: RouteStack<R>, route: R): RouteContext {
  const active = () => stack.routes().at(-1) === route;
  return { get active() { return active(); }, close() { if (active()) stack.pop(); } };
}

/** Build the NavStack render callback from a typed per-kind registry. */
export function createRouteRenderer<R extends Tagged, V>(stack: RouteStack<R>, renderers: RouteRenderers<R, RouteContext, V>) {
  return (route: R): V => (renderers[route.kind as R['kind']] as (route: R, ctx: RouteContext) => V)(route, routeContext(stack, route));
}
