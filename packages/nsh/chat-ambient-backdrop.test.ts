import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as backdropModel from '../ui/src/lib/chatAmbientBackdrop';

const root = path.dirname(fileURLToPath(import.meta.url));

type TestNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function jsx(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TestNode {
  return { type, props: props ?? {}, children: children.flat(Infinity) };
}

function collectNodes(value: unknown): TestNode[] {
  if (Array.isArray(value)) return value.flatMap(collectNodes);
  if (!value || typeof value !== 'object' || !('type' in value)) return [];
  const node = value as TestNode;
  if (typeof node.type === 'function') {
    return collectNodes((node.type as (props: Record<string, unknown>) => unknown)(node.props));
  }
  if (node.type === 'If') {
    if (node.props.when) return node.children.flatMap(collectNodes);
    const fallback = node.props.else;
    return typeof fallback === 'function' ? collectNodes(fallback()) : collectNodes(fallback);
  }
  if (node.type === 'Each') {
    const items = Array.isArray(node.props.of) ? node.props.of : [];
    const render = node.children.find(child => typeof child === 'function') as
      | ((item: () => unknown) => unknown)
      | undefined;
    if (!render) return [];
    return items.flatMap(item => collectNodes(render(() => item)));
  }
  return [node, ...node.children.flatMap(collectNodes)];
}

function countActiveTracks(profile: backdropModel.ChatAmbientSceneProfile, mobile: boolean): number {
  const elements = mobile ? profile.elements.filter(el => el.mobileVisible) : profile.elements;
  return elements.reduce((sum, el) => {
    const rigCount = el.rigMotion ? 1 : 0;
    const partCount = el.parts.filter(p => Boolean(p.idle && p.loading)).length;
    return sum + rigCount + partCount;
  }, 0);
}

function loadBackdropComponent(options?: {
  desktop?: boolean;
  os?: 'macos' | 'ios' | 'android' | 'windows';
  dark?: boolean;
  activeSlots?: readonly string[];
  reduceMotion?: boolean;
  lifecycleState?: 'active' | 'background';
  viewport?: { width: number; height: number };
  insets?: { top: number; bottom: number; left: number; right: number };
  desktopEnabled?: boolean | null;
  mobileEnabled?: boolean;
  mobileLoaded?: boolean;
}) {
  const desktop = options?.desktop ?? true;
  const os = options?.os ?? (desktop ? 'macos' : 'ios');
  const dark = options?.dark ?? true;
  const viewport = options?.viewport ?? (desktop ? { width: 1280, height: 820 } : { width: 390, height: 844 });
  const insets = options?.insets ?? (desktop ? { top: 0, bottom: 0, left: 0, right: 0 } : { top: 59, bottom: 34, left: 0, right: 0 });
  const activeSlots = new Set(options?.activeSlots ?? []);
  let reduced = options?.reduceMotion ?? false;
  let appLifecycle = options?.lifecycleState ?? 'active';
  let desktopPref: boolean | null = options?.desktopEnabled === undefined ? true : options.desktopEnabled;
  let mobilePref = options?.mobileEnabled ?? true;
  let mobilePrefLoaded = options?.mobileLoaded ?? true;
  const effects: Array<() => void | (() => void)> = [];
  const cleanups: Array<() => void> = [];
  const playCalls: Array<{ motionIndex: number; frames: unknown; opts: Record<string, unknown> }> = [];
  const stopCalls: number[] = [];
  let motionSeq = 0;

  const signal = <T,>(initial: T) => {
    let value = initial;
    return Object.assign(() => value, {
      set(next: T) {
        value = next;
      },
    });
  };

  const boundSessions = new Map<string, backdropModel.ChatAmbientBackdropId>();
  const modules: Record<string, unknown> = {
    nsh: {
      cleanup: (fn: () => void) => {
        cleanups.push(fn);
      },
      computed: <T,>(fn: () => T) => fn,
      createMotion: () => {
        const index = motionSeq++;
        return {
          style: { __motionIndex: index },
          play: (frames: unknown, opts: Record<string, unknown>) => {
            playCalls.push({ motionIndex: index, frames, opts });
            return Promise.resolve({ finished: true });
          },
          stop: () => {
            stopCalls.push(index);
          },
        };
      },
      effect: (fn: () => void | (() => void)) => {
        effects.push(fn);
        fn();
      },
      Image: 'Image',
      lifecycle: () => appLifecycle,
      platform: { desktop, os },
      reduceMotion: () => reduced,
      safeArea: () => insets,
      signal,
      untracked: <T,>(fn: () => T) => fn(),
      View: 'View',
      windowSize: () => viewport,
    },
    '../ui/src/lib/chatAmbientBackdrop': backdropModel,
    './appearance': {
      nativeAppearance: {
        desktop: desktop
          ? () => ({
              current: () =>
                desktopPref === null
                  ? null
                  : { chatAmbientBackdropEnabled: desktopPref },
            })
          : undefined,
      },
    },
    './appearance-colors': {
      colorScheme: () => (dark ? 'dark' : 'light'),
    },
    './chat-ambient-backdrop-preference': {
      bindChatAmbientBackdropSession: (
        sessionKey: string | undefined,
        sceneId: backdropModel.ChatAmbientBackdropId | undefined,
      ) => {
        if (sessionKey && sceneId && backdropModel.isChatAmbientBackdropId(sceneId)) {
          boundSessions.set(sessionKey, sceneId);
        }
      },
      chatAmbientBackdropEnabled: () => mobilePref,
      chatAmbientBackdropLoaded: () => mobilePrefLoaded,
      loadChatAmbientBackdropPreference: () => Promise.resolve(),
      loadChatAmbientBackdropSessions: () => Promise.resolve(),
      resolveChatAmbientBackdropSession: (sessionKey: string) =>
        boundSessions.get(sessionKey) ??
        backdropModel.pickChatAmbientBackdropId(backdropModel.chatAmbientBackdropSeedFromKey(sessionKey)),
    },
    './desktop-chrome-slot': {
      hasActiveChromeSlot: (slot: string) => activeSlots.has(slot),
    },
    './desktop-theme': {
      desktopPalette: () => ({ dark }),
    },
  };

  const code = ts.transpileModule(readFileSync(path.join(root, 'chat-ambient-backdrop.tsx'), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  vm.runInNewContext(code, {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected import: ${id}`);
      return modules[id];
    },
    jsx,
    If: 'If',
    Each: 'Each',
  });

  return {
    ChatAmbientBackdrop: exportsObj.ChatAmbientBackdrop as typeof import('./chat-ambient-backdrop').ChatAmbientBackdrop,
    bindChatAmbientBackdropSession:
      exportsObj.bindChatAmbientBackdropSession as typeof import('./chat-ambient-backdrop').bindChatAmbientBackdropSession,
    playCalls,
    stopCalls,
    runEffects: () => {
      for (const fn of effects) fn();
    },
    runCleanups: () => {
      for (const fn of cleanups) fn();
    },
    setReduced: (next: boolean) => {
      reduced = next;
    },
    setLifecycle: (next: 'active' | 'background') => {
      appLifecycle = next;
    },
    setDesktopEnabled: (next: boolean | null) => {
      desktopPref = next;
    },
    setMobileEnabled: (next: boolean) => {
      mobilePref = next;
    },
    setMobileLoaded: (next: boolean) => {
      mobilePrefLoaded = next;
    },
  };
}

describe('ChatAmbientBackdrop', () => {
  it('yields completely when disabled in settings or when a theme registers window.backdrop / workspace.backdrop', () => {
    const rt = loadBackdropComponent({ activeSlots: ['workspace.backdrop'] });
    const tree = rt.ChatAmbientBackdrop({ sessionKey: () => 'ses_yield_1' });
    expect(collectNodes(tree)).toHaveLength(0);
    expect(rt.playCalls).toHaveLength(0);

    const rtWindow = loadBackdropComponent({ activeSlots: ['window.backdrop'] });
    expect(collectNodes(rtWindow.ChatAmbientBackdrop({ sessionKey: () => 'ses_yield_2' }))).toHaveLength(0);
    expect(rtWindow.playCalls).toHaveLength(0);

    // Desktop switch OFF -> zero views, zero animations.
    const rtDesktopOff = loadBackdropComponent({ desktop: true, desktopEnabled: false });
    expect(collectNodes(rtDesktopOff.ChatAmbientBackdrop({ sessionKey: () => 'ses_yield_3' }))).toHaveLength(0);
    expect(rtDesktopOff.playCalls).toHaveLength(0);

    // Desktop before appearance storage loads (null) -> avoids cold-start flash.
    const rtDesktopLoading = loadBackdropComponent({ desktop: true, desktopEnabled: null });
    expect(collectNodes(rtDesktopLoading.ChatAmbientBackdrop({ sessionKey: () => 'ses_yield_4' }))).toHaveLength(0);

    // Mobile switch OFF or not yet loaded -> zero views, zero animations.
    const rtMobileOff = loadBackdropComponent({ desktop: false, os: 'ios', mobileEnabled: false });
    expect(collectNodes(rtMobileOff.ChatAmbientBackdrop({ sessionKey: () => 'ses_yield_5' }))).toHaveLength(0);
    expect(rtMobileOff.playCalls).toHaveLength(0);

    const rtMobileLoading = loadBackdropComponent({ desktop: false, os: 'ios', mobileLoaded: false });
    expect(collectNodes(rtMobileLoading.ChatAmbientBackdrop({ sessionKey: () => 'ses_yield_6' }))).toHaveLength(0);
  });

  it('renders parent-child rigged scene elements per session and gently accelerates + lifts opacity on loading', () => {
    let whaleSessionKey = 'ses_whale_0';
    for (let i = 0; i < 60; i += 1) {
      const candidate = `ses_whale_${i}`;
      if (
        backdropModel.pickChatAmbientBackdropId(backdropModel.chatAmbientBackdropSeedFromKey(candidate)) ===
        'whale-deep'
      ) {
        whaleSessionKey = candidate;
        break;
      }
    }

    const rt = loadBackdropComponent({ desktop: true, dark: true });
    let isLoading = false;
    const expectedProfile = backdropModel.CHAT_AMBIENT_BACKDROP_PROFILES['whale-deep'];
    const expectedPartCount = expectedProfile.elements.reduce((sum, el) => sum + el.parts.length, 0);
    const expectedTrackCount = countActiveTracks(expectedProfile, false);

    const idleTree = rt.ChatAmbientBackdrop({
      sessionKey: () => whaleSessionKey,
      loading: () => isLoading,
      active: () => true,
    });
    const idleNodes = collectNodes(idleTree);

    const elementNodes = idleNodes.filter(
      n => typeof n.props.testID === 'string' && n.props.testID.startsWith('chat-ambient-el-'),
    );
    expect(elementNodes).toHaveLength(expectedProfile.elements.length);

    const rigNode = idleNodes.find(n => n.props.testID === 'chat-ambient-rig-whale-hero');
    expect(rigNode).toBeDefined();

    const imageNodes = idleNodes.filter(n => n.type === 'Image');
    expect(imageNodes).toHaveLength(expectedPartCount);
    for (const img of imageNodes) {
      expect(String(img.props.src).startsWith('data:image/svg+xml,')).toBe(true);
      expect(img.props.fadeDuration).toBe(0);
    }

    const heroEl = expectedProfile.elements.find(el => el.role === 'hero')!;
    const idleHeroNode = idleNodes.find(n => n.props.testID === `chat-ambient-el-${heroEl.id}`);
    const idleHeroOpacity = (idleHeroNode?.props.style as Record<string, unknown>)?.opacity as number;
    expect(idleHeroOpacity).toBeLessThanOrEqual(0.11);

    expect(rt.playCalls).toHaveLength(expectedTrackCount);

    rt.runEffects();
    expect(rt.playCalls).toHaveLength(expectedTrackCount);

    isLoading = true;
    rt.runEffects();
    expect(rt.playCalls).toHaveLength(expectedTrackCount * 2);
    expect(Number(rt.playCalls[expectedTrackCount]?.opts.duration)).toBeLessThan(
      Number(rt.playCalls[0]?.opts.duration),
    );

    const loadingTree = rt.ChatAmbientBackdrop({
      sessionKey: () => whaleSessionKey,
      loading: () => true,
      active: () => true,
    });
    const loadingNodes = collectNodes(loadingTree);
    const loadingHeroNode = loadingNodes.find(n => n.props.testID === `chat-ambient-el-${heroEl.id}`);
    expect((loadingHeroNode?.props.style as Record<string, unknown>)?.opacity as number).toBeGreaterThan(
      idleHeroOpacity,
    );
  });

  it('adapts phone safe-area insets and iPad wide layouts while pausing animations when hidden or reduced-motion', () => {
    const mobileRt = loadBackdropComponent({
      desktop: false,
      os: 'ios',
      dark: false,
      viewport: { width: 390, height: 844 },
      insets: { top: 59, bottom: 34, left: 0, right: 0 },
    });
    let bambooSessionId = 'ses_bamboo_0';
    for (let i = 0; i < 60; i += 1) {
      const candidate = `ses_bamboo_${i}`;
      if (
        backdropModel.pickChatAmbientBackdropId(backdropModel.chatAmbientBackdropSeedFromKey(candidate)) ===
        'bamboo-grove'
      ) {
        bambooSessionId = candidate;
        break;
      }
    }
    const expectedMobileCount = backdropModel.CHAT_AMBIENT_BACKDROP_PROFILES['bamboo-grove'].elements.filter(
      el => el.mobileVisible,
    ).length;

    const mobileNodes = collectNodes(
      mobileRt.ChatAmbientBackdrop({ sessionKey: () => bambooSessionId, active: () => true }),
    );
    const mobileEls = mobileNodes.filter(
      n => typeof n.props.testID === 'string' && n.props.testID.startsWith('chat-ambient-el-'),
    );
    expect(mobileEls).toHaveLength(expectedMobileCount);
    const safeStage = mobileNodes.find(n => n.props.testID === 'chat-ambient-safe-stage');
    expect((safeStage?.props.style as Record<string, unknown>)?.top).toBe(59 + 44);
    expect((safeStage?.props.style as Record<string, unknown>)?.bottom).toBe(34 + 52);

    const ipadRt = loadBackdropComponent({
      desktop: false,
      os: 'ios',
      dark: true,
      viewport: { width: 820, height: 1180 },
      insets: { top: 24, bottom: 20, left: 0, right: 0 },
    });
    const ipadNodes = collectNodes(
      ipadRt.ChatAmbientBackdrop({ sessionKey: () => bambooSessionId, active: () => true }),
    );
    const ipadEls = ipadNodes.filter(
      n => typeof n.props.testID === 'string' && n.props.testID.startsWith('chat-ambient-el-'),
    );
    expect(ipadEls).toHaveLength(backdropModel.CHAT_AMBIENT_BACKDROP_PROFILES['bamboo-grove'].elements.length);

    const rt = loadBackdropComponent({ desktop: true, reduceMotion: false });
    let active = true;
    const tree = rt.ChatAmbientBackdrop({
      sessionKey: () => 'ses_pause_test',
      active: () => active,
    });
    collectNodes(tree);
    expect(rt.playCalls.length).toBeGreaterThanOrEqual(3);

    const stopsBefore = rt.stopCalls.length;
    active = false;
    rt.runEffects();
    expect(rt.stopCalls.length).toBeGreaterThan(stopsBefore);

    const reducedRt = loadBackdropComponent({ desktop: true, reduceMotion: true });
    collectNodes(reducedRt.ChatAmbientBackdrop({ sessionKey: () => 'ses_reduced_test' }));
    expect(reducedRt.playCalls).toHaveLength(0);
  });

  it('wires ChatAmbientBackdrop across desktop & mobile chat, new-session, and General settings toggle', () => {
    const desktopChat = readFileSync(path.join(root, 'desktop-chat.tsx'), 'utf8');
    const desktopNewSession = readFileSync(path.join(root, 'desktop-new-session.tsx'), 'utf8');
    const mobileChat = readFileSync(path.join(root, 'chat-page.tsx'), 'utf8');
    const mobileNewSession = readFileSync(path.join(root, 'new-session-page.tsx'), 'utf8');
    const settingsGeneral = readFileSync(path.join(root, 'settings-general.tsx'), 'utf8');

    expect(desktopChat).toContain('<ChatAmbientBackdrop');
    expect(desktopNewSession).toContain('<ChatAmbientBackdrop');
    expect(desktopNewSession).toContain('bindChatAmbientBackdropSession');
    expect(desktopNewSession).toContain('onSceneChange');
    expect(mobileChat).toContain('<ChatAmbientBackdrop');
    expect(mobileNewSession).toContain('<ChatAmbientBackdrop');
    expect(mobileNewSession).toContain('bindChatAmbientBackdropSession');
    expect(mobileNewSession).toContain('onSceneChange');
    expect(settingsGeneral).toContain('settings-general-ambient-backdrop');
    expect(settingsGeneral).toContain('appearance.chat-ambient-backdrop');
  });

  it('keeps the draft ambient backdrop scene continuous when handing off to a newly created session', () => {
    const rt = loadBackdropComponent({ desktop: true, dark: true });
    let draftScene: backdropModel.ChatAmbientBackdropId | undefined;
    let draftActive = true;

    const draftTree = rt.ChatAmbientBackdrop({
      variant: 'welcome',
      active: () => draftActive,
      rotateActive: () => draftActive,
      onSceneChange: id => {
        draftScene = id;
      },
    });
    collectNodes(draftTree);
    expect(draftScene).toBeDefined();

    // Rotate the draft scene (false -> true) and confirm onSceneChange reports the latest visible scene.
    draftActive = false;
    rt.runEffects();
    const beforeRotate = draftScene!;
    draftActive = true;
    rt.runEffects();
    expect(draftScene).toBeDefined();
    expect(draftScene).not.toBe(beforeRotate);

    // Pick a session ID whose deterministic hash would otherwise select a different scene.
    let newSessionId = 'ses_handoff_0';
    for (let i = 0; i < 60; i += 1) {
      const candidate = `ses_handoff_${i}`;
      const hashed = backdropModel.pickChatAmbientBackdropId(
        backdropModel.chatAmbientBackdropSeedFromKey(candidate),
      );
      if (hashed !== draftScene) {
        newSessionId = candidate;
        break;
      }
    }
    expect(
      backdropModel.pickChatAmbientBackdropId(backdropModel.chatAmbientBackdropSeedFromKey(newSessionId)),
    ).not.toBe(draftScene);

    // Bind on creation, then render the chat backdrop for the new session ID.
    rt.bindChatAmbientBackdropSession(newSessionId, draftScene);
    const chatNodes = collectNodes(
      rt.ChatAmbientBackdrop({
        sessionKey: () => newSessionId,
        active: () => true,
      }),
    );
    const renderedIds = chatNodes
      .filter(n => typeof n.props.testID === 'string' && n.props.testID.startsWith('chat-ambient-el-'))
      .map(n => String(n.props.testID).slice('chat-ambient-el-'.length));
    const expectedIds = backdropModel.CHAT_AMBIENT_BACKDROP_PROFILES[draftScene!].elements.map(el => el.id);
    expect(renderedIds).toEqual(expectedIds);
  });

  it('persists and rolls back mobile ambient backdrop preference cleanly via Storage', async () => {
    const store = new Map<string, string>();
    let failWrite = false;
    const signal = <T,>(initial: T) => {
      let value = initial;
      return Object.assign(() => value, {
        set(next: T) {
          value = next;
        },
      });
    };
    const loadPref = (storageOverrides?: {
      getItem?: (k: string) => Promise<string | null>;
      setItem?: (k: string, v: string) => Promise<void>;
    }) => {
      const code = ts.transpileModule(
        readFileSync(path.join(root, 'chat-ambient-backdrop-preference.ts'), 'utf8'),
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
          },
        },
      ).outputText;
      const exportsObj: Record<string, unknown> = {};
      vm.runInNewContext(code, {
        exports: exportsObj,
        module: { exports: exportsObj },
        require: (id: string) => {
          if (id === '../ui/src/lib/chatAmbientBackdrop') return backdropModel;
          if (id !== 'nsh') throw new Error(`Unexpected import: ${id}`);
          return {
            signal,
            untracked: <T,>(fn: () => T) => fn(),
            Storage: {
              getItem:
                storageOverrides?.getItem ??
                (async (k: string) => store.get(k) ?? null),
              setItem:
                storageOverrides?.setItem ??
                (async (k: string, v: string) => {
                  if (failWrite) throw new Error('disk-full');
                  store.set(k, v);
                }),
            },
          };
        },
      });
      return exportsObj as typeof import('./chat-ambient-backdrop-preference');
    };

    const pref = loadPref();
    expect(pref.chatAmbientBackdropLoaded()).toBe(false);
    await pref.loadChatAmbientBackdropPreference();
    expect(pref.chatAmbientBackdropLoaded()).toBe(true);
    expect(pref.chatAmbientBackdropEnabled()).toBe(true);

    await pref.setChatAmbientBackdropEnabled(false);
    expect(pref.chatAmbientBackdropEnabled()).toBe(false);
    expect(store.get('yuri.chatAmbientBackdropEnabled')).toBe('false');

    failWrite = true;
    await expect(pref.setChatAmbientBackdropEnabled(true)).rejects.toThrow('disk-full');
    expect(pref.chatAmbientBackdropEnabled()).toBe(false);

    // Session bindings survive disk-write failure in memory without throwing.
    pref.bindChatAmbientBackdropSession('ses_disk_fail', 'wind-chime');
    expect(pref.resolveChatAmbientBackdropSession('ses_disk_fail')).toBe('wind-chime');
    await new Promise(resolve => setTimeout(resolve, 0));

    // Normal persistence round-trip, hydration merge with in-flight bind, malformed entry resilience, and LRU cap.
    failWrite = false;
    store.set(
      'yuri.chatAmbientBackdropSessions.v1',
      JSON.stringify([
        ['ses_old_valid', 'mist-peaks'],
        ['ses_bad_scene', 'not-a-scene'],
        ['', 'whale-deep'],
        ['ses_race_override', 'bamboo-grove'],
      ]),
    );
    let releaseGet!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseGet = resolve;
    });
    const pref2 = loadPref({
      getItem: async (k: string) => {
        await gate;
        return store.get(k) ?? null;
      },
    });

    // Bind while hydration is still in flight; live bind must win immediately and after hydration finishes.
    pref2.bindChatAmbientBackdropSession('ses_race_override', 'arcane-magic');
    pref2.bindChatAmbientBackdropSession('ses_brand_new', 'desk-figurine');
    expect(pref2.resolveChatAmbientBackdropSession('ses_race_override')).toBe('arcane-magic');
    expect(pref2.resolveChatAmbientBackdropSession('ses_brand_new')).toBe('desk-figurine');

    releaseGet();
    await pref2.loadChatAmbientBackdropSessions();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(pref2.resolveChatAmbientBackdropSession('ses_old_valid')).toBe('mist-peaks');
    expect(pref2.resolveChatAmbientBackdropSession('ses_race_override')).toBe('arcane-magic');
    expect(pref2.resolveChatAmbientBackdropSession('ses_brand_new')).toBe('desk-figurine');

    // Fresh process reloads merged persisted bindings cleanly.
    const pref3 = loadPref();
    await pref3.loadChatAmbientBackdropSessions();
    expect(pref3.resolveChatAmbientBackdropSession('ses_old_valid')).toBe('mist-peaks');
    expect(pref3.resolveChatAmbientBackdropSession('ses_race_override')).toBe('arcane-magic');
    expect(pref3.resolveChatAmbientBackdropSession('ses_brand_new')).toBe('desk-figurine');

    // Malformed Storage payload degrades safely to deterministic hash fallback.
    store.set('yuri.chatAmbientBackdropSessions.v1', '{broken-json');
    const pref4 = loadPref();
    await pref4.loadChatAmbientBackdropSessions();
    expect(pref4.resolveChatAmbientBackdropSession('ses_fallback_1')).toBe(
      backdropModel.pickChatAmbientBackdropId(backdropModel.chatAmbientBackdropSeedFromKey('ses_fallback_1')),
    );

    // Bounded LRU trims oldest entries beyond 256 while preserving the most recent bindings.
    for (let i = 0; i < 270; i += 1) {
      pref4.bindChatAmbientBackdropSession(`ses_lru_${i}`, 'whale-deep');
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    const persistedRaw = store.get('yuri.chatAmbientBackdropSessions.v1');
    const persistedEntries = JSON.parse(persistedRaw ?? '[]') as Array<[string, string]>;
    expect(persistedEntries).toHaveLength(256);
    expect(persistedEntries[0]?.[0]).toBe('ses_lru_14');
    expect(persistedEntries[persistedEntries.length - 1]?.[0]).toBe('ses_lru_269');
  });
});
