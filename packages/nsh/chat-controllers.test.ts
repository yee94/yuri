import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListRef } from 'nsh';
import type { Route } from './app-navigation';
import type { ChatTarget } from './model';
import type { PageOperation } from './page-operations';
import type { RuntimeScope } from './runtime-scope';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';

/** Lightweight fine-grained reactive signal harness matching NSH semantics for controller tests. */
const mockNsh = vi.hoisted(() => {
  type Reaction = { run: () => void; dependencies: Set<Set<Reaction>>; stop?: () => void; disposed: boolean };
  let tracking: Reaction | undefined;
  let depth = 0;
  let flushing = false;
  const queue = new Set<Reaction>();
  const disposers: Array<() => void> = [];
  const cleanups: Array<() => void> = [];

  const flush = () => {
    if (depth || flushing) return;
    flushing = true;
    let turns = 0;
    try {
      while (queue.size) {
        if (++turns > 1000) throw new Error('reaction loop');
        const reaction = queue.values().next().value!;
        queue.delete(reaction);
        if (!reaction.disposed) reaction.run();
      }
    } finally {
      flushing = false;
    }
  };

  const untracked = <T>(work: () => T): T => {
    const before = tracking;
    tracking = undefined;
    try {
      return work();
    } finally {
      tracking = before;
    }
  };

  function signal<T>(initial: T) {
    let value = initial;
    const dependencies = new Set<Reaction>();
    const read = () => {
      if (tracking) {
        dependencies.add(tracking);
        tracking.dependencies.add(dependencies);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const reaction of dependencies) queue.add(reaction);
      flush();
    };
    return Object.assign(read, { set, update: (work: (v: T) => T) => set(work(value)) });
  }

  function effect(work: () => unknown) {
    const reaction: Reaction = {
      dependencies: new Set(),
      disposed: false,
      run() {
        untracked(() => reaction.stop?.());
        reaction.stop = undefined;
        reaction.dependencies.forEach(deps => deps.delete(reaction));
        reaction.dependencies.clear();
        const before = tracking;
        tracking = reaction;
        try {
          const result = work();
          if (typeof result === 'function') reaction.stop = result as () => void;
        } finally {
          tracking = before;
        }
      },
    };
    disposers.push(() => {
      reaction.disposed = true;
      reaction.dependencies.forEach(deps => deps.delete(reaction));
      reaction.stop?.();
    });
    reaction.run();
  }

  const batch = <T>(work: () => T): T => {
    depth++;
    try {
      return work();
    } finally {
      depth--;
      flush();
    }
  };

  const computed = <T>(work: () => T) => {
    const value = signal<T>(undefined as T);
    effect(() => value.set(work()));
    return value;
  };

  const cleanup = (work: () => void) => {
    cleanups.push(work);
  };

  const dispose = () => {
    disposers.splice(0).forEach(work => work());
    cleanups.splice(0).reverse().forEach(work => work());
  };

  const platform = { os: 'ios' as 'ios' | 'android' | 'macos', version: '18.0' };
  const safeArea = signal({ top: 59, bottom: 34, left: 0, right: 0 });
  const keyboardFrame = signal({ height: 0, duration: 0 });
  const lifecycle = signal<'active' | 'background' | 'inactive'>('active');
  const windowSize = signal({ width: 390, height: 844 });
  const reduceMotion = signal(false);

  const keyBindings = new Map<string, Set<() => void>>();
  const keymap = {
    bind(combo: string, handler: () => void) {
      let set = keyBindings.get(combo);
      if (!set) {
        set = new Set();
        keyBindings.set(combo, set);
      }
      set.add(handler);
      return () => {
        set!.delete(handler);
      };
    },
    trigger(combo: string) {
      keyBindings.get(combo)?.forEach(fn => fn());
    },
    clear() {
      keyBindings.clear();
    },
  };

  const Keyboard = { dismiss: vi.fn() };
  const Clipboard = { writeText: vi.fn(async () => {}) };

  return {
    signal,
    computed,
    effect,
    batch,
    untracked,
    cleanup,
    dispose,
    platform,
    safeArea,
    keyboardFrame,
    lifecycle,
    windowSize,
    reduceMotion,
    keymap,
    Keyboard,
    Clipboard,
  };
});

vi.mock('nsh', () => ({
  signal: mockNsh.signal,
  computed: mockNsh.computed,
  effect: mockNsh.effect,
  batch: mockNsh.batch,
  untracked: mockNsh.untracked,
  cleanup: mockNsh.cleanup,
  platform: mockNsh.platform,
  safeArea: mockNsh.safeArea,
  keyboardFrame: mockNsh.keyboardFrame,
  lifecycle: mockNsh.lifecycle,
  windowSize: mockNsh.windowSize,
  reduceMotion: mockNsh.reduceMotion,
  keymap: mockNsh.keymap,
  Keyboard: mockNsh.Keyboard,
  Clipboard: mockNsh.Clipboard,
  host: { available: () => false, call: vi.fn() },
}));

import { createChatModeAdapter } from './chat-mode';
import { createChatOverlayCoordinator } from './chat-overlay-coordinator';
import {
  createChatSelectionController,
  SELECTION_BAR_RELEASE_DELAY_MS,
  SELECTION_CLEAR_DELAY_MS,
  type QuoteTextViewRef,
} from './chat-selection-controller';
import {
  createChatScrollController,
  FOLLOW_BOTTOM_ACTIVE,
  FOLLOW_BOTTOM_IDLE,
} from './chat-scroll-controller';

const sessionTarget: ChatTarget = { kind: 'session', id: 'ses_1', title: 'Main', directory: '/repo' };
const remoteTarget: ChatTarget = {
  kind: 'session',
  id: 'ses_r',
  title: 'Remote',
  directory: '/remote-repo',
  remote: { hubId: 'hub-1', hostId: 'host-2', instanceId: 'inst-3' },
};
const assistantTarget: ChatTarget = { kind: 'assistant', id: 'bot_1', title: 'Assistant', directory: '/repo' };

