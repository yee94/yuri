import { describe, expect, it } from 'vitest';
import { createWideNavigation, type WideNavigationStack } from './wide-navigation';

type R = { kind: 'root' } | { kind: 'chat'; id: string } | { kind: 'new-session' } | { kind: 'files'; path: string } | { kind: 'search' };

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
