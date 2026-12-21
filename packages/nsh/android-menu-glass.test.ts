import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  os: 'android',
  scheme: 'dark' as 'dark' | 'light',
  reduce: false,
  params: { androidGlass: true, glassMotion: true, menuMorph: true } as Record<string, unknown>,
}));

vi.mock('nsh', () => ({
  platform: { get os() { return state.os; }, version: '16' },
  host: { get params() { return state.params; }, on: () => () => {} },
  colorScheme: () => state.scheme,
  reduceMotion: () => state.reduce,
  token: (key: string) => key,
  effect: () => {},
  signal: <T,>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, { set(next: T) { value = next; } });
  },
}));

import { androidGlass, androidMenuMorph, androidMenuSurface } from './glass-surface';

describe('Android native menu glass & liquid morph surface contract', () => {
  test('menuMorph yields entry CSS transition to native spring while keeping exit transition', () => {
    state.os = 'android';
    state.scheme = 'dark';
    state.reduce = false;
    state.params = { androidGlass: true, glassMotion: true, menuMorph: true };
    androidGlass.set(true);

    expect(androidMenuMorph()).toBe(true);
    const openStyle = androidMenuSurface('top right', true);
    expect(openStyle.glassEffect).toBe('regular');
    expect(openStyle.glassTintColor).toBe('transparent');
    expect(openStyle.transitionProperty).toBeUndefined();
    expect(openStyle.transformOrigin).toBe('top right');

    const closeStyle = androidMenuSurface('top right', false);
    expect(closeStyle.transitionProperty).toBe('opacity, transform');
    expect(closeStyle.transitionDuration).toBe(140);
    expect(closeStyle.transformOrigin).toBe('top right');
  });

  test('HyperOS (glassMotion without menuMorph) keeps L4 tag and smooth CSS popover transition', () => {
    state.params = { androidGlass: true, glassMotion: true, menuMorph: false };
    androidGlass.set(true);

    expect(androidMenuMorph()).toBe(false);
    const openStyle = androidMenuSurface('top right', true);
    expect(openStyle.glassEffect).toBe('regular');
    expect(openStyle.glassTintColor).toBe('transparent');
    expect(openStyle.transitionProperty).toBe('opacity, transform');
    expect(openStyle.transitionDuration).toBe(210);
    expect(openStyle.transformOrigin).toBe('top right');

    const closeStyle = androidMenuSurface('top right', false);
    expect(closeStyle.transitionDuration).toBe(140);
  });

  test('reduced motion disables menuMorph and transitions while preserving glass surface', () => {
    state.params = { androidGlass: true, glassMotion: true, menuMorph: true };
    state.reduce = true;
    androidGlass.set(true);

    expect(androidMenuMorph()).toBe(false);
    const style = androidMenuSurface('top left', true);
    expect(style.glassEffect).toBe('regular');
    expect(style.glassTintColor).toBe('transparent');
    expect(style.transitionProperty).toBeUndefined();
  });

  test('non-glass Android omits glassTintColor and keeps raised fallback paint', () => {
    state.reduce = false;
    state.params = { androidGlass: false, glassMotion: false, menuMorph: false };
    androidGlass.set(false);

    expect(androidMenuMorph()).toBe(false);
    const style = androidMenuSurface('top right', true);
    expect(style.glassEffect).toBe('none');
    expect(style.glassTintColor).toBeUndefined();
    expect(style.backgroundColor).toContain('card');
  });

  test('wide/pad layout shares Android edge-to-edge detail headers and unified sidebar action menus', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const appSource = readFileSync(path.join(dir, 'application.tsx'), 'utf8');
    const sidebarSource = readFileSync(path.join(dir, 'wide-sidebar.tsx'), 'utf8');

    expect(appSource).toContain("const detailEdgeToEdge = () => platform.os === 'ios' || androidGlass();");
    expect(appSource).toContain('paddingTop: detailEdgeToEdge() ? 0 : safeArea().top');
    expect(appSource).toContain('topInset={detailEdgeToEdge() ? safeArea().top : 0}');

    expect(sidebarSource).toContain('<NativeActionMenuButton');
    expect(sidebarSource).toContain('testID="wide-sidebar-display-menu"');
    expect(sidebarSource).toContain('testID="wide-sidebar-instances"');
    expect(sidebarSource).not.toContain('showNativeActionSheet');
  });
});
