import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as greetingArtwork from '../ui/src/lib/welcomeGreetingArtwork';

const root = path.dirname(fileURLToPath(import.meta.url));

type TestNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function jsx(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TestNode {
  return { type, props: props ?? {}, children: children.flat(Infinity) };
}

function collectNodes(value: unknown): TestNode[] {
  if (Array.isArray(value)) return value.flatMap(collectNodes);
  if (!value || typeof value !== 'object' || !('type' in value)) return [];
  const node = value as TestNode;
  if (node.type === 'If') {
    if (node.props.when) return node.children.flatMap(collectNodes);
    const fallback = node.props.else;
    return typeof fallback === 'function' ? collectNodes(fallback()) : collectNodes(fallback);
  }
  return [node, ...node.children.flatMap(collectNodes)];
}

function loadWelcomeHero(options?: {
  desktop?: boolean;
  dark?: boolean;
  hasThemeHeroSlot?: boolean;
  reduceMotion?: boolean;
  lifecycleState?: 'active' | 'inactive' | 'background';
}) {
  const desktop = options?.desktop ?? false;
  const dark = options?.dark ?? true;
  let hasSlot = options?.hasThemeHeroSlot ?? false;
  let reduced = options?.reduceMotion ?? false;
  let appLifecycle = options?.lifecycleState ?? 'active';
  const effects: Array<() => void | (() => void)> = [];
  const cleanups: Array<() => void> = [];
  const playCalls: Array<{ frames: unknown; opts: Record<string, unknown> }> = [];
  let stopCount = 0;

  const tokens: Record<string, string> = dark
    ? {
        foreground: '#f1ece8',
        'muted-foreground': '#9f9a96',
        card: '#1c1c1f',
      }
    : {
        foreground: '#1c1c1e',
        'muted-foreground': '#666461',
        card: '#ffffff',
      };

  const palette = dark
    ? {
        dark: true,
        foreground: '#DEDEDE',
        mutedForeground: '#848484',
        card: '#202020',
      }
    : {
        dark: false,
        foreground: '#1A1A1A',
        mutedForeground: '#868585',
        card: '#F4F4F7',
      };

  const signal = <T,>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, {
      set(next: T) {
        value = next;
      },
    });
  };

  const modules: Record<string, unknown> = {
    nsh: {
      cleanup: (fn: () => void) => {
        cleanups.push(fn);
      },
      computed: <T,>(fn: () => T) => fn,
      createMotion: () => ({
        style: {},
        play: (frames: unknown, opts: Record<string, unknown>) => {
          playCalls.push({ frames, opts });
        },
        stop: () => {
          stopCount += 1;
        },
      }),
      effect: (fn: () => void | (() => void)) => {
        effects.push(fn);
        fn();
      },
      Image: 'Image',
      lifecycle: () => appLifecycle,
      platform: { desktop, os: desktop ? 'macos' : 'ios' },
      reduceMotion: () => reduced,
      signal,
      untracked: <T,>(fn: () => T) => fn(),
      View: 'View',
    },
    './appearance-colors': {
      colorScheme: () => (dark ? 'dark' : 'light'),
      token: (name: string) => tokens[name] ?? '#000000',
    },
    './desktop-chrome-slot': {
      DesktopChromeSlot: 'DesktopChromeSlot',
      hasActiveChromeSlot: (slot: string) => slot === 'welcome.hero' && hasSlot,
    },
    './desktop-theme': {
      desktopPalette: () => palette,
    },
    '../ui/src/lib/welcomeGreetingArtwork': greetingArtwork,
  };

  const code = ts.transpileModule(readFileSync(path.join(root, 'welcome-hero-artwork.tsx'), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  vm.runInNewContext(code, {
    exports: exportsObj,
    jsx,
    If: 'If',
    require(id: string) {
      if (id in modules) return modules[id];
      throw new Error(`Unexpected import ${id}`);
    },
  });

  return {
    WelcomeHeroArtwork: exportsObj.WelcomeHeroArtwork as typeof import('./welcome-hero-artwork').WelcomeHeroArtwork,
    setHasSlot: (next: boolean) => {
      hasSlot = next;
    },
    setReduced: (next: boolean) => {
      reduced = next;
    },
    setLifecycle: (next: 'active' | 'inactive' | 'background') => {
      appLifecycle = next;
    },
    runEffects: () => effects.forEach(fn => fn()),
    unmount: () => cleanups.forEach(fn => fn()),
    playCalls,
    getStopCount: () => stopCount,
    signal,
    tokens,
    palette,
  };
}

describe('WelcomeHeroArtwork', () => {
  it('renders a default theme-adaptive SVG greeting with gentle float & sparkle motion on mobile when no welcome.hero slot is active', () => {
    const ctx = loadWelcomeHero({ desktop: false, dark: true, hasThemeHeroSlot: false });
    const nodes = collectNodes(ctx.WelcomeHeroArtwork({}));
    const img = nodes.find(n => n.type === 'Image' && n.props.testID === 'welcome-hero-default-artwork');
    const sparkleImg = nodes.find(n => n.type === 'Image' && n.props.testID === 'welcome-hero-default-sparkle');

    expect(img).toBeDefined();
    expect(img?.props.accessible).toBe(false);
    expect(img?.props.fadeDuration).toBe(0);
    expect(String(img?.props.src).startsWith('data:image/svg+xml,')).toBe(true);
    const svg = decodeURIComponent(String(img?.props.src).slice('data:image/svg+xml,'.length));
    expect(svg).toContain(ctx.tokens.foreground);
    expect(svg).toContain(ctx.tokens['muted-foreground']);
    expect(svg).toContain(ctx.tokens.card);
    expect((img?.props.style as Record<string, unknown>).width).toBe(140);
    expect((img?.props.style as Record<string, unknown>).height).toBe(102);

    expect(sparkleImg).toBeDefined();
    expect(sparkleImg?.props.fadeDuration).toBe(0);
    expect(ctx.playCalls.length).toBeGreaterThanOrEqual(2);
    expect(ctx.playCalls.some(call => call.opts.iterations === 'infinite')).toBe(true);

    const stopsBeforeUnmount = ctx.getStopCount();
    ctx.unmount();
    expect(ctx.getStopCount()).toBeGreaterThan(stopsBeforeUnmount);
  });

  it('respects reduceMotion by skipping ambient motion and twinkle overlay', () => {
    const ctx = loadWelcomeHero({ desktop: false, dark: true, reduceMotion: true });
    const nodes = collectNodes(ctx.WelcomeHeroArtwork({}));

    expect(nodes.some(n => n.props.testID === 'welcome-hero-default-artwork')).toBe(true);
    expect(nodes.some(n => n.props.testID === 'welcome-hero-default-sparkle')).toBe(false);
    expect(ctx.playCalls).toHaveLength(0);
  });

  it('delegates to DesktopChromeSlot when a theme or plugin registers welcome.hero without running default ambient motion', () => {
    const ctx = loadWelcomeHero({ desktop: false, dark: true, hasThemeHeroSlot: true });
    const active = () => true;
    const nodes = collectNodes(ctx.WelcomeHeroArtwork({ active, lazy: true }));

    expect(nodes.some(n => n.type === 'Image')).toBe(false);
    expect(ctx.playCalls).toHaveLength(0);
    const slot = nodes.find(n => n.type === 'DesktopChromeSlot');
    expect(slot).toBeDefined();
    expect(slot?.props.slot).toBe('welcome.hero');
    expect(slot?.props.active).toBe(active);
    expect(slot?.props.lazy).toBe(true);
  });

  it('uses desktopPalette on desktop and rotates greeting artwork when rotateActive re-enters true', () => {
    const ctx = loadWelcomeHero({ desktop: true, dark: false, hasThemeHeroSlot: false });
    const draftActive = ctx.signal(true);

    const initialTree = ctx.WelcomeHeroArtwork({ active: draftActive, rotateActive: draftActive });
    const initialImg = collectNodes(initialTree).find(n => n.props.testID === 'welcome-hero-default-artwork');
    expect(initialImg).toBeDefined();
    const firstSvg = decodeURIComponent(String(initialImg?.props.src).slice('data:image/svg+xml,'.length));
    expect(firstSvg).toContain(ctx.palette.foreground);
    expect(firstSvg).toContain(ctx.palette.card);
    expect((initialImg?.props.style as Record<string, unknown>).width).toBe(126);
    expect((initialImg?.props.style as Record<string, unknown>).height).toBe(92);

    // Transition active: true -> false -> true triggers a non-repeating rotation and replays entrance
    const playsBeforeRotate = ctx.playCalls.length;
    draftActive.set(false);
    ctx.runEffects();
    draftActive.set(true);
    ctx.runEffects();
    expect(ctx.playCalls.length).toBeGreaterThan(playsBeforeRotate);
  });

  it('selects deterministically when seedKey is provided for an existing empty session', () => {
    const ctx = loadWelcomeHero({ desktop: false, dark: true, hasThemeHeroSlot: false });
    const first = collectNodes(ctx.WelcomeHeroArtwork({ seedKey: () => 'ses_empty_42' })).find(
      n => n.props.testID === 'welcome-hero-default-artwork',
    );
    const second = collectNodes(ctx.WelcomeHeroArtwork({ seedKey: () => 'ses_empty_42' })).find(
      n => n.props.testID === 'welcome-hero-default-artwork',
    );
    expect(first?.props.src).toBe(second?.props.src);
  });

  it('keeps welcome hero motion and sparkle continuous across window blur/focus (active <-> inactive) and pauses only in background', () => {
    const ctx = loadWelcomeHero({ desktop: true, dark: true, lifecycleState: 'active' });
    const nodes = collectNodes(ctx.WelcomeHeroArtwork({ active: () => true }));
    expect(nodes.some(n => n.props.testID === 'welcome-hero-default-sparkle')).toBe(true);
    const initialPlays = ctx.playCalls.length;
    const initialStops = ctx.getStopCount();

    ctx.setLifecycle('inactive');
    ctx.runEffects();
    expect(ctx.playCalls).toHaveLength(initialPlays);
    expect(ctx.getStopCount()).toBe(initialStops);

    ctx.setLifecycle('active');
    ctx.runEffects();
    expect(ctx.playCalls).toHaveLength(initialPlays);
    expect(ctx.getStopCount()).toBe(initialStops);

    ctx.setLifecycle('background');
    ctx.runEffects();
    expect(ctx.getStopCount()).toBeGreaterThan(initialStops);
  });

  it('wraps animated greeting art in a motion-bleed opacity box while preserving outer footprint and Image size', () => {
    const ctx = loadWelcomeHero({ desktop: false, dark: true, hasThemeHeroSlot: false });
    const tree = ctx.WelcomeHeroArtwork({});
    const nodes = collectNodes(tree);
    const rootView = nodes.find(n => n.type === 'View');
    const rootStyle = rootView?.props.style as Record<string, unknown>;
    expect(rootStyle.width).toBe(140);
    expect(rootStyle.height).toBe(102);
    expect(rootStyle.opacity).toBeUndefined();

    const bleedView = nodes.find(
      n => n.type === 'View' && typeof (n.props.style as Record<string, unknown>)?.opacity === 'number',
    );
    const bleedStyle = bleedView?.props.style as Record<string, unknown>;
    expect(Number(bleedStyle.width)).toBeGreaterThan(140);
    expect(Number(bleedStyle.height)).toBeGreaterThan(102);
    expect(Number(bleedStyle.left)).toBeLessThan(0);
    expect(Number(bleedStyle.top)).toBeLessThan(0);

    const img = nodes.find(n => n.type === 'Image' && n.props.testID === 'welcome-hero-default-artwork');
    const imgStyle = img?.props.style as Record<string, unknown>;
    expect(imgStyle.width).toBe(140);
    expect(imgStyle.height).toBe(102);
    expect(imgStyle.left).toBe(-Number(bleedStyle.left));
    expect(imgStyle.top).toBe(-Number(bleedStyle.top));
  });

  it('wires WelcomeHeroArtwork into mobile new-session, mobile empty chat, and desktop new-session pages', () => {
    const mobileNewSession = readFileSync(path.join(root, 'new-session-page.tsx'), 'utf8');
    const mobileChat = readFileSync(path.join(root, 'chat-page.tsx'), 'utf8');
    const desktopNewSession = readFileSync(path.join(root, 'desktop-new-session.tsx'), 'utf8');

    expect(mobileNewSession).toContain('<WelcomeHeroArtwork');
    expect(mobileChat).toContain('<WelcomeHeroArtwork');
    expect(desktopNewSession).toContain('<WelcomeHeroArtwork');
  });
});