function makeOperation(scope: RuntimeScope = { hostID: 'host-a', lease: 'lease-1' }): PageOperation {
  return Object.freeze({
    scope,
    generation: 1,
    current: () => true,
    request: vi.fn(async () => ({})),
  }) as unknown as PageOperation;
}

beforeEach(() => {
  mockNsh.platform.os = 'ios';
  mockNsh.platform.version = '18.0';
  mockNsh.safeArea.set({ top: 59, bottom: 34, left: 0, right: 0 });
  mockNsh.keyboardFrame.set({ height: 0, duration: 0 });
  mockNsh.lifecycle.set('active');
  mockNsh.Keyboard.dismiss.mockClear();
  mockNsh.Clipboard.writeText.mockClear();
  mockNsh.keymap.clear();
});

afterEach(() => {
  mockNsh.dispose();
  vi.useRealTimers();
});

describe('chat-mode (createChatModeAdapter)', () => {
  it('computes iOS session geometry, item estimate, and UIKit flags', () => {
    mockNsh.platform.os = 'ios';
    mockNsh.platform.version = '18.0';
    mockNsh.safeArea.set({ top: 59, bottom: 34, left: 10, right: 12 });

    const mode = createChatModeAdapter(sessionTarget);

    expect(mode.kind).toBe('session');
    expect(mode.isSession).toBe(true);
    expect(mode.isAssistant).toBe(false);
    expect(mode.isRemote).toBe(false);
    expect(mode.remoteIdentity).toBeUndefined();
    expect(mode.usesIosNativeHeader).toBe(true);
    expect(mode.usesIosBackButton).toBe(true);
    expect(mode.usesAndroidSessionHeader).toBe(false);
    expect(mode.estimatedItemSize).toBe(260);
    expect(mode.emptyStatePaddingBottom).toBe(0);
    expect(mode.headerBottom()).toBeCloseTo(59 + chatHeaderLayout.top + chatHeaderLayout.contentHeight, 5);
    expect(mode.headerPaddingTop()).toBe(mode.headerBottom());
    expect(mode.transcriptContentStyle()).toMatchObject({ gap: 0 });
  });

  it('computes Android session header geometry and top padding', () => {
    mockNsh.platform.os = 'android';
    mockNsh.platform.version = '15';
    mockNsh.safeArea.set({ top: 24, bottom: 16, left: 0, right: 0 });

    const mode = createChatModeAdapter(sessionTarget);

    expect(mode.usesAndroidSessionHeader).toBe(true);
    expect(mode.usesIosNativeHeader).toBe(false);
    expect(mode.usesIosBackButton).toBe(false);
    const expectedBottom = Math.max(24, androidChatHeaderLayout.top) + androidChatHeaderLayout.contentHeight;
    expect(mode.headerBottom()).toBe(expectedBottom);
    expect(mode.headerPaddingTop()).toBe(expectedBottom);
  });

  it('computes assistant mode geometry, item estimate, and safe-area horizontal insets', () => {
    mockNsh.safeArea.set({ top: 44, bottom: 34, left: 16, right: 20 });

    const mode = createChatModeAdapter(assistantTarget, {
      transcriptDensity: () => ({ paddingHorizontal: 12, paddingTop: 26, gap: 20 }),
    });

    expect(mode.kind).toBe('assistant');
    expect(mode.isSession).toBe(false);
    expect(mode.isAssistant).toBe(true);
    expect(mode.isRemote).toBe(false);
    expect(mode.usesIosBackButton).toBe(false);
    expect(mode.estimatedItemSize).toBe(120);
    expect(mode.emptyStatePaddingBottom).toBe(64);
    expect(mode.headerBottom()).toBe(Math.max(10, 44) + 112);
    expect(mode.headerPaddingTop()).toBe(Math.max(10, 44) + 112);
    expect(mode.transcriptContentStyle()).toEqual({
      paddingTop: 26,
      gap: 20,
      paddingHorizontal: undefined,
      paddingLeft: 28,
      paddingRight: 32,
    });
  });

  it('derives remote flags and identity from remote session target', () => {
    const mode = createChatModeAdapter(remoteTarget);

    expect(mode.isSession).toBe(true);
    expect(mode.isRemote).toBe(true);
    expect(mode.remote).toEqual(remoteTarget.remote);
    expect(mode.remoteIdentity).toBe('hub-1:host-2:inst-3');
    expect(mode.remoteIdentityParts).toEqual(['hub-1', 'host-2', 'inst-3']);
  });
});

