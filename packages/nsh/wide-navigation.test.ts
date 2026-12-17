import { describe, expect, it } from 'vitest';
import { createWideNavigation, type WideNavigationStack } from './wide-navigation';

type R = { kind: 'root' } | { kind: 'chat'; id: string } | { kind: 'new-session' } | { kind: 'btw'; id: string } | { kind: 'context-usage'; id: string } | { kind: 'files'; path: string } | { kind: 'search' };

function stack(initial: R[]): WideNavigationStack<R> & { writes: number } {
  let routes: readonly R[] = initial;
  const s = { writes: 0, routes: () => routes, setRoutes(next: R[]) { s.writes++; routes = next; } };
  return s;
}

function setup(options: { wide: boolean; main?: R[]; detail?: R[] }) {
  const main = stack(options.main ?? [{ kind: 'root' }]), detail = stack(options.detail ?? []);
  const root = main.routes()[0];
  let wide = options.wide;
  const navigation = createWideNavigation<R>({ main, detail, wide: () => wide, isDetailRoute: route => route.kind === 'chat' || route.kind === 'new-session' });
  return { root, main, detail, navigation, setWide: (value: boolean) => { wide = value; } };
}

describe('showDetail', () => {
  it('replaces everything above Home with the conversation on a phone', () => {
    const files: R = { kind: 'files', path: '/a' };
    const { root, main, detail, navigation } = setup({ wide: false, main: [{ kind: 'root' }, { kind: 'chat', id: 'a' }, files] });
    const chat: R = { kind: 'chat', id: 'b' };
    navigation.showDetail(chat);
    expect(main.routes()).toEqual([root, chat]);
    expect(main.routes()[0]).toBe(root);
    expect(detail.routes()).toEqual([]);
  });

  it('puts the conversation in the detail pane and closes full pages over Home when wide', () => {
    const { root, main, detail, navigation } = setup({ wide: true, detail: [{ kind: 'chat', id: 'a' }, { kind: 'chat', id: 'child' }] });
    main.setRoutes([root, { kind: 'search' }]);
    const chat: R = { kind: 'chat', id: 'b' };
    navigation.showDetail(chat);
    expect(main.routes()).toEqual([root]);
    expect(main.routes()[0]).toBe(root);
    expect(detail.routes()).toEqual([chat]);
  });
});

describe('pushDetail', () => {
  it('stacks a child conversation over its parent inside the detail pane when wide', () => {
    const parent: R = { kind: 'chat', id: 'parent' };
    const { root, main, detail, navigation } = setup({ wide: true, detail: [parent] });
    const child: R = { kind: 'chat', id: 'child' };
    navigation.pushDetail(child);
    expect(detail.routes()).toEqual([parent, child]);
    expect(main.routes()).toEqual([root]);
  });

  it('pushes onto the main stack on a phone', () => {
    const parent: R = { kind: 'chat', id: 'parent' };
    const { root, main, navigation } = setup({ wide: false, main: [{ kind: 'root' }, parent] });
    const child: R = { kind: 'chat', id: 'child' };
    navigation.pushDetail(child);
    expect(main.routes()).toEqual([root, parent, child]);
    expect(main.routes()[0]).toBe(root);
  });
});

describe('popDetail', () => {
  it('returns to the parent conversation inside the pane and never empties it', () => {
    const parent: R = { kind: 'chat', id: 'parent' }, child: R = { kind: 'chat', id: 'child' };
    const { detail, navigation } = setup({ wide: true, detail: [parent, child] });
    navigation.popDetail();
    expect(detail.routes()).toEqual([parent]);
    navigation.popDetail();
    expect(detail.routes()).toEqual([parent]);
  });
});

describe('routeOnTop', () => {
  it('treats the top detail route as on top while no full page covers Home', () => {
    const parent: R = { kind: 'chat', id: 'parent' }, child: R = { kind: 'chat', id: 'child' };
    const { root, main, navigation } = setup({ wide: true, detail: [parent, child] });
    expect(navigation.routeOnTop(child)).toBe(true);
    expect(navigation.routeOnTop(parent)).toBe(false);
    expect(navigation.routeOnTop(root)).toBe(true);
    const files: R = { kind: 'files', path: '/a' };
    main.setRoutes([root, files]);
    expect(navigation.routeOnTop(child)).toBe(false);
    expect(navigation.routeOnTop(root)).toBe(false);
    expect(navigation.routeOnTop(files)).toBe(true);
  });

  it('uses only the main stack on a phone', () => {
    const chat: R = { kind: 'chat', id: 'a' };
    const { navigation } = setup({ wide: false, main: [{ kind: 'root' }, chat] });
    expect(navigation.routeOnTop(chat)).toBe(true);
  });
});

describe('topRoute', () => {
  it('reports the covering full page, then the detail top, then Home', () => {
    const chat: R = { kind: 'chat', id: 'a' };
    const { root, main, navigation } = setup({ wide: true, detail: [chat] });
    expect(navigation.topRoute()).toBe(chat);
    const files: R = { kind: 'files', path: '/a' };
    main.setRoutes([root, files]);
    expect(navigation.topRoute()).toBe(files);
    const empty = setup({ wide: true });
    expect(empty.navigation.topRoute()).toBe(empty.root);
  });
});

