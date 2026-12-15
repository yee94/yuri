import { computed, host, platform, signal, type Accessor } from 'nsh';
import type { PageOperation } from './page-operations';
import { native } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import {
  clampSpeechRate,
  createSpeechController,
  nextSpeechRate,
  retrySpeechSettingsRead,
  type SpeechIntent,
  type SpeechOperationSource,
  type SpeechPassage,
  type SpeechPlaybackResult,
  type SpeechPlayMeta,
  type SpeechSettings,
  type SpeechState,
} from './speech-core';
import { app, captureHostRequest } from './state';
import { observeNativeVoiceSettings } from './voice-settings';

export type GlobalSpeechErrorKey = 'chat.messageBody.tts.failed' | 'chat.messageBody.tts.notConfigured';

export type GlobalSpeechSourceMeta = {
  hostID: string;
  scope: RuntimeScope;
  scopeKey: string;
  messageID: string;
  title?: string;
  subtitle?: string;
  onReveal?: () => void;
};

export type MobilePlayerAnchor = {
  composerHeight: number;
  tabBarHeight: number;
  inChat: boolean;
};

export type DesktopPlayerAnchor = {
  composerHeight: number;
  workStatusReserve: number;
  inChat: boolean;
};

export function isSpeechNotConfiguredError(cause: unknown): boolean {
  const raw = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  const lower = raw.trim().toLowerCase();
  if (!lower) return false;
  return (
    lower === 'speech_not_configured' ||
    lower.includes('api key') ||
    lower.includes('not configured') ||
    lower.includes('server url') ||
    lower.includes('select a server speech provider')
  );
}

const mobileAnchor = signal<MobilePlayerAnchor>({ composerHeight: 0, tabBarHeight: 0, inChat: false });
const desktopAnchors = signal<Record<string, DesktopPlayerAnchor>>({});

let mobileComposerToken = 0;
export function claimMobileComposerAnchor() {
  const token = ++mobileComposerToken;
  return {
    update(composerHeight: number, active: boolean) {
      if (token !== mobileComposerToken && active) return;
      const prev = mobileAnchor();
      if (active) {
        if (prev.inChat && prev.composerHeight === composerHeight) return;
        mobileAnchor.set({ ...prev, composerHeight, inChat: true });
      } else if (token === mobileComposerToken && prev.inChat) {
        mobileAnchor.set({ ...prev, composerHeight: 0, inChat: false });
      }
    },
    release() {
      if (token !== mobileComposerToken) return;
      const prev = mobileAnchor();
      if (prev.inChat) mobileAnchor.set({ ...prev, composerHeight: 0, inChat: false });
    },
  };
}

export function updateMobileTabBarHeight(tabBarHeight: number) {
  const prev = mobileAnchor();
  if (prev.tabBarHeight === tabBarHeight) return;
  mobileAnchor.set({ ...prev, tabBarHeight });
}

export function mobilePlayerAnchor(): MobilePlayerAnchor {
  return mobileAnchor();
}

const desktopAnchorTokens = new Map<string, number>();
export function claimDesktopComposerAnchor(windowId: string) {
  const next = (desktopAnchorTokens.get(windowId) ?? 0) + 1;
  desktopAnchorTokens.set(windowId, next);
  return {
    update(composerHeight: number, workStatusReserve: number, active: boolean) {
      if (desktopAnchorTokens.get(windowId) !== next && active) return;
      const all = desktopAnchors();
      const prev = all[windowId];
      if (active) {
        if (prev?.inChat && prev.composerHeight === composerHeight && prev.workStatusReserve === workStatusReserve) return;
        desktopAnchors.set({ ...all, [windowId]: { composerHeight, workStatusReserve, inChat: true } });
      } else if (desktopAnchorTokens.get(windowId) === next && prev?.inChat) {
        desktopAnchors.set({ ...all, [windowId]: { composerHeight: 0, workStatusReserve: 0, inChat: false } });
      }
    },
    release() {
      if (desktopAnchorTokens.get(windowId) !== next) return;
      const all = desktopAnchors();
      const prev = all[windowId];
      if (prev?.inChat) {
        desktopAnchors.set({ ...all, [windowId]: { composerHeight: 0, workStatusReserve: 0, inChat: false } });
      }
    },
  };
}

