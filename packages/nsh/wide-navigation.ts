/** The subset of an NSH nav stack the two-pane navigation model reads and writes. */
export type WideNavigationStack<R> = { routes: () => readonly R[]; setRoutes(routes: R[]): void };

export type WideNavigationOptions<R> = {
  /** Full-page stack; its first route is Home. */
  main: WideNavigationStack<R>;
  /** Conversation stack shown beside Home while the layout is wide; empty on phones. */
  detail: WideNavigationStack<R>;
  /** Optional right side pane stack (sidechat, subagents, context) that replaces the left list while open. */
  side?: WideNavigationStack<R>;
  wide: () => boolean;
  /** Routes that live in the detail pane while wide (conversations and drafts). */
  isDetailRoute: (route: R) => boolean;
  /** Routes that belong to the right side pane when migrating from phone to wide. */
  isSideRoute?: (route: R) => boolean;
  /** Non-conversation routes shown in the detail pane while wide (e.g. assistants/schedules/usage); dropped instead of pushed to phone main on fold. */
  isWideOnlyDetailRoute?: (route: R) => boolean;
  /** Called for the top wide-only detail route dropped when folding back to phone layout. */
  onDropWideOnlyDetail?: (route: R) => void;
};

/**
 * Routing for the wide layout. Phones keep the single main stack; wide windows show
 * conversations in the detail stack beside Home, optional auxiliary routes (sidechat,
 * subagents, context) in the right side pane (closing the left list), and full pages over both panes.
 */
export function createWideNavigation<R>(options: WideNavigationOptions<R>) {
  const { main, detail, side, wide, isDetailRoute, isSideRoute, isWideOnlyDetailRoute, onDropWideOnlyDetail } = options;
  const home = () => main.routes()[0];
  const homeOnly = () => main.routes().length <= 1;
  const resetMain = () => { if (!homeOnly()) main.setRoutes([home()]); };
  const sideRoutes = () => side ? side.routes() : [];

  /** Opens a conversation in place of the current one (Back returns to Home on phones). */
  function showDetail(route: R) {
    if (!wide()) { main.setRoutes([home(), route]); return; }
    resetMain();
    if (side && side.routes().length) side.setRoutes([]);
    detail.setRoutes([route]);
  }

  /** Stacks a conversation over the current one. */
  function pushDetail(route: R) {
    if (!wide()) { main.setRoutes([...main.routes(), route]); return; }
    resetMain();
    detail.setRoutes([...detail.routes(), route]);
  }

  /** Returns to the parent conversation inside the detail pane; the last conversation stays. */
  function popDetail() {
    const routes = detail.routes();
    if (routes.length > 1) detail.setRoutes(routes.slice(0, -1));
  }

  /** Opens a sidechat, subagent, or context panel in the right side pane (pushes onto main on phones). */
  function showSide(route: R) {
    if (!wide() || !side) { main.setRoutes([...main.routes(), route]); return; }
    resetMain();
    side.setRoutes([route]);
  }

  /** Stacks a nested route (e.g. a grandchild subagent) inside the right side pane. */
  function pushSide(route: R) {
    if (!wide() || !side) { main.setRoutes([...main.routes(), route]); return; }
    resetMain();
    side.setRoutes([...side.routes(), route]);
  }

  /** Steps back inside the right side pane, closing it when its last route pops. */
  function popSide() {
    if (!side) return;
    const routes = side.routes();
    if (routes.length > 0) side.setRoutes(routes.slice(0, -1));
  }

  /** Closes the right side pane so the left session list can return. */
  function closeSide() {
    if (side && side.routes().length) side.setRoutes([]);
  }

  /** Replaces a route in whichever stack (side or main) currently holds it. */
  function replaceRoute(previous: R, next: R) {
    if (side && side.routes().includes(previous)) {
      side.setRoutes(side.routes().map(entry => entry === previous ? next : entry));
      return;
    }
    if (main.routes().includes(previous)) {
      main.setRoutes(main.routes().map(entry => entry === previous ? next : entry));
    }
  }

  /** Removes a route from whichever stack (side or main) currently holds it. */
  function removeRoute(route: R) {
    if (side && side.routes().includes(route)) {
      side.setRoutes(side.routes().filter(entry => entry !== route));
      return;
    }
    if (main.routes().includes(route)) {
      main.setRoutes(main.routes().filter(entry => entry !== route));
    }
  }

  function routeOnTop(route: R) {
    const routes = main.routes();
    if (!wide() || !homeOnly()) return routes.at(-1) === route;
    const sideTop = sideRoutes().at(-1);
    const detailTop = detail.routes().at(-1);
    if (sideTop !== undefined && route === sideTop) return true;
    if (detailTop !== undefined && route === detailTop) return true;
    return sideTop === undefined && route === home();
  }

  /** The focused route: a covering full page, else the side pane top, else the detail top, else Home. */
  function topRoute(): R | undefined {
    if (!wide() || !homeOnly()) return main.routes().at(-1);
    return sideRoutes().at(-1) ?? detail.routes().at(-1) ?? home();
  }

  /** Re-homes routes after the layout changes (fold/unfold) while preserving route identity. */
  function migrate() {
    const routes = main.routes();
    if (wide()) {
      const owns = (route: R) => isDetailRoute(route) || (!!side && !!isSideRoute?.(route));
      let last = -1;
      routes.forEach((route, index) => { if (index > 0 && owns(route)) last = index; });
      if (last < 0) return;
      const owned = routes.filter((route, index) => index > 0 && owns(route));
      if (side) {
        const firstDetail = owned.findIndex(isDetailRoute);
        if (firstDetail >= 0) {
          detail.setRoutes([owned[firstDetail]]);
          const trailing = owned.slice(firstDetail + 1);
          if (trailing.length || side.routes().length) side.setRoutes(trailing);
        } else if (owned.length) {
          side.setRoutes(owned);
        }
      } else {
        detail.setRoutes(owned);
      }
      main.setRoutes([routes[0], ...routes.slice(last + 1)]);
      return;
    }
    const pane = detail.routes();
    const right = sideRoutes();
    if (!pane.length && !right.length) return;
    const keptPane = isWideOnlyDetailRoute ? pane.filter(route => !isWideOnlyDetailRoute(route)) : pane;
    const droppedTop = isWideOnlyDetailRoute ? [...pane].reverse().find(isWideOnlyDetailRoute) : undefined;
    if (keptPane.length || right.length) main.setRoutes([routes[0], ...keptPane, ...right, ...routes.slice(1)]);
    if (pane.length) detail.setRoutes([]);
    if (side && right.length) side.setRoutes([]);
    if (droppedTop) onDropWideOnlyDetail?.(droppedTop);
  }

  return Object.freeze({ showDetail, pushDetail, popDetail, showSide, pushSide, popSide, closeSide, replaceRoute, removeRoute, routeOnTop, topRoute, migrate });
}