describe('chat-overlay-coordinator (createChatOverlayCoordinator)', () => {
  function setupOverlay(overrides?: {
    target?: ChatTarget;
    isRemote?: boolean;
  }) {
    const target = overrides?.target ?? sessionTarget;
    const mode = createChatModeAdapter(target, { isRemote: overrides?.isRemote });
    const current = mockNsh.signal(true);
    const active = mockNsh.signal(true);
    const readOnlyPrompt = mockNsh.signal(false);
    const goalEnabled = mockNsh.signal(true);
    const editorFocused = mockNsh.signal(false);
    const keyboardElsewhere = mockNsh.signal(false);
    const selectedQuote = mockNsh.signal<unknown>(null);
    const chromeDock = mockNsh.signal(0);
    const onGoalDisabled = vi.fn();
    const onRevealSearchHit = vi.fn();

    const coordinator = createChatOverlayCoordinator({
      target,
      mode,
      current,
      active,
      readOnlyPrompt,
      goalEnabled,
      onGoalDisabled,
      editorFocused,
      keyboardElsewhere,
      selectedQuote,
      chromeDock,
      bodyRows: () => [],
      onRevealSearchHit,
      workspaceDirectories: () => ['/repo'],
    });

    return {
      coordinator,
      current,
      active,
      readOnlyPrompt,
      goalEnabled,
      editorFocused,
      keyboardElsewhere,
      selectedQuote,
      chromeDock,
      onGoalDisabled,
      onRevealSearchHit,
    };
  }

  it('does not pin the composer for a keyboard owned by a question answer', () => {
    const { coordinator, keyboardElsewhere } = setupOverlay();
    mockNsh.keyboardFrame.set({ height: 300, duration: 250 });
    expect(coordinator.composerPinned()).toBe(true);
    keyboardElsewhere.set(true);
    expect(coordinator.composerPinned()).toBe(false);
    keyboardElsewhere.set(false);
    mockNsh.keyboardFrame.set({ height: 0, duration: 0 });
  });

  it('pins the editor only for editing surfaces and blocks swipe for all active overlays', () => {
    const { coordinator, editorFocused } = setupOverlay();
    const op = makeOperation();

    expect(coordinator.composerPinned()).toBe(false);
    expect(coordinator.sheetSwipeAllowed()).toBe(true);

    const toggles: Array<[string, () => void, () => void]> = [
      ['fullscreenComposer', () => coordinator.fullscreenComposer.set(true), () => coordinator.fullscreenComposer.set(false)],
      ['composerDragTop', () => coordinator.composerDragTop.set(120), () => coordinator.composerDragTop.set(null)],
      ['editorFocused', () => editorFocused.set(true), () => editorFocused.set(false)],
      ['keyboardFrame', () => mockNsh.keyboardFrame.set({ height: 300, duration: 250 }), () => mockNsh.keyboardFrame.set({ height: 0, duration: 0 })],
      ['tapRecording', () => coordinator.tapRecording.set(true), () => coordinator.tapRecording.set(false)],
      ['attaching', () => coordinator.attaching.set(true), () => coordinator.attaching.set(false)],
      ['modelPicker', () => coordinator.modelPicker.set('model'), () => coordinator.modelPicker.set(null)],
      ['goalPanel', () => coordinator.goalPanel.set(true), () => coordinator.goalPanel.set(false)],
      ['changesSource', () => coordinator.changesSource.set({ kind: 'workspace', directory: '/repo' }), () => coordinator.changesSource.set(null)],
      ['mcpPanel', () => coordinator.mcpPanel.set(true), () => coordinator.mcpPanel.set(false)],
      ['timelineOpen', () => coordinator.timelineOpen.set(true), () => coordinator.timelineOpen.set(false)],
      ['sessionInfo', () => coordinator.sessionInfo.set('open'), () => coordinator.sessionInfo.set('closed')],
      [
        'btw.open',
        () => coordinator.btw.set({
          operation: op,
          owner: { close: vi.fn() } as unknown as never,
          state: mockNsh.signal({ open: true, draft: '', quotes: [], turns: [], revision: 1, presentationGeneration: 1 }),
        }),
        () => coordinator.btw.set(null),
      ],
    ];

    for (const [name, open, close] of toggles) {
      open();
      const editing = ['fullscreenComposer', 'composerDragTop', 'editorFocused', 'keyboardFrame', 'modelPicker'];
      expect(coordinator.composerPinned(), name).toBe(editing.includes(name));
      expect(coordinator.sheetSwipeAllowed(), `${name} should block sheet swipe`).toBe(false);
      close();
      expect(coordinator.composerPinned(), `${name} cleared should unpin`).toBe(false);
      expect(coordinator.sheetSwipeAllowed(), `${name} cleared should allow swipe`).toBe(true);
    }
  });

  it('blocks transcript swipes and live feedback until the session information sheet finishes closing', () => {
    const { coordinator } = setupOverlay();
    coordinator.sessionInfo.set('open');
    expect(coordinator.liveContentBlocked()).toBe(true);
    coordinator.closeSessionInfo();
    expect(coordinator.sessionInfo()).toBe('closing');
    expect(coordinator.sheetSwipeAllowed()).toBe(false);
    expect(coordinator.liveContentBlocked()).toBe(true);
    coordinator.sessionInfo.set('closed');
    expect(coordinator.sheetSwipeAllowed()).toBe(true);
    expect(coordinator.liveContentBlocked()).toBe(false);
  });

  it('shows the hold-to-talk overlay when recording is neither inline tap dictation nor wide live dictation', () => {
    const { coordinator } = setupOverlay();

    coordinator.recording.set(true);
    expect(coordinator.voiceOverlayVisible()).toBe(true);

    coordinator.liveDictating.set(true);
    expect(coordinator.voiceOverlayVisible()).toBe(false);

    coordinator.liveDictating.set(false);
    coordinator.tapRecording.set(true);
    expect(coordinator.voiceOverlayVisible()).toBe(false);
  });

  it('blocks live content for the other transcript modals', () => {
    const { coordinator } = setupOverlay();
    const op = makeOperation();

    expect(coordinator.liveContentBlocked()).toBe(false);

    // Non-blocking overlays must leave liveContentBlocked false
    coordinator.goalPanel.set(true);
    coordinator.searchOpen.set(true);
    coordinator.statusPopovers.tasks(true);
    expect(coordinator.liveContentBlocked()).toBe(false);
    coordinator.goalPanel.set(false);
    coordinator.searchOpen.set(false);
    coordinator.statusPopovers.close();

    // Exact 6 blocking surfaces
    const blocking: Array<[string, () => void, () => void]> = [
      ['modelPicker', () => coordinator.modelPicker.set('agent'), () => coordinator.modelPicker.set(null)],
      ['timelineOpen', () => coordinator.timelineOpen.set(true), () => coordinator.timelineOpen.set(false)],
      [
        'btw',
        () => coordinator.btw.set({
          operation: op,
          owner: { close: vi.fn() } as unknown as never,
          state: mockNsh.signal({ open: true, draft: '', quotes: [], turns: [], revision: 1, presentationGeneration: 1 }),
        }),
        () => coordinator.btw.set(null),
      ],
      ['sessionResource', () => coordinator.sessionResource.set({ directory: '/repo', path: '/repo/a.ts', expectedHost: { hostID: 'host-a', lease: 'lease-1' } }), () => coordinator.sessionResource.set(null)],
      ['mcpPanel', () => coordinator.mcpPanel.set(true), () => coordinator.mcpPanel.set(false)],
      ['changesSource', () => coordinator.changesSource.set({ kind: 'workspace', directory: '/repo' }), () => coordinator.changesSource.set(null)],
    ];

    for (const [name, open, close] of blocking) {
      open();
      expect(coordinator.liveContentBlocked(), `${name} should block live content`).toBe(true);
      close();
      expect(coordinator.liveContentBlocked(), `${name} cleared should unblock`).toBe(false);
    }
  });

  it('enforces mutual exclusion in openHeaderOption and auto-closes panels on lifecycle/dock changes', async () => {
    const { coordinator, goalEnabled, onGoalDisabled, chromeDock, readOnlyPrompt } = setupOverlay();

    coordinator.modelPicker.set('model');
    coordinator.statusPopovers.tasks(true);
    await coordinator.openHeaderOption('changes');
    expect(coordinator.modelPicker()).toBeNull();
    expect(coordinator.changesSource()).toEqual({
      kind: 'workspace',
      directory: '/repo',
      workspaceDirectories: ['/repo'],
    });

    await coordinator.openHeaderOption('mcp');
    expect(coordinator.mcpPanel()).toBe(true);
    expect(coordinator.changesSource()).toBeNull();
    expect(coordinator.statusPopovers.opened()).toBeNull();

    await coordinator.openHeaderOption('search');
    expect(coordinator.searchOpen()).toBe(true);
    expect(coordinator.mcpPanel()).toBe(false);

    // Pressing search again toggles search off
    await coordinator.openHeaderOption('search');
    expect(coordinator.searchOpen()).toBe(false);

    // mod+f opens search; escape closes it
    mockNsh.keymap.trigger('mod+f');
    expect(coordinator.searchOpen()).toBe(true);
    mockNsh.keymap.trigger('escape');
    expect(coordinator.searchOpen()).toBe(false);

    // Auto-close invariants
    coordinator.goalPanel.set(true);
    goalEnabled.set(false);
    expect(coordinator.goalPanel()).toBe(false);
    expect(onGoalDisabled).toHaveBeenCalledTimes(1);

    coordinator.statusPopovers.changes(true);
    chromeDock.set(1);
    expect(coordinator.statusPopovers.opened()).toBeNull();

    coordinator.fullscreenComposer.set(true);
    coordinator.composerDragTop.set(80);
    readOnlyPrompt.set(true);
    expect(coordinator.fullscreenComposer()).toBe(false);
    expect(coordinator.composerDragTop()).toBeNull();
  });

  it('allows remote file browsing and refresh while blocking the MCP panel', async () => {
    const { coordinator } = setupOverlay({ target: remoteTarget });
    const onFiles = vi.fn();
    const onRefresh = vi.fn();

    await coordinator.openHeaderOption('files', { onFiles });
    await coordinator.openHeaderOption('mcp');
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(coordinator.mcpPanel()).toBe(false);

    await coordinator.openHeaderOption('refresh', { onRefresh });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('syncs BTW route presentation when BTW opens and retires on background', () => {
    const chatRoute: Extract<Route, { kind: 'chat' }> = { kind: 'chat', target: sessionTarget };
    const routes = mockNsh.signal<Route[]>([chatRoute]);
    const op = makeOperation();
    const scope = mockNsh.signal<RuntimeScope | null>({ hostID: 'host-a', lease: 'lease-1' });
    const btwOpen = mockNsh.signal(false);
    const retire = vi.fn();
    const fakeOwner = {
      snapshot: () => ({ open: btwOpen(), draft: '', quotes: [], turns: [], revision: 1, presentationGeneration: 1 }),
      capturePresentation: () => ({ owner: {}, generation: 1 }),
      closePresentation: vi.fn(),
      close: () => btwOpen.set(false),
      retire,
      isCurrent: () => true,
      addQuote: () => true,
    };

    const coordinator = createChatOverlayCoordinator({
      target: sessionTarget,
      mode: createChatModeAdapter(sessionTarget),
      current: () => true,
      active: () => true,
      readOnlyPrompt: () => false,
      goalEnabled: () => false,
      editorFocused: () => false,
      selectedQuote: () => null,
      bodyRows: () => [],
      btw: {
        route: chatRoute,
        routes,
        pushRoute: route => routes.set([...routes(), route]),
        replaceRoute: (prev, next) => routes.set(routes().map(r => (r === prev ? next : r))),
        removeRoute: route => routes.set(routes().filter(r => r !== route)),
        runtimeScope: scope,
        createPageOperations: () => ({ operation: mockNsh.signal<PageOperation | null>(op), current: () => true }),
        changesGenerationContext: () => ({ preferredProviderID: 'openai', preferredModelID: 'gpt-5' }),
        turnModelName: () => 'GPT-5',
        createOwner: () => ({
          owner: fakeOwner as unknown as never,
          state: mockNsh.computed(() => fakeOwner.snapshot()),
        }),
      },
    });

    expect(coordinator.btw()).not.toBeNull();
    expect(coordinator.btwModel()).toEqual({ providerID: 'openai', modelID: 'gpt-5', label: 'GPT-5' });

    btwOpen.set(true);
    expect(routes()).toHaveLength(2);
    expect(routes().at(-1)?.kind).toBe('btw');
    expect(coordinator.btwOnTop()).toBe(true);

    mockNsh.lifecycle.set('background');
    expect(retire).toHaveBeenCalledTimes(1);
    expect(routes()).toHaveLength(1);
  });

  it('activates BTW and pushes its route when Chat replaces a new-session draft route in place via pageRoute', () => {
    const draftPageRoute: Route = { kind: 'new-session', directory: '/repo' };
    const chatRoute: Extract<Route, { kind: 'chat' }> = { kind: 'chat', target: sessionTarget };
    const routes = mockNsh.signal<readonly Route[]>([draftPageRoute]);
    const op = makeOperation();
    const scope = mockNsh.signal<RuntimeScope | null>(op.scope);
    const btwOpen = mockNsh.signal(false);
    const retire = vi.fn();
    let ownerCurrent: (() => boolean) | undefined;
    const fakeOwner = {
      snapshot: () => ({ open: btwOpen(), draft: '', quotes: [], turns: [], revision: btwOpen() ? 1 : 0, presentationGeneration: 1 }),
      capturePresentation: () => ({ owner: {}, generation: 1 }),
      closePresentation: vi.fn(),
      close: () => btwOpen.set(false),
      retire,
      isCurrent: () => ownerCurrent?.() === true,
      addQuote: () => true,
    };

    const coordinator = createChatOverlayCoordinator({
      target: sessionTarget,
      mode: createChatModeAdapter(sessionTarget),
      current: () => true,
      active: () => true,
      readOnlyPrompt: () => false,
      goalEnabled: () => false,
      editorFocused: () => false,
      selectedQuote: () => null,
      bodyRows: () => [],
      btw: {
        route: chatRoute,
        pageRoute: draftPageRoute,
        routes,
        pushRoute: route => routes.set([...routes(), route]),
        replaceRoute: (prev, next) => routes.set(routes().map(r => (r === prev ? next : r))),
        removeRoute: route => routes.set(routes().filter(r => r !== route)),
        runtimeScope: scope,
        createPageOperations: active => ({
          operation: mockNsh.computed<PageOperation | null>(() => (active() ? op : null)),
          current: () => active(),
        }),
        changesGenerationContext: () => ({}),
        turnModelName: () => '',
        createOwner: (_scope, current) => {
          ownerCurrent = current;
          return {
            owner: fakeOwner as unknown as never,
            state: mockNsh.computed(() => fakeOwner.snapshot()),
          };
        },
      },
    });

    expect(coordinator.btwRouteActive()).toBe(true);
    expect(coordinator.btwOperation()).toBe(op);
    expect(coordinator.btw()?.owner.isCurrent()).toBe(true);

    // Opening BTW pushes `{ kind: 'btw', source: chatRoute }` so retainedChatRoute() keeps the chat mounted
    btwOpen.set(true);
    expect(routes()).toHaveLength(2);
    expect(routes().at(-1)).toMatchObject({ kind: 'btw', source: chatRoute });
    expect(coordinator.btwOnTop()).toBe(true);
    expect(coordinator.btwRouteActive()).toBe(true);

    // Navigating away to an unrelated route retires the BTW owner
    routes.set([draftPageRoute, { kind: 'preview', title: 'Other', content: '' }]);
    expect(coordinator.btwRouteActive()).toBe(false);
    expect(retire).toHaveBeenCalledTimes(1);
  });
});

describe('chat-overlay-coordinator BTW in the two-pane detail column', () => {
  it('activates BTW from a route that lives in the detail stack and pushes its page onto the main stack', () => {
    const home: Route = { kind: 'root' };
    const chatRoute: Extract<Route, { kind: 'chat' }> = { kind: 'chat', target: sessionTarget };
    const routes = mockNsh.signal<readonly Route[]>([home]);
    const op = makeOperation();
    const btwOpen = mockNsh.signal(false);
    const retire = vi.fn();
    const fakeOwner = {
      snapshot: () => ({ open: btwOpen(), draft: '', quotes: [], turns: [], revision: btwOpen() ? 1 : 0, presentationGeneration: 1 }),
      capturePresentation: () => ({ owner: {}, generation: 1 }),
      closePresentation: vi.fn(),
      close: () => btwOpen.set(false),
      retire,
      isCurrent: () => true,
      addQuote: () => true,
    };
    // The chat is in the detail stack, so it is on top only while the main stack shows Home alone.
    const routeOnTop = (route: Route) => routes().length <= 1 ? route === home || route === chatRoute : routes().at(-1) === route;

    const coordinator = createChatOverlayCoordinator({
      target: sessionTarget,
      mode: createChatModeAdapter(sessionTarget),
      current: () => true,
      active: () => true,
      readOnlyPrompt: () => false,
      goalEnabled: () => false,
      editorFocused: () => false,
      selectedQuote: () => null,
      bodyRows: () => [],
      btw: {
        route: chatRoute,
        routes,
        isRouteOnTop: routeOnTop,
        pushRoute: route => routes.set([...routes(), route]),
        replaceRoute: (prev, next) => routes.set(routes().map(r => (r === prev ? next : r))),
        removeRoute: route => routes.set(routes().filter(r => r !== route)),
        runtimeScope: mockNsh.signal<RuntimeScope | null>(op.scope),
        createPageOperations: active => ({
          operation: mockNsh.computed<PageOperation | null>(() => (active() ? op : null)),
          current: () => active(),
        }),
        changesGenerationContext: () => ({}),
        turnModelName: () => '',
        createOwner: () => ({ owner: fakeOwner as unknown as never, state: mockNsh.computed(() => fakeOwner.snapshot()) }),
      },
    });

    expect(coordinator.btwRouteActive()).toBe(true);
    expect(coordinator.btwOperation()).toBe(op);

    btwOpen.set(true);
    expect(routes().at(-1)).toMatchObject({ kind: 'btw', source: chatRoute });
    expect(coordinator.btwOnTop()).toBe(true);
    expect(coordinator.btwRouteActive()).toBe(true);

    routes.set([home, { kind: 'preview', title: 'Other', content: '' }]);
    expect(coordinator.btwRouteActive()).toBe(false);
  });

  it('keeps main chat unblocked and BTW alive side-by-side when BTW opens in the right side pane', async () => {
    const home: Route = { kind: 'root' };
    const chatRoute: Extract<Route, { kind: 'chat' }> = { kind: 'chat', target: sessionTarget };
    const mainRoutes = mockNsh.signal<readonly Route[]>([home]);
    const sideRoutes = mockNsh.signal<readonly Route[]>([]);
    const allRoutes = mockNsh.computed<readonly Route[]>(() => [...mainRoutes(), ...sideRoutes()]);
    const op = makeOperation();
    const btwOpen = mockNsh.signal(false);
    const fakeOwner = {
      snapshot: () => ({ open: btwOpen(), draft: '', quotes: [], turns: [], revision: btwOpen() ? 1 : 0, presentationGeneration: 1 }),
      capturePresentation: () => ({ owner: {}, generation: 1 }),
      closePresentation: vi.fn(),
      close: () => btwOpen.set(false),
      retire: vi.fn(),
      isCurrent: () => true,
      addQuote: () => true,
    };
    const routeOnTop = (route: Route) => {
      if (mainRoutes().length > 1) return mainRoutes().at(-1) === route;
      const sideTop = sideRoutes().at(-1);
      return route === chatRoute || (sideTop !== undefined && route === sideTop) || (sideTop === undefined && route === home);
    };

    const coordinator = createChatOverlayCoordinator({
      target: sessionTarget,
      mode: createChatModeAdapter(sessionTarget),
      current: () => true,
      active: () => true,
      readOnlyPrompt: () => false,
      goalEnabled: () => false,
      editorFocused: () => false,
      selectedQuote: () => null,
      bodyRows: () => [],
      btwSideBySide: () => true,
      btw: {
        route: chatRoute,
        routes: allRoutes,
        isRouteOnTop: routeOnTop,
        pushRoute: route => sideRoutes.set([route]),
        replaceRoute: (prev, next) => sideRoutes.set(sideRoutes().map(r => (r === prev ? next : r))),
        removeRoute: route => sideRoutes.set(sideRoutes().filter(r => r !== route)),
        runtimeScope: mockNsh.signal<RuntimeScope | null>(op.scope),
        createPageOperations: active => ({
          operation: mockNsh.computed<PageOperation | null>(() => (active() ? op : null)),
          current: () => active(),
        }),
        changesGenerationContext: () => ({}),
        turnModelName: () => '',
        createOwner: () => ({ owner: fakeOwner as unknown as never, state: mockNsh.computed(() => fakeOwner.snapshot()) }),
      },
    });

    const onBtw = vi.fn();
    await coordinator.openHeaderOption('btw', { onBtw });
    expect(onBtw).toHaveBeenCalledTimes(1);

    btwOpen.set(true);
    expect(sideRoutes()).toHaveLength(1);
    expect(coordinator.btwOnTop()).toBe(true);
    expect(coordinator.liveContentBlocked()).toBe(false);

    // Transient panel cleanup (e.g. opening session info sheet) keeps the side-by-side BTW open.
    coordinator.closeTransientPanels();
    expect(btwOpen()).toBe(true);

    // A covering full-screen page suspends BTW on top.
    mainRoutes.set([home, { kind: 'preview', title: 'Cover', content: '' }]);
    expect(coordinator.btwOnTop()).toBe(false);
    expect(coordinator.btwRouteActive()).toBe(false);
  });
});

describe('chat-selection-controller (createChatSelectionController)', () => {
  function setupSelection(overrides?: { isRemote?: boolean; btwSideBySide?: () => boolean }) {
    const mode = createChatModeAdapter(sessionTarget, { isRemote: overrides?.isRemote });
    const op = makeOperation();
    const btwQuotes: string[] = [];
    const btwOpen = mockNsh.signal(false);
    const editorFocused = mockNsh.signal(false);
    const conversationQuotes = mockNsh.signal<readonly string[]>([]);
    const editCompactDraft = vi.fn();
    const clearSelection = vi.fn();
    const selectedText = vi.fn<() => Promise<string>>(async () => '**Quoted markdown**');
    const tv: QuoteTextViewRef = { node: { clearSelection }, selectedText };

    const controller = createChatSelectionController({
      mode,
      operation: () => op,
      operationCurrent: () => true,
      btwOperation: () => op,
      btw: () => ({
        operation: op,
        owner: {
          isCurrent: () => true,
          addQuote: (q: string) => {
            btwQuotes.push(q);
            return true;
          },
        },
        state: () => ({ open: btwOpen() }),
      }),
      btwSideBySide: overrides?.btwSideBySide,
      statusCurrent: () => true,
      isRouteOnTop: () => true,
      readOnlyPrompt: () => false,
      resizedComposer: () => false,
      recording: () => false,
      editorFocused,
      sending: () => false,
      canSend: () => true,
      inputMode: () => 'normal',
      conversationQuotes,
      editCompactDraft,
    });

    return { controller, tv, clearSelection, selectedText, conversationQuotes, btwQuotes, editCompactDraft, editorFocused, btwOpen };
  }

  it('preserves selection across press-clear race and appends quote + focuses composer', async () => {
    vi.useFakeTimers();
    const { controller, tv, selectedText, conversationQuotes, editCompactDraft, clearSelection, editorFocused } = setupSelection();

    editorFocused.set(true);
    controller.onQuoteSelection(tv, 'Plain text');
    await Promise.resolve();
    expect(mockNsh.Keyboard.dismiss).toHaveBeenCalledTimes(1);
    expect(controller.selectionBar()).toBe(true);

    // Press-down clears native TextView selection before onPress fires
    controller.holdSelectionBarPress();
    selectedText.mockResolvedValue('');
    controller.onQuoteSelection(tv, '');
    expect(controller.selectionBar()).toBe(true);

    await controller.quoteSelection(false);
    expect(conversationQuotes()).toEqual(['**Quoted markdown**']);
    expect(editCompactDraft).toHaveBeenCalledTimes(1);
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(controller.selectionBar()).toBe(false);
  });

  it('dismisses selection after release window or clear delay when not committed', () => {
    vi.useFakeTimers();
    const { controller, tv } = setupSelection();

    // Hold -> cleared while pressed -> release without commit -> dismissed after release delay
    controller.onQuoteSelection(tv, 'First');
    controller.holdSelectionBarPress();
    controller.onQuoteSelection(tv, '');
    controller.releaseSelectionBarPress();
    vi.advanceTimersByTime(SELECTION_BAR_RELEASE_DELAY_MS - 1);
    expect(controller.selectionBar()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(controller.selectionBar()).toBe(false);

    // Direct tap outside -> dismissed after clear delay
    controller.onQuoteSelection(tv, 'Second');
    controller.onQuoteSelection(tv, '');
    vi.advanceTimersByTime(SELECTION_CLEAR_DELAY_MS - 1);
    expect(controller.selectionBar()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(controller.selectionBar()).toBe(false);
  });

  it('supports askBtwWithSelection and copySelectedQuote and clears cleanly', async () => {
    const { controller, tv, btwQuotes, clearSelection } = setupSelection();

    controller.onQuoteSelection(tv, 'For BTW');
    await Promise.resolve();
    await controller.askBtwWithSelection();
    expect(btwQuotes).toEqual(['**Quoted markdown**']);
    expect(controller.selectionBar()).toBe(false);

    controller.onQuoteSelection(tv, 'For Clipboard');
    await Promise.resolve();
    const copied = await controller.copySelectedQuote();
    expect(copied).toBe(true);
    expect(mockNsh.Clipboard.writeText).toHaveBeenCalledWith('**Quoted markdown**');
    expect(controller.selectedQuote()).toBeNull();
    expect(clearSelection).toHaveBeenCalledTimes(2);
  });

  it('quotes the selection into the remote side conversation', async () => {
    const { controller, tv, btwQuotes } = setupSelection({ isRemote: true });

    controller.onQuoteSelection(tv, 'Remote quote');
    await Promise.resolve();
    await controller.askBtwWithSelection();
    expect(btwQuotes).toEqual(['**Quoted markdown**']);
    expect(controller.selectionBar()).toBe(false);
  });

  it('keeps text selection enabled for quoting into an already-open side-by-side BTW pane', async () => {
    const phone = setupSelection();
    phone.btwOpen.set(true);
    expect(phone.controller.selectionAllowed()).toBe(false);

    const wide = setupSelection({ btwSideBySide: () => true });
    wide.btwOpen.set(true);
    expect(wide.controller.selectionAllowed()).toBe(true);
    wide.controller.onQuoteSelection(wide.tv, 'Quoted while BTW open');
    await Promise.resolve();
    await wide.controller.askBtwWithSelection();
    expect(wide.btwQuotes).toEqual(['**Quoted markdown**']);
  });
});

describe('chat-scroll-controller (createChatScrollController)', () => {
  function setupScroll(target: ChatTarget = sessionTarget) {
    const mode = createChatModeAdapter(target);
    const current = mockNsh.signal(true);
    const active = mockNsh.signal(true);
    const isRouteOnTop = mockNsh.signal(true);
    const historyGeneration = mockNsh.signal(1);
    const more = mockNsh.signal(false);
    const loading = mockNsh.signal(false);
    const olderLoading = mockNsh.signal(false);
    const historyError = mockNsh.signal('');
    const hasGap = mockNsh.signal(false);
    const streamState = mockNsh.signal('live');
    const busy = mockNsh.signal(false);
    const sending = mockNsh.signal(false);
    const sendDispatchActive = mockNsh.signal(false);
    const sendFlightPending = mockNsh.signal(false);
    const streamingCount = mockNsh.signal(0);
    const replyStatusDisplayed = mockNsh.signal(false);
    const searchOpen = mockNsh.signal(false);
    const focusLoading = mockNsh.signal(false);
    const editorFocused = mockNsh.signal(false);
    const cancelSendFlight = vi.fn();
    const clearQuoteSelection = vi.fn();
    const scrollToEnd = vi.fn();

    const controller = createChatScrollController({
      mode,
      current,
      active,
      isRouteOnTop,
      operation: () => makeOperation(),
      historyGeneration,
      bodyRowCount: () => 5,
      historyKeys: () => ['a', 'b'],
      historyIndexOf: () => 0,
      more,
      loading,
      olderLoading,
      historyError,
      hasGap,
      streamState,
      loadOlder: vi.fn(async () => {}),
      loadLatestMessages: vi.fn(async () => {}),
      busy,
      sending,
      sendDispatchActive,
      sendFlightPending,
      cancelSendFlight,
      streamingCount,
      replyStatusDisplayed,
      searchOpen,
      focusLoading,
      editorFocused,
      footerContentKey: () => 'en:390',
      clearQuoteSelection,
    });

    controller.transcriptRef.set({ scrollToEnd } as unknown as ListRef);

    return {
      controller,
      scrollToEnd,
      current,
      active,
      busy,
      sending,
      sendDispatchActive,
      sendFlightPending,
      streamingCount,
      replyStatusDisplayed,
      searchOpen,
      focusLoading,
      editorFocused,
      cancelSendFlight,
      clearQuoteSelection,
    };
  }

  it('toggles followBottom on editorFocused or keyboard height with stable config object references', () => {
    const { controller, editorFocused, searchOpen } = setupScroll();

    expect(controller.followBottom()).toBe(false);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_IDLE);

    editorFocused.set(true);
    expect(controller.followBottom()).toBe(true);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_ACTIVE);

    editorFocused.set(false);
    expect(controller.followBottom()).toBe(false);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_IDLE);

    mockNsh.keyboardFrame.set({ height: 320, duration: 250 });
    expect(controller.followBottom()).toBe(true);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_ACTIVE);

    // Search suspends followBottom even while keyboard is open
    searchOpen.set(true);
    expect(controller.followBottom()).toBe(false);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_IDLE);
  });

  it('keeps native end-following off for a reader who left the latest end until they follow again', () => {
    const { controller, busy, editorFocused, scrollToEnd } = setupScroll();
    busy.set(true);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_ACTIVE);

    const latest = { offset: { x: 0, y: 400 }, size: { width: 400, height: 400 }, contentSize: { width: 400, height: 800 } };
    const events = controller.listHistoryEvents();
    events.onScroll(latest);
    events.onScrollDragStart(latest);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_IDLE);
    // Released 20pt from the end: still within the native 40pt threshold, which must not re-capture the reader.
    events.onScroll({ ...latest, offset: { x: 0, y: 380 } });
    events.onScrollEnd({ offset: { y: 380 } });
    expect(controller.following()).toBe(false);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_IDLE);

    editorFocused.set(true);
    mockNsh.keyboardFrame.set({ height: 320, duration: 250 });
    controller.composerHeight.set(260);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_IDLE);
    expect(scrollToEnd).not.toHaveBeenCalled();

    events.onScrollDragStart({ offset: { x: 0, y: 380 } });
    events.onScroll(latest);
    events.onScrollEnd({ offset: { y: 400 } });
    expect(controller.following()).toBe(true);
    expect(controller.followBottomConfig()).toBe(FOLLOW_BOTTOM_ACTIVE);
  });

  it('auto-scrolls to end (animated: false) when composerHeight or keyboard height grows while following', () => {
    const { controller, scrollToEnd, sendFlightPending } = setupScroll();

    expect(controller.following()).toBe(true);
    controller.composerHeight.set(220);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });

    // Shrinking does not scroll
    controller.composerHeight.set(180);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    // Keyboard opening while following scrolls to end
    mockNsh.keyboardFrame.set({ height: 310, duration: 250 });
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
    expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: false });

    // User scrolled up (following === false) -> must NOT scroll on growth
    controller.setFollowing(false);
    controller.composerHeight.set(260);
    mockNsh.keyboardFrame.set({ height: 360, duration: 100 });
    expect(scrollToEnd).toHaveBeenCalledTimes(2);

    // During active sendFlight.pending() -> must NOT scroll on growth
    controller.setFollowing(true);
    sendFlightPending.set(true);
    controller.composerHeight.set(300);
    expect(scrollToEnd).toHaveBeenCalledTimes(2);
  });

  it('resumeLatest restores the dock on arrival and sets following true', () => {
    const { controller, scrollToEnd } = setupScroll();

    const frame = { offset: { x: 0, y: 400 }, size: { width: 400, height: 400 }, contentSize: { width: 400, height: 800 } };
    const events = controller.listHistoryEvents();
    events.onScroll(frame);
    events.onScrollDragStart(frame);
    events.onScroll({ ...frame, offset: { x: 0, y: 100 } });
    events.onScrollEnd({ offset: { y: 100 } });
    controller.setFollowing(false);
    controller.resumeLatest();

    expect(controller.following()).toBe(true);
    expect(controller.chromeState().dock).toBe(1);
    expect(scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: true });
    events.onScroll(frame);
    expect(controller.chromeState().dock).toBe(0);
  });

  it('dispatches scroll drag start, viewport metrics, and assistant vs session following semantics', () => {
    const session = setupScroll(sessionTarget);
    session.sendFlightPending.set(true);

    const events = session.controller.listHistoryEvents();
    events.onScrollDragStart({ offset: { x: 0, y: 100 } });
    expect(session.clearQuoteSelection).toHaveBeenCalledTimes(1);
    expect(session.cancelSendFlight).toHaveBeenCalledTimes(1);
    expect(session.controller.following()).toBe(false);

    events.onScroll({ offset: { x: 0, y: 400 }, size: { width: 390, height: 600 }, contentSize: { width: 390, height: 1000 } });
    expect(session.controller.transcriptViewportHeight()).toBe(600);
    expect(session.controller.transcriptScrollMetrics()).toEqual({ contentHeight: 1000, viewportHeight: 600 });

    events.onScrollEnd({ offset: { y: 400 } });
    expect(session.controller.following()).toBe(true);
    expect(session.controller.atLatest()).toBe(true);

    // Assistant mode computes following from contactEndOffset - offset.y <= 8
    const assistant = setupScroll(assistantTarget);
    const aEvents = assistant.controller.listHistoryEvents();
    aEvents.onScrollDragStart({ offset: { x: 0, y: 200 } });
    aEvents.onScroll({ offset: { x: 0, y: 200 }, size: { width: 390, height: 500 }, contentSize: { width: 390, height: 900 } });
    aEvents.onScrollEnd({ offset: { y: 200 } });
    expect(assistant.controller.following()).toBe(false);
    aEvents.onScrollEnd({ offset: { y: 395 } });
    expect(assistant.controller.following()).toBe(true);
  });
});