export function desktopPlayerAnchor(windowId: string): DesktopPlayerAnchor {
  return desktopAnchors()[windowId] ?? { composerHeight: 0, workStatusReserve: 0, inChat: false };
}

type GlobalSpeechInternal = {
  state: Accessor<SpeechState>;
  passage: Accessor<SpeechPassage | null>;
  following: ReturnType<typeof signal<boolean>>;
  source: Accessor<GlobalSpeechSourceMeta | null>;
  visible: Accessor<boolean>;
  rate: Accessor<number>;
  play: (input: {
    messageID: string;
    text: string;
    restart?: boolean;
    playSource?: SpeechOperationSource;
    scope: RuntimeScope;
    scopeKey: string;
    request?: PageOperation['request'];
    title?: string;
    subtitle?: string;
    onReveal?: () => void;
    onError?: (key: GlobalSpeechErrorKey) => void;
    preferredModel?: () => { providerID?: string; modelID?: string };
    playbackConfigured?: boolean;
  }) => Promise<SpeechPlaybackResult>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  togglePlayPause: () => Promise<void>;
  seek: (position: number) => Promise<void>;
  seekBy: (delta: number) => Promise<void>;
  setRate: (rate: number) => Promise<number>;
  cycleRate: () => Promise<number>;
  stop: (source?: SpeechOperationSource) => Promise<void>;
  awake: (enabled: boolean) => Promise<boolean>;
  subscribeIntent: (fn: (intent: SpeechIntent) => void) => () => void;
  revealSource: () => void;
};

let singleton: GlobalSpeechInternal | undefined;
let ownerSerial = 0;

