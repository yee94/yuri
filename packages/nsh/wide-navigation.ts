/** The subset of an NSH nav stack the two-pane navigation model reads and writes. */
export type WideNavigationStack<R> = { routes: () => readonly R[]; setRoutes(routes: R[]): void };

export type WideNavigationOptions<R> = {
  /** Full-page stack; its first route is Home. */
  main: WideNavigationStack<R>;
  /** Conversation stack shown beside Home while the layout is wide; empty on phones. */
  detail: WideNavigationStack<R>;
  wide: () => boolean;
  /** Routes that live in the detail pane while wide (conversations and drafts). */
  isDetailRoute: (route: R) => boolean;
};

/**
 * Routing for the two-pane layout. Phones keep the single main stack; wide windows show
 * conversations in the detail stack beside Home and full pages over both panes.
 */
export function createWideNavigation<R>(options: WideNavigationOptions<R>) {
  const { main, detail, wide, isDetailRoute } = options;
  const home = () => main.routes()[0];
  const homeOnly = () => main.routes().length <= 1;
  const resetMain = () => { if (!homeOnly()) main.setRoutes([home()]); };

  /** Opens a conversation in place of the current one (Back returns to Home on phones). */
  function showDetail(route: R) {
    if (!wide()) { main.setRoutes([home(), route]); return; }
    resetMain();
    detail.setRoutes([route]);
  }

  /** Stacks a conversation over the current one (sub-agent sessions, search results). */
  function pushDetail(route: R) {
    if (!wide()) { main.setRoutes([...main.routes(), route]); return; }
    resetMain();
    detail.setRoutes([...detail.routes(), route]);
  }

  /** Returns to the parent conversation inside the pane; the last conversation stays. */
  function popDetail() {
    const routes = detail.routes();
    if (routes.length > 1) detail.setRoutes(routes.slice(0, -1));
  }

  function routeOnTop(route: R) {
    const routes = main.routes();
    if (!wide() || !homeOnly()) return routes.at(-1) === route;
    const top = detail.routes().at(-1);
    return route === home() || (top !== undefined && route === top);
  }

  /** The route the user is looking at: a covering full page, else the detail top, else Home. */
  function topRoute(): R | undefined {
    if (!wide() || !homeOnly()) return main.routes().at(-1);
    return detail.routes().at(-1) ?? home();
  }

  /** Re-homes routes after the layout changes (fold/unfold) while preserving route identity. */
  function migrate() {
    const routes = main.routes();
    if (wide()) {
      let last = -1;
      routes.forEach((route, index) => { if (index > 0 && isDetailRoute(route)) last = index; });
      if (last < 0) return;
      detail.setRoutes(routes.filter((route, index) => index > 0 && isDetailRoute(route)));
      main.setRoutes([routes[0], ...routes.slice(last + 1)]);
      return;
    }
    const pane = detail.routes();
    if (!pane.length) return;
    main.setRoutes([routes[0], ...pane, ...routes.slice(1)]);
    detail.setRoutes([]);
  }

  return Object.freeze({ showDetail, pushDetail, popDetail, routeOnTop, topRoute, migrate });
}