describe('migrate', () => {
  it('moves conversations into the detail pane on unfold and keeps pages opened from them over Home', () => {
    const root: R = { kind: 'root' }, chat: R = { kind: 'chat', id: 'a' }, files: R = { kind: 'files', path: '/a' };
    const { main, detail, navigation, setWide } = setup({ wide: false, main: [root, chat, files] });
    setWide(true);
    navigation.migrate();
    expect(detail.routes()).toEqual([chat]);
    expect(detail.routes()[0]).toBe(chat);
    expect(main.routes()).toEqual([root, files]);
    expect(main.routes()[0]).toBe(root);
  });

  it('drops pages that were underneath the conversation, since the pane now shows it beside Home', () => {
    const root: R = { kind: 'root' }, search: R = { kind: 'search' }, chat: R = { kind: 'chat', id: 'a' }, child: R = { kind: 'chat', id: 'child' };
    const { main, detail, navigation, setWide } = setup({ wide: false, main: [root, search, chat, child] });
    setWide(true);
    navigation.migrate();
    expect(detail.routes()).toEqual([chat, child]);
    expect(main.routes()).toEqual([root]);
  });

  it('leaves the detail pane untouched when unfolding over pages without a conversation', () => {
    const root: R = { kind: 'root' }, files: R = { kind: 'files', path: '/a' }, previous: R = { kind: 'chat', id: 'kept' };
    const { main, detail, navigation, setWide } = setup({ wide: false, main: [root, files], detail: [previous] });
    setWide(true);
    navigation.migrate();
    expect(main.routes()).toEqual([root, files]);
    expect(detail.routes()).toEqual([previous]);
  });

  it('restores the phone stack in reading order on fold and empties the pane', () => {
    const root: R = { kind: 'root' }, chat: R = { kind: 'chat', id: 'a' }, child: R = { kind: 'chat', id: 'child' }, files: R = { kind: 'files', path: '/a' };
    const { main, detail, navigation, setWide } = setup({ wide: true, main: [root, files], detail: [chat, child] });
    setWide(false);
    navigation.migrate();
    expect(main.routes()).toEqual([root, chat, child, files]);
    expect(main.routes()[1]).toBe(chat);
    expect(detail.routes()).toEqual([]);
  });

  it('does not write either stack when the layout already matches', () => {
    const chat: R = { kind: 'chat', id: 'a' };
    const { main, detail, navigation } = setup({ wide: true, detail: [chat] });
    const before = { main: main.writes, detail: detail.writes };
    navigation.migrate();
    expect({ main: main.writes, detail: detail.writes }).toEqual(before);
  });
});