export function getGlobalSpeech(): GlobalSpeechInternal {
  if (singleton) return singleton;

  const raw = signal<SpeechState>({ status: 'unloaded', rate: 1 });
  const passage = signal<SpeechPassage | null>(null);
  const following = signal(true);
  const source = signal<GlobalSpeechSourceMeta | null>(null);
  const listeners = new Set<(intent: SpeechIntent) => void>();

  let controller: ReturnType<typeof createSpeechController> | undefined;
  let boundScope: RuntimeScope | null = null;
  let boundRequest: PageOperation['request'] | null = null;
  let activeErrorHandler: ((key: GlobalSpeechErrorKey) => void) | undefined;
  let activePreferredModel: (() => { providerID?: string; modelID?: string }) | undefined;
  let activePlaybackConfigured: boolean | undefined;
  let rateSaveTimer: ReturnType<typeof setTimeout> | undefined;

  const visible = computed(() => {
    const st = raw().status;
    return st === 'loading' || st === 'playing' || st === 'paused' || st === 'buffering';
  });

  const rate = computed(() => clampSpeechRate(raw().rate ?? raw().settings?.rate ?? 1));

  function ensureController(scope: RuntimeScope, requestFn: PageOperation['request']) {
    if (controller && boundScope && sameRuntimeScope(boundScope, scope)) {
      boundRequest = requestFn;
      return controller;
    }
    const prev = controller;
    controller = undefined;
    if (prev) void prev.dispose().catch(() => {});
    boundScope = scope;
    boundRequest = requestFn;
    passage.set(null);
    source.set(null);
    raw.set({ status: 'unloaded', rate: rate() });

    const owner = `global-speech-${Date.now()}-${++ownerSerial}`;
    const isCurrent = () => controller === next && !!boundScope && sameRuntimeScope(boundScope, scope);
    const next = createSpeechController({
      owner,
      mediaMode: true,
      current: isCurrent,
      call: async (name, body) => {
        if (!['speech.release', 'speech.stop'].includes(name) && !isCurrent()) {
          throw new Error('speech_operation_stale');
        }
        const needsHost =
          (platform.os === 'macos' || platform.os === 'windows') &&
          ['speech.prepare', 'speech.play', 'speech.segment'].includes(name);
        const payload = needsHost ? { ...body, expectedHost: scope } : body;
        if (name === 'speech.prepare') {
          return retrySpeechSettingsRead(() => native(name, payload), isCurrent);
        }
        if (name === 'speech.play' || name === 'speech.segment') {
          return native(name, payload, { timeout: 0 });
        }
        return native(name, payload);
      },
      changed: v => {
        if (controller !== next) return;
        raw.set(v);
        if (v.status === 'idle' || v.status === 'unloaded' || v.status === 'error') {
          source.set(null);
        }
      },
      playbackFailed: (src, failure) => {
        if (src === 'manual' && isCurrent()) {
          const notConfigured = activePlaybackConfigured === false || isSpeechNotConfiguredError(failure);
          activeErrorHandler?.(notConfigured ? 'chat.messageBody.tts.notConfigured' : 'chat.messageBody.tts.failed');
        }
      },
      passage: v => {
        if (controller === next) passage.set(v);
      },
      summarize: async text => {
        const req = boundRequest ?? captureHostRequest();
        const pref = activePreferredModel?.();
        const r = (await req('/api/small-model/generate', 'POST', {
          prompt: text,
          system:
            'Summarize the assistant reply for text-to-speech listening. Reply with 2-4 sentences of plain spoken prose in the same language as the reply. No markdown, no lists, no code — mention code changes briefly in words instead.',
          ...(pref?.providerID ? { preferredProviderID: pref.providerID } : {}),
          ...(pref?.modelID ? { preferredModelID: pref.modelID } : {}),
        })) as { text?: unknown };
        return typeof r?.text === 'string' ? r.text : null;
      },
    });
    controller = next;
    next.subscribeIntent(intent => {
      if (intent.kind === 'play') following.set(true);
      listeners.forEach(fn => fn(intent));
    });
    return next;
  }

  for (const eventName of ['speech.state', 'speech.playing', 'speech.subtitle', 'speech.position', 'speech.invalidated']) {
    host.on(eventName, payload => {
      controller?.event(eventName, payload);
    });
  }

  function schedulePersistRate(nextRate: number) {
    if (rateSaveTimer) clearTimeout(rateSaveTimer);
    const req = boundRequest;
    if (!req) return;
    rateSaveTimer = setTimeout(() => {
      rateSaveTimer = undefined;
      void req('/api/voice/settings', 'PUT', { speechRate: nextRate }).catch(() => {});
    }, 350);
  }

  singleton = {
    state: raw,
    passage,
    following,
    source,
    visible,
    rate,
    async play(input) {
      const req = input.request ?? captureHostRequest();
      activeErrorHandler = input.onError;
      activePreferredModel = input.preferredModel;
      activePlaybackConfigured = input.playbackConfigured;
      const ctrl = ensureController(input.scope, req);
      source.set({
        hostID: input.scope.hostID,
        scope: input.scope,
        scopeKey: input.scopeKey,
        messageID: input.messageID,
        title: input.title,
        subtitle: input.subtitle,
        onReveal: input.onReveal,
      });
      const meta: SpeechPlayMeta = {
        title: input.title,
        subtitle: input.subtitle,
      };
      return ctrl.play(input.messageID, input.text, input.restart ?? false, input.playSource ?? 'manual', () => true, meta);
    },
    async pause() {
      await controller?.pause();
    },
    async resume() {
      await controller?.resume();
    },
    async togglePlayPause() {
      await controller?.togglePlayPause();
    },
    async seek(position: number) {
      await controller?.seek(position);
    },
    async seekBy(delta: number) {
      await controller?.seekBy(delta);
    },
    async setRate(nextRate: number) {
      const applied = controller ? await controller.setRate(nextRate) : clampSpeechRate(nextRate);
      if (!controller) raw.set({ ...raw(), rate: applied });
      schedulePersistRate(applied);
      return applied;
    },
    async cycleRate() {
      const next = nextSpeechRate(rate());
      return singleton!.setRate(next);
    },
    async stop(stopSource: SpeechOperationSource = 'manual') {
      source.set(null);
      await controller?.stop(stopSource);
    },
    async awake(enabled: boolean) {
      return controller?.awake(enabled) ?? false;
    },
    subscribeIntent(fn: (intent: SpeechIntent) => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    revealSource() {
      const active = source();
      if (!active) return;
      following.set(true);
      active.onReveal?.();
    },
  };

  return singleton;
}

/**
 * Bind a chat/document surface to the global TTS media player singleton.
 * Playback survives navigating away or switching sessions; transcript highlights and
 * active speaker state stay scoped to this surface's messages.
 */
export function bindGlobalSpeechSurface(input: {
  current: () => boolean;
  scopeKey: () => string;
  operation?: () => PageOperation | null;
  settings?: () => SpeechSettings | undefined;
  preferredModel?: () => { providerID?: string; modelID?: string };
  title?: () => string | undefined;
  subtitle?: () => string | undefined;
  onReveal?: (messageID: string) => void;
  onError?: (key: GlobalSpeechErrorKey) => void;
}) {
  const global = getGlobalSpeech();
  const initialRequest = captureHostRequest();
  const scope = () => (input.current() ? (input.operation ? input.operation()?.scope : app.runtimeScope()) : null);
  const observedVoice = input.settings ? undefined : observeNativeVoiceSettings(scope);
  const publicSettings = input.settings ?? (() => observedVoice?.()?.playback);

  const ownsPlayback = computed(() => {
    const active = global.source();
    return !!active && active.scopeKey === input.scopeKey();
  });

  const state = computed<SpeechState>(() => {
    const g = global.state();
    const s = input.current() ? (ownsPlayback() ? g.settings ?? publicSettings() : publicSettings()) : undefined;
    if (ownsPlayback()) {
      return s === g.settings ? g : { ...g, settings: s };
    }
    return {
      status: s ? 'idle' : 'unloaded',
      settings: s,
      rate: s?.rate ?? g.rate,
    };
  });

  const passage = computed<SpeechPassage | null>(() => (ownsPlayback() ? global.passage() : null));
  const target = computed(() => {
    if (!ownsPlayback()) return undefined;
    return ['loading', 'playing', 'paused', 'buffering'].includes(global.state().status) ? global.state().messageID : undefined;
  });

  const play = async (
    id: string,
    text: string,
    restart = false,
    playSource: SpeechOperationSource = 'manual',
    _targetCurrent?: () => boolean,
  ): Promise<SpeechPlaybackResult> => {
    if (!input.current()) return 'cancelled';
    const op = input.operation?.();
    const activeScope = op?.scope ?? app.runtimeScope();
    if (!activeScope) return 'unavailable';
    return global.play({
      messageID: id,
      text,
      restart,
      playSource,
      scope: activeScope,
      scopeKey: input.scopeKey(),
      request: op?.request ?? initialRequest,
      title: input.title?.(),
      subtitle: input.subtitle?.() ?? 'Yuri',
      onReveal: () => input.onReveal?.(id),
      onError: input.onError,
      preferredModel: input.preferredModel,
      playbackConfigured: observedVoice?.()?.playbackConfigured,
    });
  };

  return {
    state,
    passage,
    following: global.following,
    target,
    dispose: async () => {},
    prepared: () => !!state().settings,
    capture: () => ({
      play,
      stop: (src?: SpeechOperationSource) => global.stop(src),
      pause: () => global.pause(),
      resume: () => global.resume(),
      togglePlayPause: () => global.togglePlayPause(),
      canResume: () => false,
    }),
    play,
    stop: (src?: SpeechOperationSource) => global.stop(src),
    pause: () => global.pause(),
    resume: () => global.resume(),
    togglePlayPause: () => global.togglePlayPause(),
    seek: (position: number) => global.seek(position),
    seekBy: (delta: number) => global.seekBy(delta),
    setRate: (rate: number) => global.setRate(rate),
    awake: (enabled: boolean) => global.awake(enabled),
    subscribeIntent: (fn: (intent: SpeechIntent) => void) => global.subscribeIntent(fn),
  };
}
