import { computed, effect, host, platform, signal, untracked, type Accessor } from 'nsh';
import type { PageOperation } from './page-operations';
import { bindRemoteRequest, bindRequest, native } from './runtime';
import { sameRuntimeScope, type RuntimeScope, type RemoteRuntimeTarget } from './runtime-scope';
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
  scope: RuntimeScope | null;
  scopeKey: string;
  messageID: string;
  title?: string;
  subtitle?: string;
  onReveal?: () => void;
};

export type GlobalSpeechQueueItem = {
  id: string;
  messageID: string;
  text: string;
  title?: string;
  subtitle?: string;
  scopeKey: string;
  hostID: string;
  remote?: RemoteRuntimeTarget;
  position: number;
  duration: number | null;
};

type PersistedGlobalSpeechSnapshot = {
  version: 1;
  activeId: string;
  rate: number;
  playlist: GlobalSpeechQueueItem[];
};

const PERSIST_KEY = 'yuri.tts.globalPlayer.v1';
const MAX_PLAYLIST_ITEMS = 20;
const MAX_PERSIST_TEXT_LEN = 40_000;

function readStorage(): Storage | null {
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage;
    return s && typeof s.getItem === 'function' ? s : null;
  } catch {
    return null;
  }
}

function loadPersistedSnapshot(): PersistedGlobalSpeechSnapshot | null {
  const storage = readStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(PERSIST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedGlobalSpeechSnapshot>;
    if (parsed?.version !== 1 || typeof parsed.activeId !== 'string' || !Array.isArray(parsed.playlist)) {
      return null;
    }
    const items: GlobalSpeechQueueItem[] = [];
    for (const entry of parsed.playlist) {
      if (
        !entry ||
        typeof entry.id !== 'string' ||
        typeof entry.messageID !== 'string' ||
        typeof entry.text !== 'string' ||
        !entry.text.trim() ||
        typeof entry.scopeKey !== 'string' ||
        typeof entry.hostID !== 'string'
      ) {
        continue;
      }
      items.push({
        id: entry.id,
        messageID: entry.messageID,
        text: entry.text.slice(0, MAX_PERSIST_TEXT_LEN),
        title: typeof entry.title === 'string' ? entry.title : undefined,
        subtitle: typeof entry.subtitle === 'string' ? entry.subtitle : undefined,
        scopeKey: entry.scopeKey,
        hostID: entry.hostID,
        remote: entry.remote,
        position: typeof entry.position === 'number' && Number.isFinite(entry.position) && entry.position >= 0 ? entry.position : 0,
        duration: typeof entry.duration === 'number' && Number.isFinite(entry.duration) && entry.duration > 0 ? entry.duration : null,
      });
    }
    if (!items.length) return null;
    const activeId = items.some(item => item.id === parsed.activeId) ? parsed.activeId : items[items.length - 1]!.id;
    const rate = typeof parsed.rate === 'number' ? clampSpeechRate(parsed.rate) : 1;
    return { version: 1, activeId, rate, playlist: items };
  } catch {
    return null;
  }
}

