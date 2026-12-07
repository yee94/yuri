import type { BtwCloseTicket, BtwOwner, BtwState } from './chat-btw-model';

export type BtwRoutePresentation<R> = { readonly route: R; readonly owner: BtwOwner; readonly closeTicket: BtwCloseTicket };

/**
 * Synchronizes a Chat's BtwOwner open/generation state with a NavStack `kind: 'btw'` route.
 * - User pop (back button / swipe gesture) closes only the captured owner + generation ticket.
 * - Programmatic close, owner retirement, or lease loss pops the stale route immediately.
 * - Never pushes duplicate routes for the same active presentation.
 */
export function createBtwRoutePresentation<R>(adapter: {
  findRoute: () => R | undefined; isSourceOnTop: () => boolean; createRoute: (owner: BtwOwner) => R;
  pushRoute: (route: R) => void; replaceRoute: (previous: R, next: R) => void; removeRoute: (route: R) => void;
}) {
  let presented: BtwRoutePresentation<R> | null = null, disposed = false;
  return {
    current: () => presented,
    sync(owner: BtwOwner | null, state: BtwState | null, active: boolean) {
      if (disposed) return;
      const existing = adapter.findRoute();
      if (presented && (!existing || existing !== presented.route)) { const prev = presented; presented = null; prev.owner.closePresentation(prev.closeTicket); }
      const latest = owner ? owner.snapshot() : state;
      if (active && owner && latest?.open === true) {
        if (!existing) {
          if (!adapter.isSourceOnTop()) return;
          const route = adapter.createRoute(owner);
          presented = { route, owner, closeTicket: owner.capturePresentation() }; adapter.pushRoute(route); return;
        }
        if (presented?.route !== existing || presented.owner !== owner || presented.closeTicket.generation !== latest.presentationGeneration) {
          const route = adapter.createRoute(owner);
          presented = { route, owner, closeTicket: owner.capturePresentation() }; adapter.replaceRoute(existing, route);
        }
        return;
      }
      if (existing) { presented = null; adapter.removeRoute(existing); }
    },
    dispose() { disposed = true; const existing = adapter.findRoute(); presented = null; if (existing) adapter.removeRoute(existing); },
  };
}