describe('right side pane (sidechat / subagent)', () => {
  function setupWithSide(options: { wide: boolean; main?: R[]; detail?: R[]; side?: R[] }) {
    const main = stack(options.main ?? [{ kind: 'root' }]), detail = stack(options.detail ?? []), side = stack(options.side ?? []);
    const root = main.routes()[0];
    let wide = options.wide;
    const navigation = createWideNavigation<R>({
      main, detail, side, wide: () => wide,
      isDetailRoute: route => route.kind === 'chat' || route.kind === 'new-session',
      isSideRoute: route => route.kind === 'btw' || route.kind === 'context-usage',
    });
    return { root, main, detail, side, navigation, setWide: (value: boolean) => { wide = value; } };
  }

  it('opens sidechat or subagent in the side pane while keeping the main chat in detail, and keeps both on top', () => {
    const mainChat: R = { kind: 'chat', id: 'main' }, btw: R = { kind: 'btw', id: '1' }, sub: R = { kind: 'chat', id: 'sub' };
    const { root, main, detail, side, navigation } = setupWithSide({ wide: true, detail: [mainChat] });
    navigation.showSide(btw);
    expect(side.routes()).toEqual([btw]);
    expect(detail.routes()).toEqual([mainChat]);
    expect(navigation.routeOnTop(mainChat)).toBe(true);
    expect(navigation.routeOnTop(btw)).toBe(true);
    expect(navigation.routeOnTop(root)).toBe(false);
    expect(navigation.topRoute()).toBe(btw);

    // Opening a subagent from main chat replaces the side pane cleanly.
    navigation.showSide(sub);
    expect(side.routes()).toEqual([sub]);
    expect(navigation.routeOnTop(mainChat)).toBe(true);
    expect(navigation.routeOnTop(sub)).toBe(true);

    // Nested subagent stacks inside the side pane; popSide goes back, then closes the side pane.
    const grand: R = { kind: 'chat', id: 'grand' };
    navigation.pushSide(grand);
    expect(side.routes()).toEqual([sub, grand]);
    expect(navigation.routeOnTop(grand)).toBe(true);
    expect(navigation.routeOnTop(sub)).toBe(false);
    expect(navigation.routeOnTop(mainChat)).toBe(true);
    navigation.popSide();
    expect(side.routes()).toEqual([sub]);
    navigation.popSide();
    expect(side.routes()).toEqual([]);
    expect(navigation.routeOnTop(root)).toBe(true);
    expect(navigation.routeOnTop(mainChat)).toBe(true);
    expect(navigation.topRoute()).toBe(mainChat);

    // Covering main page suspends both panes.
    const files: R = { kind: 'files', path: '/a' };
    navigation.showSide(sub);
    main.setRoutes([root, files]);
    expect(navigation.routeOnTop(mainChat)).toBe(false);
    expect(navigation.routeOnTop(sub)).toBe(false);
    expect(navigation.routeOnTop(files)).toBe(true);
    expect(navigation.topRoute()).toBe(files);
  });

  it('closes the side pane when switching the main conversation via showDetail or closeSide', () => {
    const a: R = { kind: 'chat', id: 'a' }, b: R = { kind: 'chat', id: 'b' }, sub: R = { kind: 'chat', id: 'sub' };
    const { detail, side, navigation } = setupWithSide({ wide: true, detail: [a], side: [sub] });
    navigation.showDetail(b);
    expect(detail.routes()).toEqual([b]);
    expect(side.routes()).toEqual([]);
    navigation.showSide(sub);
    navigation.closeSide();
    expect(side.routes()).toEqual([]);
  });

  it('falls back to pushing onto the main stack on phones', () => {
    const mainChat: R = { kind: 'chat', id: 'main' }, btw: R = { kind: 'btw', id: '1' };
    const { root, main, side, navigation } = setupWithSide({ wide: false, main: [{ kind: 'root' }, mainChat] });
    navigation.showSide(btw);
    expect(main.routes()).toEqual([root, mainChat, btw]);
    expect(side.routes()).toEqual([]);
    const btw2: R = { kind: 'btw', id: '2' };
    navigation.replaceRoute(btw, btw2);
    expect(main.routes()).toEqual([root, mainChat, btw2]);
    navigation.removeRoute(btw2);
    expect(main.routes()).toEqual([root, mainChat]);
  });

  it('replaces and removes routes inside the side pane when wide', () => {
    const mainChat: R = { kind: 'chat', id: 'main' }, btw1: R = { kind: 'btw', id: '1' }, btw2: R = { kind: 'btw', id: '2' };
    const { side, navigation } = setupWithSide({ wide: true, detail: [mainChat] });
    navigation.showSide(btw1);
    navigation.replaceRoute(btw1, btw2);
    expect(side.routes()).toEqual([btw2]);
    navigation.removeRoute(btw2);
    expect(side.routes()).toEqual([]);
  });

  it('migrates sidechat and subagents cleanly across fold and unfold', () => {
    const root: R = { kind: 'root' }, mainChat: R = { kind: 'chat', id: 'main' }, btw: R = { kind: 'btw', id: '1' }, files: R = { kind: 'files', path: '/a' };
    const { main, detail, side, navigation, setWide } = setupWithSide({ wide: false, main: [root, mainChat, btw, files] });
    setWide(true);
    navigation.migrate();
    expect(detail.routes()).toEqual([mainChat]);
    expect(side.routes()).toEqual([btw]);
    expect(main.routes()).toEqual([root, files]);

    // Fold back restores the phone stack order.
    setWide(false);
    navigation.migrate();
    expect(main.routes()).toEqual([root, mainChat, btw, files]);
    expect(detail.routes()).toEqual([]);
    expect(side.routes()).toEqual([]);

    // Unfold with a parent chat + child subagent places parent in detail and child in side.
    const sub: R = { kind: 'chat', id: 'sub' };
    main.setRoutes([root, mainChat, sub]);
    setWide(true);
    navigation.migrate();
    expect(detail.routes()).toEqual([mainChat]);
    expect(side.routes()).toEqual([sub]);
    expect(main.routes()).toEqual([root]);
  });

  it('drops wide-only detail routes (assistant/scheduled/usage) instead of pushing them onto the phone main stack on fold', () => {
    type Extended = R | { kind: 'assistant-home' };
    const main = stack([{ kind: 'root' }]) as unknown as WideNavigationStack<Extended>;
    const detail = stack([]) as unknown as WideNavigationStack<Extended>;
    const side = stack([]) as unknown as WideNavigationStack<Extended>;
    let wide = true;
    const dropped: Extended[] = [];
    const navigation = createWideNavigation<Extended>({
      main, detail, side, wide: () => wide,
      isDetailRoute: route => route.kind === 'chat' || route.kind === 'new-session',
      isSideRoute: route => route.kind === 'btw' || route.kind === 'context-usage',
      isWideOnlyDetailRoute: route => route.kind === 'assistant-home',
      onDropWideOnlyDetail: route => { dropped.push(route); },
    });
    const assistants: Extended = { kind: 'assistant-home' };
    navigation.showDetail(assistants);
    expect(detail.routes()).toEqual([assistants]);
    wide = false;
    navigation.migrate();
    expect(detail.routes()).toEqual([]);
    expect(main.routes()).toEqual([{ kind: 'root' }]);
    expect(dropped).toEqual([assistants]);
  });
});