function savePersistedSnapshot(snapshot: PersistedGlobalSpeechSnapshot | null) {
  const storage = readStorage();
  if (!storage) return;
  try {
    if (!snapshot || !snapshot.playlist.length) {
      storage.removeItem(PERSIST_KEY);
      return;
    }
    storage.setItem(PERSIST_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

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
  playlist: Accessor<GlobalSpeechQueueItem[]>;
  activeTrack: Accessor<GlobalSpeechQueueItem | null>;
  visible: Accessor<boolean>;
  rate: Accessor<number>;
  play: (input: {
    messageID: string;
    text: string;
    restart?: boolean;
    playSource?: SpeechOperationSource;
    scope: RuntimeScope;
    remote?: RemoteRuntimeTarget;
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
  toggleFollow: () => void;
  registerFollowResume: (scopeKey: () => string, resume: () => void, active: () => boolean) => () => void;
  refreshSurfaceBinding: (scopeKey: string, onReveal?: (messageID: string) => void, onError?: (key: GlobalSpeechErrorKey) => void) => void;
};

let singleton: GlobalSpeechInternal | undefined;
let ownerSerial = 0;

export function getGlobalSpeech(): GlobalSpeechInternal {
  if (singleton) return singleton;

  const restored = loadPersistedSnapshot();
  const initialTrack = restored ? restored.playlist.find(item => item.id === restored.activeId) ?? restored.playlist[restored.playlist.length - 1] ?? null : null;

  const raw = signal<SpeechState>(
    initialTrack
      ? {
          status: 'paused',
          messageID: initialTrack.messageID,
          position: initialTrack.position,
          buffered: initialTrack.position,
          duration: initialTrack.duration,
          rate: restored?.rate ?? 1,
        }
      : { status: 'unloaded', rate: 1 },
  );
  const passage = signal<SpeechPassage | null>(null);
  const following = signal(true);
  const playlist = signal<GlobalSpeechQueueItem[]>(restored?.playlist ?? []);
  const activeTrackId = signal<string | null>(initialTrack?.id ?? null);
  const activeTrack = computed<GlobalSpeechQueueItem | null>(() => {
    const id = activeTrackId();
    if (!id) return null;
    return playlist().find(item => item.id === id) ?? null;
  });
  const source = signal<GlobalSpeechSourceMeta | null>(
    initialTrack
      ? {
          hostID: initialTrack.hostID,
          scope: null,
          scopeKey: initialTrack.scopeKey,
          messageID: initialTrack.messageID,
          title: initialTrack.title,
          subtitle: initialTrack.subtitle,
        }
      : null,
  );
  const listeners = new Set<(intent: SpeechIntent) => void>();
  const followHandlers = new Set<{ scopeKey: () => string; resume: () => void; active: () => boolean }>();

  let controller: ReturnType<typeof createSpeechController> | undefined;
  let boundScope: RuntimeScope | null = null;
  let boundRemote: RemoteRuntimeTarget | undefined;
  let boundRequest: PageOperation['request'] | null = null;
  let activeErrorHandler: ((key: GlobalSpeechErrorKey) => void) | undefined;
  let activeRevealHandler: (() => void) | undefined;
  let activePreferredModel: (() => { providerID?: string; modelID?: string }) | undefined;
  let activePlaybackConfigured: boolean | undefined;
  let rateSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let hasLiveNativeStream = false;
  let explicitCloseRequested = false;

  const visible = computed(() => {
    const st = raw().status;
    return st === 'loading' || st === 'playing' || st === 'paused' || st === 'buffering';
  });

  const rate = computed(() => clampSpeechRate(raw().rate ?? raw().settings?.rate ?? 1));

  function persistNow() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    const id = activeTrackId();
    const list = playlist();
    if (!id || !list.length) {
      savePersistedSnapshot(null);
      return;
    }
    savePersistedSnapshot({ version: 1, activeId: id, rate: rate(), playlist: list });
  }

  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = undefined;
      persistNow();
    }, 500);
  }

  function upsertPlaylistTrack(track: GlobalSpeechQueueItem) {
    const currentList = playlist();
    const idx = currentList.findIndex(item => item.id === track.id);
    const nextList =
      idx >= 0
        ? currentList.map((item, i) => (i === idx ? track : item))
        : [...currentList.slice(-(MAX_PLAYLIST_ITEMS - 1)), track];
    playlist.set(nextList);
    activeTrackId.set(track.id);
    persistNow();
  }

  function updateActiveTrackProgress(position?: number, duration?: number | null) {
    const id = activeTrackId();
    if (!id) return;
    const currentList = playlist();
    const idx = currentList.findIndex(item => item.id === id);
    if (idx < 0) return;
    const prev = currentList[idx]!;
    const nextPos = typeof position === 'number' && Number.isFinite(position) && position >= 0 ? position : prev.position;
    const nextDur = duration === undefined ? prev.duration : duration;
    if (Math.abs(nextPos - prev.position) < 0.25 && nextDur === prev.duration) return;
    playlist.set(currentList.map((item, i) => (i === idx ? { ...item, position: nextPos, duration: nextDur } : item)));
    schedulePersist();
  }

  function ensureController(scope: RuntimeScope, requestFn: PageOperation['request'], remote?: RemoteRuntimeTarget) {
    // Keep the live audio stream alive across page closes/reopens and same-host lease refreshes.
    if (controller && boundScope && JSON.stringify(remote) === JSON.stringify(boundRemote) && (sameRuntimeScope(boundScope, scope) || boundScope.hostID === scope.hostID)) {
      boundScope = scope;
      boundRequest = requestFn;
      return controller;
    }
    const prev = controller;
    boundRemote = remote;
    controller = undefined;
    hasLiveNativeStream = false;
    if (prev) void prev.dispose().catch(() => {});
    boundScope = scope;
    boundRequest = requestFn;
    passage.set(null);

    const owner = `global-speech-${Date.now()}-${++ownerSerial}`;
    const isCurrent = () => controller === next && !!boundScope;
    const next = createSpeechController({
      owner,
      mediaMode: true,
      current: isCurrent,
      call: async (name, body) => {
        if (!['speech.release', 'speech.stop'].includes(name) && !isCurrent()) {
          throw new Error('speech_operation_stale');
        }
        const activeScope = boundScope ?? scope;
        const needsHost =
          (platform.os === 'macos' || platform.os === 'windows') &&
          ['speech.prepare', 'speech.play', 'speech.segment'].includes(name);
        const payload = remote && name === 'speech.prepare' ? { ...body, expectedHost: activeScope, remoteTarget: remote }
          : needsHost ? { ...body, expectedHost: activeScope } : body;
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
        if (['loading', 'playing', 'paused', 'buffering'].includes(v.status)) {
          hasLiveNativeStream = true;
          raw.set(v);
          updateActiveTrackProgress(v.position, v.duration);
          return;
        }
        const wasLive = hasLiveNativeStream;
        hasLiveNativeStream = false;
        // Keep the active track docked in the player (paused/replayable) after natural completion
        // unless the user manually closed the player.
        if (v.status === 'idle' && wasLive && !explicitCloseRequested && activeTrack()) {
          const track = activeTrack()!;
          const finalDuration = raw().duration ?? track.duration ?? raw().buffered ?? track.position;
          const parkedPosition = typeof finalDuration === 'number' && Number.isFinite(finalDuration) && finalDuration > 0 ? finalDuration : raw().position ?? track.position;
          updateActiveTrackProgress(parkedPosition, typeof finalDuration === 'number' && finalDuration > 0 ? finalDuration : track.duration);
          raw.set({
            ...v,
            status: 'paused',
            messageID: track.messageID,
            position: parkedPosition,
            buffered: Math.max(parkedPosition, raw().buffered ?? 0),
            duration: typeof finalDuration === 'number' && finalDuration > 0 ? finalDuration : null,
            rate: v.rate ?? rate(),
            retrying: false,
          });
          return;
        }
        raw.set(v);
        if (explicitCloseRequested) {
          source.set(null);
          activeTrackId.set(null);
          playlist.set([]);
          persistNow();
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
    if (boundRemote) return;
    const req = boundRequest ?? captureHostRequest();
    if (!req) return;
    rateSaveTimer = setTimeout(() => {
      rateSaveTimer = undefined;
      void req('/api/voice/settings', 'PUT', { speechRate: nextRate }).catch(() => {});
    }, 350);
  }

  async function playFromTrack(track: GlobalSpeechQueueItem): Promise<void> {
    const scope = source()?.scope ?? boundScope ?? app.runtimeScope();
    if (!scope || scope.hostID !== track.hostID) return;
    await singleton!.play({
      messageID: track.messageID,
      text: track.text,
      restart: true,
      playSource: 'manual',
      scope,
      scopeKey: track.scopeKey,
      remote: track.remote,
      request: track.remote ? undefined : bindRequest(scope),
      title: track.title,
      subtitle: track.subtitle,
      onReveal: source()?.onReveal,
      onError: activeErrorHandler,
      preferredModel: activePreferredModel,
      playbackConfigured: activePlaybackConfigured,
    });
  }

  singleton = {
    state: raw,
    passage,
    following,
    source,
    playlist,
    activeTrack,
    visible,
    rate,
    async play(input) {
      explicitCloseRequested = false;
      const req = input.remote ? bindRemoteRequest(input.scope, input.remote) : input.request ?? captureHostRequest();
      activeErrorHandler = input.onError;
      activeRevealHandler = input.onReveal;
      activePreferredModel = input.preferredModel;
      activePlaybackConfigured = input.playbackConfigured;
      const previousController = controller;
      const involvesRemote = !!(boundRemote || input.remote);
      const ctrl = ensureController(input.scope, req, input.remote);
      const trackId = `${input.scopeKey}::${input.messageID}`;
      upsertPlaylistTrack({
        id: trackId,
        messageID: input.messageID,
        text: input.text.slice(0, MAX_PERSIST_TEXT_LEN),
        title: input.title,
        subtitle: input.subtitle,
        scopeKey: input.scopeKey,
        remote: input.remote,
        hostID: input.scope.hostID,
        position: 0,
        duration: null,
      });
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
        rate: involvesRemote && ctrl !== previousController ? undefined : rate(),
      };
      return ctrl.play(input.messageID, input.text, input.restart ?? false, input.playSource ?? 'manual', () => true, meta);
    },
    async pause() {
      if (controller && hasLiveNativeStream) {
        await controller.pause();
        return;
      }
      if (activeTrack()) {
        raw.set({ ...raw(), status: 'paused', retrying: false });
      }
    },
    async resume() {
      if (controller && hasLiveNativeStream) {
        await controller.resume();
        return;
      }
      const track = activeTrack();
      if (track) await playFromTrack(track);
    },
    async togglePlayPause() {
      const st = raw().status;
      if (st === 'paused') {
        await singleton!.resume();
      } else if (st === 'playing' || st === 'buffering' || st === 'loading') {
        await singleton!.pause();
      }
    },
    async seek(position: number) {
      if (controller && hasLiveNativeStream) {
        await controller.seek(position);
        return;
      }
      const track = activeTrack();
      if (track) {
        const clamped = Math.max(0, Math.min(raw().buffered ?? track.duration ?? position, position));
        raw.set({ ...raw(), position: clamped });
        updateActiveTrackProgress(clamped, raw().duration);
      }
    },
    async seekBy(delta: number) {
      if (controller && hasLiveNativeStream) {
        await controller.seekBy(delta);
        return;
      }
      await singleton!.seek((raw().position ?? 0) + delta);
    },
    async setRate(nextRate: number) {
      const applied = controller && hasLiveNativeStream ? await controller.setRate(nextRate) : clampSpeechRate(nextRate);
      if (!controller || !hasLiveNativeStream) raw.set({ ...raw(), rate: applied });
      persistNow();
      schedulePersistRate(applied);
      return applied;
    },
    async cycleRate() {
      const next = nextSpeechRate(rate());
      return singleton!.setRate(next);
    },
    async stop(stopSource: SpeechOperationSource = 'manual') {
      explicitCloseRequested = true;
      hasLiveNativeStream = false;
      source.set(null);
      activeTrackId.set(null);
      playlist.set([]);
      persistNow();
      passage.set(null);
      if (controller) {
        await controller.stop(stopSource);
      } else {
        raw.set({ status: 'idle', rate: rate() });
      }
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
      (activeRevealHandler ?? active.onReveal)?.();
    },
    toggleFollow() {
      const active = source();
      const matches = (entry: { scopeKey: () => string; active: () => boolean }) => {
        if (!active) return false;
        const key = entry.scopeKey();
        return key === active.scopeKey || key === active.messageID;
      };
      const matched = active
        ? [...followHandlers].find(entry => matches(entry) && entry.active()) ?? [...followHandlers].find(matches)
        : undefined;
      if (matched && matched.active()) {
        if (following()) {
          following.set(false);
        } else {
          matched.resume();
        }
        return;
      }
      // When away from the playing surface, tapping follow reveals it and enables auto-follow.
      if (active) {
        following.set(true);
        (activeRevealHandler ?? active.onReveal)?.();
        matched?.resume();
      } else {
        following.set(!following());
      }
    },
    registerFollowResume(scopeKey: () => string, resume: () => void, active: () => boolean) {
      const entry = { scopeKey, resume, active };
      followHandlers.add(entry);
      return () => {
        followHandlers.delete(entry);
      };
    },
    refreshSurfaceBinding(scopeKey: string, onReveal?: (messageID: string) => void, onError?: (key: GlobalSpeechErrorKey) => void) {
      const cur = untracked(source);
      if (!cur || cur.scopeKey !== scopeKey) return;
      if (onError) activeErrorHandler = onError;
      if (onReveal) activeRevealHandler = () => onReveal(cur.messageID);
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
  remote?: RemoteRuntimeTarget;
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
  const observedVoice = input.settings ? undefined : observeNativeVoiceSettings(scope, () => input.remote);
  const publicSettings = input.settings ?? (() => observedVoice?.()?.playback);

  const ownsPlayback = computed(() => {
    const active = global.source();
    return !!active && active.scopeKey === input.scopeKey();
  });

  const state = computed((): SpeechState => {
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
      remote: input.remote,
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

  // Rebind reveal/error callbacks automatically when a page is closed and reopened while its track is in the player.
  effect(() => {
    if (!input.current()) return;
    const key = input.scopeKey();
    const active = global.source();
    if (active && active.scopeKey === key) {
      untracked(() => global.refreshSurfaceBinding(key, input.onReveal, input.onError));
    }
  });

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
      persistInPlayer: true,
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
