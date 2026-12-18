import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { shake } from 'radashi';
import {
  Animated,
  AnimatedValue,
  Canvas,
  cleanup,
  computed,
  createMotion,
  effect,
  host,
  keymap,
  lifecycle,
  Overlay,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type CaretEvent,
  type MotionFrame,
  type MouseEvent,
  type PressEvent,
  type ViewRef,
  type ViewStyle,
} from 'nsh';
import { Button } from 'nsh/base';
import {
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SEND_ACTIVE_STYLE,
  desktopIconSpringHoverStyle,
  desktopSendButtonHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  formatDesktopShortcutDisplay,
  getEffectiveDesktopShortcutCombos,
} from './desktop-shortcut-registry';
import {
  desktopColorWithAlpha,
  desktopGlassHoverFill,
  desktopPalette,
  ELECTRON_LIGHT_PALETTE,
} from './desktop-theme';
import { Icon } from './Icon';
import { hasDirectAsrRuntime, prewarmDirectAsr, startDirectAsrSession } from './asr-direct-runner';
import { effectiveLocale, t } from './i18n';
import { native } from './runtime';
import type { RuntimeScope } from './runtime-scope';
import type { VoiceTestAsrSession } from './settings-voice-test-core';
import { app } from './state';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import type { SttProvider } from '../ui/src/lib/voice/speechSettings';
import {
  isVoiceSettingsChangedError,
  observeNativeVoiceSettings,
  refreshNativeVoiceSettings,
} from './voice-settings';

export type DesktopDictationStatus = 'idle' | 'starting' | 'recording' | 'processing' | 'error';

export type DesktopDictationCaretRect = { x: number; y: number; height: number };

export type DesktopDictationErrorMeta = {
  needsConfig?: boolean;
};

export type DesktopDictationOptions = {
  getText: () => string;
  setText: (next: string) => void;
  scope?: () => RuntimeScope | null | undefined;
  disabled?: () => boolean;
  /** Returns true when the composer input currently has a non-collapsed text selection. */
  hasSelection?: () => boolean;
  /** Wrapper ViewRef around `<Input>` used to hit-test macOS window-level `desktop.pointer` presses. */
  getInputBoxRef?: () => Pick<ViewRef, 'measure'> | null | undefined;
  /** Optional active-surface gate so background tabs/views ignore global `desktop.pointer` events. */
  surfaceActive?: () => boolean;
  onBeforeStart?: () => void;
  /** Optional submit callback triggered automatically when a hold-to-talk dictation is released without holding right-click. */
  onSubmit?: () => void | Promise<void>;
  preferPrimaryAction?: () => boolean;
  onError?: (message: string, meta?: DesktopDictationErrorMeta) => void;
  onRecordingChange?: (recording: boolean) => void;
  blurInput?: () => void;
  focusInput?: () => void;
};

type CaptureRef = { owner: string; revision: number };
type AsrProvider = SttProvider;
type AsrCapabilityProvider = AsrProvider | 'plugin:*';
const PLUGIN_ASR_PROVIDER_RE = /^plugin:[a-z0-9][a-z0-9._:-]{0,120}$/;
const isPluginSttProvider = (value: unknown): value is `plugin:${string}` =>
  typeof value === 'string' && PLUGIN_ASR_PROVIDER_RE.test(value);
const isValidSttProvider = (value: unknown): value is SttProvider =>
  value === 'local' || value === 'volcengine' || value === 'openai-compatible' || isPluginSttProvider(value);

const HOLD_THRESHOLD_MS = 500;
const HOLD_MOVE_TOLERANCE_PX = 6;
/** Grace window keeping edit mode active briefly after right-click releases so near-simultaneous dual-button releases still edit instead of misfiring send. */
const SECONDARY_RELEASE_GRACE_MS = 350;
const CJK_CHAR_RE = /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const B2_ORBIT_RADIUS = 6.5;
const B2_DOT_PHASES_DEG = [0, 120, 240] as const;
const LISTENING_BAR_MAX_HEIGHTS = [10, 14.5, 14.5, 10] as const;
const LISTENING_BAR_MIN_HEIGHT = 2.5;
const LISTENING_LEVEL_FLOOR = 0.014;
const LISTENING_LEVEL_GAIN = 3.2;
const LISTENING_DECAY_STEP_MS = 72;

export function mapDesktopListeningLevel(rawLevel: number): number {
  if (!Number.isFinite(rawLevel) || rawLevel <= LISTENING_LEVEL_FLOOR) return 0;
  const boosted = Math.min(1, (rawLevel - LISTENING_LEVEL_FLOOR) * LISTENING_LEVEL_GAIN);
  return Math.pow(boosted, 0.42);
}

export function computeDesktopListeningBars(
  history: readonly [number, number, number],
): readonly [number, number, number, number] {
  const [e0, e1, e2] = history;
  return [
    Math.min(1, e1 * 0.9 + e0 * 0.2),
    e0,
    Math.min(1, e0 * 0.92 + e1 * 0.15),
    Math.min(1, e2 * 0.82 + e1 * 0.25),
  ];
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const RAW_ERROR_CODE_RE = /^[a-z][a-z0-9_.-]*(?::\s*[-a-z0-9_]+)?$/i;

const CONFIG_ERROR_CODES = new Set([
  'voice_recognition_unavailable',
  'voice_recognition_not_configured',
  'volcengine_ticket_unavailable',
  'invalid_voice_settings',
  'speech_not_configured',
]);

/**
 * Normalizes raw native/gateway dictation errors into user-facing localized copy
 * and flags errors caused by missing Voice configuration so callers can offer
 * a direct jump to Settings -> Voice.
 */
export function resolveDesktopDictationError(cause: unknown): {
  message: string;
  needsConfig: boolean;
} {
  const raw =
    cause instanceof Error
      ? cause.message
      : typeof cause === 'string'
        ? cause
        : '';
  const trimmed = raw.trim();
  if (!trimmed) return { message: t('chat.dictation.failed'), needsConfig: false };

  const lower = trimmed.toLowerCase();
  if (
    CONFIG_ERROR_CODES.has(lower) ||
    lower.includes('api key') ||
    lower.includes('not configured') ||
    lower.includes('sttserverurl') ||
    lower.includes('server url') ||
    lower.includes('speech_not_configured')
  ) {
    return { message: t('chat.dictation.error.notConfigured'), needsConfig: true };
  }

  if (
    lower.startsWith('audio_queue_new_input_failed') ||
    lower.startsWith('audio_queue_start_failed') ||
    lower.includes('microphone') ||
    lower.includes('no audio input') ||
    lower.includes('notfounderror')
  ) {
    return { message: t('chat.dictation.error.microphoneNotFound'), needsConfig: false };
  }

  if (
    RAW_ERROR_CODE_RE.test(trimmed) ||
    lower.startsWith('volcengine_asr_') ||
    lower.startsWith('dictation_') ||
    lower.startsWith('voice_recognition_') ||
    lower.startsWith('voice_settings_') ||
    lower.startsWith('speech_session_') ||
    lower.startsWith('asr_direct_') ||
    lower.startsWith('stt_')
  ) {
    return { message: t('chat.dictation.failed'), needsConfig: false };
  }

  return { message: trimmed, needsConfig: false };
}

const cancelNativeCapture = (cap: CaptureRef) => {
  void native('voiceRecognition.cancel', { owner: cap.owner, revision: cap.revision }).catch(() => {});
};

function interpolateOrbitMetric(deg: number, top: number, mid: number, bottom: number): number {
  const norm = ((deg % 360) + 360) % 360;
  if (norm <= 90) return top + ((mid - top) * norm) / 90;
  if (norm <= 180) return mid + ((bottom - mid) * (norm - 90)) / 90;
  if (norm <= 270) return bottom + ((mid - bottom) * (norm - 180)) / 90;
  return mid + ((top - mid) * (norm - 270)) / 90;
}

function buildB2DotFrames(phaseDeg: number): MotionFrame[] {
  const steps = 12;
  const frames: MotionFrame[] = [];
  for (let i = 0; i <= steps; i++) {
    const angleDeg = phaseDeg + (i * 360) / steps;
    const rad = (angleDeg * Math.PI) / 180;
    frames.push({
      offset: i / steps,
      translateX: Number((-B2_ORBIT_RADIUS * Math.sin(rad)).toFixed(2)),
      translateY: Number((B2_ORBIT_RADIUS * Math.cos(rad)).toFixed(2)),
      scale: Number(interpolateOrbitMetric(angleDeg, 1, 0.82, 0.66).toFixed(3)),
      opacity: Number(interpolateOrbitMetric(angleDeg, 1, 0.55, 0.28).toFixed(3)),
    });
  }
  return frames;
}

/**
 * Pure helper merging a voice dictation partial or final transcript onto the
 * snapshotted composer draft base text.
 */
export function mergeDictationTranscript(base: string, transcript: string): string {
  const trimmed = transcript.trim();
  if (!trimmed) return base;
  if (!base) return trimmed;
  if (/[\s\n]$/.test(base)) return `${base}${trimmed}`;
  if (CJK_CHAR_RE.test(base.charAt(base.length - 1)) && CJK_CHAR_RE.test(trimmed.charAt(0))) {
    return `${base}${trimmed}`;
  }
  return `${base} ${trimmed}`;
}

export type DesktopVoicePlaceholderOptions = {
  heldMode?: boolean;
  heldEditMode?: boolean;
  autoSend?: boolean;
};

/**
 * Active recording placeholder copy:
 * - Hold-to-talk with auto-send: switches live between release-to-send and release-to-edit (right-click held).
 * - Otherwise (click/shortcut toggle or composers without auto-send): generic release/finish prompt.
 */
export function desktopVoiceRecordingPlaceholder(options?: DesktopVoicePlaceholderOptions): string {
  if (options?.heldMode && options.autoSend !== false) {
    return t(
      options.heldEditMode
        ? 'chat.dictation.recordingPlaceholderEdit'
        : 'chat.dictation.recordingPlaceholderSend',
    );
  }
  return t('chat.dictation.recordingPlaceholder');
}

/**
 * Electron-aligned composer placeholder:
 * - While dictating: shows the active recording placeholder (responding to hold-to-send vs right-click-to-edit).
 * - While idle with ASR enabled: appends mouse hold-to-talk guidance inline.
 * - Otherwise: base placeholder.
 */
export function desktopVoiceInputPlaceholder(
  asrSupported: boolean,
  dictationActive = false,
  options?: DesktopVoicePlaceholderOptions,
): string {
  if (dictationActive) return desktopVoiceRecordingPlaceholder(options);
  const base = t('chat.chatInput.placeholder.chat');
  if (!asrSupported) return base;
  const active = effectiveLocale().toLowerCase();
  const separator = active.startsWith('zh') ? '，' : active.startsWith('ja') ? '、' : ', ';
  return `${base}${separator}${t('chat.dictation.holdHere')}`;
}

const asrAvailableSignal = signal(false);
const asrDirectAvailableSignal = signal(false);
const asrProvidersSignal = signal<readonly AsrCapabilityProvider[]>([]);
const asrPluginWildcardSignal = signal(false);
const asrStreamingSignal = signal(false);
let capabilitiesProbed = false;

function probeDesktopDictationCapabilities(): void {
  if (capabilitiesProbed) return;
  capabilitiesProbed = true;
  try {
    if (typeof host.available === 'function' && !host.available()) {
      asrAvailableSignal.set(false);
      asrDirectAvailableSignal.set(false);
      asrProvidersSignal.set([]);
      asrPluginWildcardSignal.set(false);
      asrStreamingSignal.set(false);
      return;
    }
  } catch {
    asrAvailableSignal.set(false);
    asrDirectAvailableSignal.set(false);
    asrProvidersSignal.set([]);
    asrPluginWildcardSignal.set(false);
    asrStreamingSignal.set(false);
    return;
  }
  void hasDirectAsrRuntime(native)
    .then(supported => {
      asrDirectAvailableSignal.set(supported);
    })
    .catch(() => {
      asrDirectAvailableSignal.set(false);
    });
  void native('voiceRecognition.capabilities', {})
    .then(raw => {
      const rec = asRecord(raw);
      if (!rec) {
        asrAvailableSignal.set(false);
        asrProvidersSignal.set([]);
        asrPluginWildcardSignal.set(false);
        asrStreamingSignal.set(false);
        return;
      }
      const providers = Array.isArray(rec.providers)
        ? rec.providers.filter(
            (item): item is AsrCapabilityProvider =>
              item === 'plugin:*' || isValidSttProvider(item),
          )
        : [];
      asrProvidersSignal.set(providers);
      asrPluginWildcardSignal.set(rec.pluginProviders === true || providers.includes('plugin:*'));
      asrStreamingSignal.set(rec.streaming === true);
      asrAvailableSignal.set(rec.supported === true || providers.length > 0);
    })
    .catch(() => {
      asrAvailableSignal.set(false);
      asrProvidersSignal.set([]);
      asrPluginWildcardSignal.set(false);
      asrStreamingSignal.set(false);
    });
}

/**
 * Cached reactive signal querying `voiceRecognition.capabilities` once per app
 * session. Gracefully returns `false` on headless/unsupported hosts.
 */
export function desktopDictationAvailable(): boolean {
  probeDesktopDictationCapabilities();
  return asrAvailableSignal();
}

let dictationOwnerSeq = 0;

export function createDesktopDictation(options: DesktopDictationOptions) {
  probeDesktopDictationCapabilities();

  const status = signal<DesktopDictationStatus>('idle');
  const level = signal(0);
  const errorMessage = signal<string | null>(null);
  const heldMode = signal(false);
  const heldEditMode = signal(false);
  const captureReady = signal(false);
  const cursorPos = signal<{ x: number; y: number } | null>(null);
  const caretBounds = signal<DesktopDictationCaretRect | null>(null);
  const supportsAutoSend = typeof options.onSubmit === 'function';

  const scopeAccessor = options.scope ?? (() => app.runtimeScope());
  const voiceSettings = observeNativeVoiceSettings(scopeAccessor);

  /**
   * Configured ASR provider from authoritative `/api/voice/settings` (`dictationEnabled`).
   * - `undefined`: voice settings not loaded yet
   * - `null`: dictation explicitly disabled in settings
   * - `'local' | 'volcengine' | 'openai-compatible'`: enabled provider
   */
  const configuredProvider = computed<AsrProvider | null | undefined>(() => voiceSettings()?.dictation);

  /**
   * True when native audio capture is available AND dictation is enabled in Voice settings
   * with a provider supported by the desktop host.
   */
  const enabled = computed(() => {
    const provider = configuredProvider();
    if (!provider) return false;
    if (isPluginSttProvider(provider)) {
      return asrDirectAvailableSignal() || (asrAvailableSignal() && asrPluginWildcardSignal());
    }
    if (!asrAvailableSignal()) return false;
    const supported = asrProvidersSignal();
    return supported.length === 0 || supported.includes(provider);
  });

  // Isomorphic background prewarm with mobile: fetches ticket and compiles the
  // client driver ONCE per hash while idle so pressing the mic has 0ms Host RTT.
  effect(() => {
    const settings = voiceSettings();
    const provider = settings?.dictation ?? null;
    const scope = settings?.scope ?? untracked(scopeAccessor);
    if (provider && isPluginSttProvider(provider) && scope) {
      void prewarmDirectAsr({ expectedHost: scope, provider, call: native });
    }
  });

  const recording = computed(() => status() === 'recording');
  const starting = computed(() => status() === 'starting');
  const listening = computed(() => status() === 'recording' || (status() === 'starting' && captureReady()));
  const processing = computed(() => status() === 'processing');
  const loading = computed(() => status() === 'starting' || status() === 'processing');
  const active = computed(
    () => status() === 'starting' || status() === 'recording' || status() === 'processing',
  );
  const selectedRange = computed(() => {
    if (!active()) return undefined;
    const end = options.getText().length;
    return { start: end, end };
  });
  let startedInPrimaryAction = false;
  const primaryAction = () => active() ? startedInPrimaryAction : (options.preferPrimaryAction?.() ?? false);
  const heldCursorVisible = computed(
    () => heldMode() && (starting() || recording()) && cursorPos() !== null,
  );

  const owner = `desktop-dictation-${Date.now()}-${++dictationOwnerSeq}`;
  const isAlive = signal(true);
  let revision = 0;
  let activeCapture: CaptureRef | null = null;
  let activeDirectSession: VoiceTestAsrSession | null = null;
  let recoveringProvider = false;
  let pendingFinish = false;
  let restoreFocusOnFinish = false;
  let autoSendOnFinish = false;
  let baseText = '';
  let expectedText = '';
  let lastPartial = '';
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdTriggered = false;
  let holdOrigin: { x: number; y: number } | null = null;
  let pendingHoldPosition: { x: number; y: number } | null = null;
  let lastPointerPosition: { x: number; y: number } | null = null;
  let pendingHoldTicket = 0;
  let inputHoldActive = false;
  let startedOnPressDown = false;
  let secondaryButtonDown = false;
  let secondaryReleaseGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let suppressNextPress = false;

  const clearSecondaryReleaseGraceTimer = () => {
    if (secondaryReleaseGraceTimer !== undefined) {
      clearTimeout(secondaryReleaseGraceTimer);
      secondaryReleaseGraceTimer = undefined;
    }
  };

  const clearHoldTimer = () => {
    pendingHoldTicket += 1;
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
    holdOrigin = null;
    pendingHoldPosition = null;
  };
  const alive = () => untracked(isAlive);
  const surfaceReady = () => options.surfaceActive?.() !== false;

  function matchesCapture(payload: Record<string, unknown> | null): boolean {
    if (!activeCapture) return false;
    if (!payload) return true;
    if (typeof payload.owner === 'string' && payload.owner !== activeCapture.owner) return false;
    if (typeof payload.revision === 'number' && payload.revision !== activeCapture.revision) return false;
    return true;
  }

  function restoreBaseIfUnmodified() {
    if (options.getText() === expectedText && expectedText !== baseText) {
      options.setText(baseText);
      expectedText = baseText;
    }
  }

  function resetTo(next: DesktopDictationStatus, err: string | null = null) {
    clearSecondaryReleaseGraceTimer();
    activeCapture = null;
    activeDirectSession = null;
    pendingFinish = false;
    restoreFocusOnFinish = false;
    autoSendOnFinish = false;
    inputHoldActive = false;
    startedOnPressDown = false;
    level.set(0);
    captureReady.set(false);
    heldMode.set(false);
    heldEditMode.set(false);
    cursorPos.set(null);
    errorMessage.set(err);
    status.set(next);
  }

  function handleSecondaryDown() {
    clearSecondaryReleaseGraceTimer();
    secondaryButtonDown = true;
    if (supportsAutoSend && untracked(heldMode) && (untracked(starting) || untracked(recording))) {
      heldEditMode.set(true);
    }
  }

  function handleSecondaryUp(immediate = false) {
    secondaryButtonDown = false;
    clearSecondaryReleaseGraceTimer();
    if (
      !immediate &&
      alive() &&
      untracked(heldMode) &&
      untracked(heldEditMode) &&
      (untracked(starting) || untracked(recording))
    ) {
      secondaryReleaseGraceTimer = setTimeout(() => {
        secondaryReleaseGraceTimer = undefined;
        if (!alive() || secondaryButtonDown) return;
        heldEditMode.set(false);
      }, SECONDARY_RELEASE_GRACE_MS);
      return;
    }
    heldEditMode.set(false);
  }

  function failWith(cause: unknown, forceNeedsConfig = false) {
    const resolved =
      typeof cause === 'string' && forceNeedsConfig
        ? { message: cause, needsConfig: true }
        : resolveDesktopDictationError(cause);
    resetTo('error', resolved.message);
    options.onError?.(resolved.message, resolved.needsConfig ? { needsConfig: true } : undefined);
  }

  function armInputHold(x: number, y: number, delayMs: number) {
    if (holdOrigin || holdTimer !== undefined) return;
    holdOrigin = { x, y };
    pendingHoldPosition ??= holdOrigin;
    inputHoldActive = false;
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      holdOrigin = null;
      const position = pendingHoldPosition;
      pendingHoldPosition = null;
      if (
        !alive() ||
        !surfaceReady() ||
        options.disabled?.() ||
        options.hasSelection?.() ||
        untracked(active) ||
        !untracked(enabled)
      ) {
        cursorPos.set(null);
        return;
      }
      inputHoldActive = true;
      cursorPos.set(position);
      options.blurInput?.();
      void start({ held: true });
    }, Math.max(0, delayMs));
  }

  function handlePointerMoveCoords(x: number, y: number) {
    if (holdOrigin) {
      const dx = x - holdOrigin.x;
      const dy = y - holdOrigin.y;
      if (Math.hypot(dx, dy) > HOLD_MOVE_TOLERANCE_PX) {
        clearHoldTimer();
        if (!inputHoldActive) cursorPos.set(null);
        return;
      }
      pendingHoldPosition = { x, y };
    }
    if (inputHoldActive || untracked(heldCursorVisible)) {
      const current = untracked(cursorPos);
      if (current?.x !== x || current.y !== y) cursorPos.set({ x, y });
    }
  }

  function handlePointerUpRelease() {
    clearHoldTimer();
    if (!inputHoldActive) {
      if (!untracked(heldMode)) cursorPos.set(null);
      return;
    }
    inputHoldActive = false;
    const shouldAutoSend = supportsAutoSend && !untracked(heldEditMode);
    void finish({ restoreFocus: true, autoSend: shouldAutoSend });
  }

  const unsubscribers: Array<() => void> = [];
  const bindHostEvent = (event: string, handler: (raw: unknown, payload: Record<string, unknown> | null) => void) => {
    unsubscribers.push(
      host.on(event, raw => {
        if (!alive() || !activeCapture) return;
        const payload = asRecord(raw);
        if (matchesCapture(payload)) handler(raw, payload);
      }),
    );
  };

  try {
    if (typeof host.available !== 'function' || host.available()) {
      bindHostEvent('voiceRecognition.captureReady', () => {
        if (pendingFinish && activeCapture) {
          void native('voiceRecognition.stopCapture', activeCapture).catch(() => {});
        } else {
          captureReady.set(true);
        }
      });
      bindHostEvent('voiceRecognition.partial', (raw, payload) => {
        const partialText =
          typeof raw === 'string' ? raw : typeof payload?.text === 'string' ? payload.text : null;
        if (partialText === null) return;
        lastPartial = partialText;
        if (options.getText() === expectedText) {
          const next = mergeDictationTranscript(baseText, partialText);
          if (next !== expectedText) {
            expectedText = next;
            options.setText(next);
          }
        }
      });
      bindHostEvent('voiceRecognition.level', (raw, payload) => {
        const value =
          typeof raw === 'number' ? raw : typeof payload?.level === 'number' ? payload.level : null;
        if (value !== null && Number.isFinite(value)) level.set(Math.max(0, Math.min(1, value)));
      });
      bindHostEvent('voiceRecognition.invalidated', (_raw, payload) => {
        restoreBaseIfUnmodified();
        const reason = typeof payload?.reason === 'string' ? payload.reason.trim() : '';
        if (reason) failWith(reason);
        else resetTo('idle', untracked(errorMessage));
      });

      // Window-level AppKit pointer monitor (handles macOS NSTextView press interception
      // and dragging outside the input / window while holding).
      unsubscribers.push(
        host.on('desktop.pointer', raw => {
          if (!alive()) return;
          const payload = asRecord(raw);
          const phase = typeof payload?.phase === 'string' ? payload.phase : '';
          if (phase === 'down') {
            const x = typeof payload?.x === 'number' ? payload.x : NaN;
            const y = typeof payload?.y === 'number' ? payload.y : NaN;
            if (Number.isFinite(x) && Number.isFinite(y)) {
              lastPointerPosition = { x, y };
            }
            if (
              holdTimer !== undefined ||
              !surfaceReady() ||
              options.disabled?.() ||
              options.hasSelection?.() ||
              untracked(active) ||
              !untracked(enabled)
            ) {
              return;
            }
            const clickCount = typeof payload?.clickCount === 'number' ? payload.clickCount : 1;
            const mods = asRecord(payload?.modifiers);
            if (!Number.isFinite(x) || !Number.isFinite(y) || clickCount > 1) return;
            if (mods?.platform || mods?.control || mods?.alt || mods?.shift) return;
            const box = options.getInputBoxRef?.();
            if (!box || typeof box.measure !== 'function') return;
            const startedAt = Date.now();
            const ticket = ++pendingHoldTicket;
            holdOrigin = { x, y };
            pendingHoldPosition = holdOrigin;
            void box
              .measure()
              .then(layout => {
                if (ticket !== pendingHoldTicket) return;
                if (!alive() || !surfaceReady() || !layout) {
                  clearHoldTimer();
                  return;
                }
                const left = layout.pagePosition.x;
                const top = layout.pagePosition.y;
                const right = left + layout.bounds.size.width;
                const bottom = top + layout.bounds.size.height;
                if (x < left || x > right || y < top || y > bottom) {
                  clearHoldTimer();
                  return;
                }
                const elapsed = Date.now() - startedAt;
                // Re-arm with remaining threshold so the hold triggers at exact 500ms.
                holdOrigin = null;
                armInputHold(x, y, Math.max(0, HOLD_THRESHOLD_MS - elapsed));
              })
              .catch(() => {
                if (ticket === pendingHoldTicket) clearHoldTimer();
              });
          } else if (phase === 'move') {
            const x = typeof payload?.x === 'number' ? payload.x : NaN;
            const y = typeof payload?.y === 'number' ? payload.y : NaN;
            if (Number.isFinite(x) && Number.isFinite(y)) {
              lastPointerPosition = { x, y };
              handlePointerMoveCoords(x, y);
            }
          } else if (phase === 'up') {
            if (holdTriggered || startedOnPressDown) {
              onPressUp();
            } else {
              handlePointerUpRelease();
            }
          } else if (phase === 'secondaryDown') {
            handleSecondaryDown();
          } else if (phase === 'secondaryUp') {
            handleSecondaryUp();
          } else if (phase === 'key') {
            clearHoldTimer();
          } else if (phase === 'cancel') {
            clearHoldTimer();
            handleSecondaryUp(true);
            if (inputHoldActive) {
              inputHoldActive = false;
              cancel();
            }
          }
        }),
      );
    }
  } catch {
    // Graceful no-op when native event bridge is unavailable (e.g. headless tests).
  }

  async function start(opts?: { held?: boolean }) {
    if (!alive() || options.disabled?.()) return;
    if (untracked(active)) return;

    const configured = untracked(configuredProvider);
    if (configured === null) return;
    if (untracked(voiceSettings)?.dictationConfigured === false) {
      failWith(t('chat.dictation.error.notConfigured'), true);
      return;
    }

    options.onBeforeStart?.();

    startedInPrimaryAction = options.preferPrimaryAction?.() ?? false;
    baseText = options.getText();
    expectedText = baseText;
    lastPartial = '';
    pendingFinish = false;
    restoreFocusOnFinish = false;
    autoSendOnFinish = false;
    errorMessage.set(null);
    level.set(0);
    heldMode.set(Boolean(opts?.held));
    heldEditMode.set(Boolean(opts?.held) && supportsAutoSend && secondaryButtonDown);
    status.set('starting');
    if (!opts?.held) options.focusInput?.();

    const cap = { owner, revision: ++revision };
    activeCapture = cap;

    const scope = untracked(scopeAccessor) ?? untracked(voiceSettings)?.scope ?? null;
    const supported = untracked(asrProvidersSignal);
    const provider: AsrProvider | undefined =
      configured ?? (supported.length > 0 ? supported[0] : undefined);

    const isProviderSupported = (candidate: AsrProvider): boolean => {
      if (isPluginSttProvider(candidate)) {
        return (
          untracked(asrDirectAvailableSignal) ||
          (untracked(asrAvailableSignal) && untracked(asrPluginWildcardSignal))
        );
      }
      if (!untracked(asrAvailableSignal)) return false;
      const providers = untracked(asrProvidersSignal);
      return providers.length === 0 || providers.includes(candidate);
    };

    const startCaptureWithProvider = async (
      targetProvider: AsrProvider | undefined,
    ): Promise<void> => {
      if (targetProvider && isPluginSttProvider(targetProvider)) {
        if (!scope) {
          failWith('scope_required');
          return;
        }
        const direct = await startDirectAsrSession({
          owner: cap.owner,
          revision: cap.revision,
          provider: targetProvider,
          expectedHost: scope,
          call: native,
          on: (event, cb) => host.on(event, cb),
          current: () => alive() && activeCapture === cap,
          partial: (partialText) => {
            if (!alive() || activeCapture !== cap) return;
            lastPartial = partialText;
            if (options.getText() === expectedText) {
              const next = mergeDictationTranscript(baseText, partialText);
              if (next !== expectedText) {
                expectedText = next;
                options.setText(next);
              }
            }
          },
          level: (value) => {
            if (!alive() || activeCapture !== cap) return;
            if (Number.isFinite(value)) level.set(Math.max(0, Math.min(1, value)));
          },
          captureReady: () => {
            if (!alive() || activeCapture !== cap) return;
            if (!pendingFinish) captureReady.set(true);
          },
          invalidated: () => {
            if (!alive() || activeCapture !== cap) return;
            restoreBaseIfUnmodified();
            resetTo('idle', untracked(errorMessage));
          },
        });
        if (!alive() || activeCapture !== cap) {
          void direct.cancel().catch(() => {});
          return;
        }
        activeDirectSession = direct;
        captureReady.set(true);
        status.set('recording');
        if (pendingFinish) {
          pendingFinish = false;
          const shouldFocus = restoreFocusOnFinish;
          const shouldAutoSend = autoSendOnFinish;
          void finish({ restoreFocus: shouldFocus, autoSend: shouldAutoSend });
        }
        return;
      }

      const res = await native('voiceRecognition.start', shake({
        owner: cap.owner,
        revision: cap.revision,
        provider: targetProvider || undefined,
        ...(untracked(asrStreamingSignal) ? { streaming: true } : {}),
        ...(scope ? { expectedHost: scope } : {}),
      }));
      if (!alive() || activeCapture !== cap) {
        cancelNativeCapture(cap);
        return;
      }
      const rec = asRecord(res);
      if (res === null || res === false || rec?.ok === false) {
        const msg =
          typeof rec?.error === 'string' && rec.error.trim()
            ? rec.error.trim()
            : t('chat.dictation.failed');
        if (isVoiceSettingsChangedError(msg)) throw new Error(msg);
        failWith(msg);
        return;
      }
      captureReady.set(true);
      status.set('recording');
      if (pendingFinish) {
        pendingFinish = false;
        const shouldFocus = restoreFocusOnFinish;
        const shouldAutoSend = autoSendOnFinish;
        void finish({ restoreFocus: shouldFocus, autoSend: shouldAutoSend });
      }
    };

    try {
      await startCaptureWithProvider(provider);
    } catch (cause) {
      if (!alive() || activeCapture !== cap) return;
      if (isVoiceSettingsChangedError(cause) && scope) {
        try {
          let refreshed: Awaited<ReturnType<typeof refreshNativeVoiceSettings>>;
          recoveringProvider = true;
          try {
            refreshed = await refreshNativeVoiceSettings({
              scope,
              current: () => alive() && activeCapture === cap,
              request: async (path) => {
                const raw = asRecord(
                  await native('runtime.request', { path, method: 'GET', expectedHost: scope }),
                );
                const statusCode = typeof raw?.status === 'number' ? raw.status : 0;
                if (statusCode < 200 || statusCode >= 300) {
                  throw new Error(`voice_settings_http_${statusCode}`);
                }
                return typeof raw?.body === 'string' ? JSON.parse(raw.body) : raw?.body;
              },
            });
          } finally {
            recoveringProvider = false;
          }
          if (!alive() || activeCapture !== cap) return;
          if (refreshed?.dictation === null) {
            restoreBaseIfUnmodified();
            resetTo('idle');
            return;
          }
          if (refreshed?.dictationConfigured === false) {
            restoreBaseIfUnmodified();
            failWith(t('chat.dictation.error.notConfigured'), true);
            return;
          }
          if (
            refreshed?.dictation &&
            refreshed.dictation !== provider &&
            isProviderSupported(refreshed.dictation)
          ) {
            await startCaptureWithProvider(refreshed.dictation);
            return;
          }
        } catch (retryCause) {
          if (!alive() || activeCapture !== cap) return;
          restoreBaseIfUnmodified();
          failWith(retryCause);
          return;
        }
      }
      restoreBaseIfUnmodified();
      failWith(cause);
    }
  }

  async function finish(opts?: { restoreFocus?: boolean; autoSend?: boolean }) {
    if (!alive() || !activeCapture) return;
    const currentStatus = untracked(status);
    if (currentStatus === 'starting') {
      clearSecondaryReleaseGraceTimer();
      if (!pendingFinish && !isPluginSttProvider(untracked(configuredProvider))) {
        void native('voiceRecognition.stopCapture', activeCapture).catch(() => {});
      }
      pendingFinish = true;
      captureReady.set(false);
      restoreFocusOnFinish = restoreFocusOnFinish || Boolean(opts?.restoreFocus);
      autoSendOnFinish = autoSendOnFinish || Boolean(opts?.autoSend);
      heldMode.set(false);
      heldEditMode.set(false);
      cursorPos.set(null);
      return;
    }
    if (currentStatus !== 'recording') return;

    clearSecondaryReleaseGraceTimer();
    const shouldFocus = Boolean(opts?.restoreFocus) || restoreFocusOnFinish;
    const shouldAutoSend = Boolean(opts?.autoSend) || autoSendOnFinish;
    const cap = activeCapture;
    const direct = activeDirectSession;
    status.set('processing');
    level.set(0);
    heldMode.set(false);
    heldEditMode.set(false);
    cursorPos.set(null);

    try {
      const res = direct
        ? await direct.finish()
        : await native('voiceRecognition.finish', {
            owner: cap.owner,
            revision: cap.revision,
          });
      if (!alive() || activeCapture !== cap) return;
      const rec = asRecord(res);
      const finalText =
        typeof res === 'string' ? res : typeof rec?.text === 'string' ? rec.text : lastPartial;
      if (options.getText() === expectedText) {
        const next = mergeDictationTranscript(baseText, finalText);
        if (next !== expectedText) {
          expectedText = next;
          options.setText(next);
        }
      }
      const canSubmitNow =
        shouldAutoSend &&
        typeof options.onSubmit === 'function' &&
        finalText.trim().length > 0 &&
        options.getText().trim().length > 0 &&
        alive() &&
        !options.disabled?.();
      // Cleanly close native capture lease after successful finalization.
      if (!direct) cancelNativeCapture(cap);
      resetTo('idle', untracked(errorMessage));
      if (canSubmitNow) {
        void options.onSubmit?.();
      } else if (shouldFocus && alive() && !options.disabled?.()) {
        options.focusInput?.();
      }
    } catch (cause) {
      if (!alive() || activeCapture !== cap) return;
      if (direct) void direct.cancel().catch(() => {});
      else {
        cancelNativeCapture(cap);
        restoreBaseIfUnmodified();
      }
      failWith(cause);
    }
  }

  function cancel() {
    clearHoldTimer();
    holdTriggered = false;
    inputHoldActive = false;
    startedOnPressDown = false;
    secondaryButtonDown = false;
    const cap = activeCapture;
    const direct = activeDirectSession;
    if (cap) {
      restoreBaseIfUnmodified();
      if (direct) void direct.cancel().catch(() => {});
      else cancelNativeCapture(cap);
    }
    resetTo('idle', null);
  }

  function toggle() {
    const currentStatus = untracked(status);
    if (currentStatus === 'recording' || (currentStatus === 'starting' && untracked(captureReady))) {
      void finish({ restoreFocus: true });
    } else if (currentStatus === 'idle' || currentStatus === 'error') {
      void start({ held: false });
    }
  }

  function onPressDown(e?: PressEvent) {
    if (!alive() || options.disabled?.()) return;
    const currentStatus = untracked(status);
    if (currentStatus !== 'idle' && currentStatus !== 'error') {
      // Clear any leftover press suppression if a previous press-down released off-button.
      suppressNextPress = false;
      return;
    }
    clearHoldTimer();
    holdTriggered = false;
    startedOnPressDown = true;
    suppressNextPress = true;
    if (e?.pagePosition) {
      cursorPos.set({ x: e.pagePosition.x, y: e.pagePosition.y });
    } else if (lastPointerPosition) {
      cursorPos.set(lastPointerPosition);
    }
    void start({ held: false });
    const startedCap = activeCapture;
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      if (!alive() || options.disabled?.() || !startedOnPressDown) return;
      if (!startedCap || activeCapture !== startedCap || !untracked(active)) return;
      holdTriggered = true;
      heldMode.set(true);
      if (supportsAutoSend && secondaryButtonDown) {
        heldEditMode.set(true);
      }
    }, HOLD_THRESHOLD_MS);
  }

  function onPressUp() {
    clearHoldTimer();
    if (holdTriggered) {
      holdTriggered = false;
      startedOnPressDown = false;
      suppressNextPress = true;
      const shouldAutoSend = supportsAutoSend && !untracked(heldEditMode);
      void finish({ restoreFocus: true, autoSend: shouldAutoSend });
      return;
    }
    if (startedOnPressDown) {
      startedOnPressDown = false;
    }
  }

  function onPress() {
    if (suppressNextPress) {
      suppressNextPress = false;
      return;
    }
    toggle();
  }

  /**
   * JS fallback for non-macOS / headless environments: 500ms press-and-hold on the
   * editable composer input field. Deduplicated with macOS `desktop.pointer`.
   */
  function onInputPressDown(e: PressEvent) {
    if (
      !alive() ||
      !surfaceReady() ||
      options.disabled?.() ||
      options.hasSelection?.() ||
      untracked(active) ||
      !untracked(enabled)
    ) {
      return;
    }
    if (e.clickCount > 1) return;
    if (e.modifiers.platform || e.modifiers.control || e.modifiers.alt || e.modifiers.shift) return;
    if (holdOrigin || holdTimer !== undefined) return;
    armInputHold(e.pagePosition.x, e.pagePosition.y, HOLD_THRESHOLD_MS);
  }

  function onInputMouseMove(e: MouseEvent) {
    handlePointerMoveCoords(e.pagePosition.x, e.pagePosition.y);
  }

  function onInputPressUp(e?: PressEvent | MouseEvent) {
    if (e && 'button' in e) {
      if (e.button === 'right') {
        handleSecondaryUp();
        return;
      }
      if (e.button && e.button !== 'left') return;
    }
    handlePointerUpRelease();
  }

  function onInputContextMenu() {
    if (untracked(heldMode)) {
      handleSecondaryDown();
    }
  }

  function onOverlayMouseMove(e: MouseEvent) {
    handlePointerMoveCoords(e.pagePosition.x, e.pagePosition.y);
  }

  function onOverlayMouseUp(e?: MouseEvent) {
    if (e?.button === 'right') {
      handleSecondaryUp();
      return;
    }
    if (e?.button && e.button !== 'left') return;
    if (holdTriggered) {
      onPressUp();
      return;
    }
    handlePointerUpRelease();
  }

  function onOverlayContextMenu() {
    handleSecondaryDown();
  }

  function cancelPendingInputHold() {
    clearHoldTimer();
  }

  function onCaretMove(e: CaretEvent) {
    if (!e?.bounds) return;
    const { x, y } = e.bounds.origin;
    const height = e.bounds.size.height;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(height) && height > 0) {
      caretBounds.set({ x, y, height });
    }
  }

  // Cancel active capture if Voice settings disable dictation or switch provider mid-session.
  let previousProvider: AsrProvider | null | undefined;
  effect(() => {
    const next = configuredProvider();
    if (previousProvider !== undefined && next !== previousProvider) {
      untracked(() => {
        if (untracked(active) && !(recoveringProvider && next !== null)) cancel();
      });
    }
    previousProvider = next;
  });

  // Finalize dictation if the desktop window loses focus / moves to background (matches Electron blur/visibilitychange).
  effect(() => {
    if (typeof lifecycle !== 'function') return;
    const state = lifecycle();
    if (state !== 'active') {
      untracked(() => {
        clearHoldTimer();
        handleSecondaryUp(true);
        if (untracked(recording) || untracked(starting)) {
          inputHoldActive = false;
          holdTriggered = false;
          void finish();
        } else if (!untracked(active)) {
          cursorPos.set(null);
        }
      });
    }
  });

  // Bind Escape to cancel and unmodified Enter to confirm while recording.
  effect(() => {
    if (!recording() && !starting()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const unbindEscape = keymap.bind('escape', () => cancel(), { when: 'always', overFocused: true });
    const unbindEnter = keymap.bind('enter', () => { void finish({ restoreFocus: true }); }, { when: 'always', overFocused: true });
    cleanup(() => {
      unbindEscape();
      unbindEnter();
    });
  });

  // Notify caller when recording state transitions.
  let lastNotifiedRecording = false;
  effect(() => {
    const rec = recording();
    if (rec !== lastNotifiedRecording) {
      lastNotifiedRecording = rec;
      untracked(() => options.onRecordingChange?.(rec));
    }
  });

  cleanup(() => {
    isAlive.set(false);
    clearHoldTimer();
    clearSecondaryReleaseGraceTimer();
    for (const off of unsubscribers.splice(0)) off();
    const cap = activeCapture;
    activeCapture = null;
    if (cap) cancelNativeCapture(cap);
    if (lastNotifiedRecording) {
      lastNotifiedRecording = false;
      options.onRecordingChange?.(false);
    }
  });

  return {
    status,
    level,
    errorMessage,
    heldMode,
    heldEditMode,
    supportsAutoSend,
    cursorPos,
    caretBounds,
    heldCursorVisible,
    captureReady,
    selectedRange,
    enabled,
    configuredProvider,
    recording,
    starting,
    listening,
    processing,
    loading,
    active,
    primaryAction,
    start,
    finish,
    cancel,
    toggle,
    onPressDown,
    onPressUp,
    onPress,
    onInputPressDown,
    onInputMouseMove,
    onInputPressUp,
    onInputContextMenu,
    onOverlayMouseMove,
    onOverlayMouseUp,
    onOverlayContextMenu,
    cancelPendingInputHold,
    onCaretMove,
  };
}

export type DesktopDictation = ReturnType<typeof createDesktopDictation>;

/**
 * Native counterpart of WebView's B2 lens loading animation (`DictationLoading.tsx`):
 * three orbiting theme-green dots with depth scale/opacity attenuation (3.3s linear loop),
 * static triangle under reduced motion, no visible loading text.
 */
export function DesktopDictationLoading(props: { size?: number; testID?: string; color?: string }) {
  const p = () => desktopPalette();
  const size = () => props.size ?? 20;
  const scaleFactor = () => size() / 28;
  const dots = B2_DOT_PHASES_DEG.map(phaseDeg => {
    const rad = (phaseDeg * Math.PI) / 180;
    const restX = Number((-B2_ORBIT_RADIUS * Math.sin(rad)).toFixed(2));
    const restY = Number((B2_ORBIT_RADIUS * Math.cos(rad)).toFixed(2));
    const motion = createMotion({
      initial: { translateX: restX, translateY: restY, scale: 1, opacity: 1 },
    });
    const frames = buildB2DotFrames(phaseDeg);
    effect(() => {
      if (reduceMotion()) {
        motion.stop();
        motion.reset();
        return;
      }
      void motion.play(
        { keyframes: frames },
        { duration: 3300, easing: 'linear', iterations: 'infinite' },
      );
    });
    cleanup(() => motion.stop());
    return motion;
  });

  return (
    <View
      testID={props.testID ?? 'desktop-dictation-loading'}
      accessible={false}
      style={{
        width: size(),
        height: size(),
        position: 'relative',
        overflow: 'hidden',
        pointerEvents: 'none',
      }}
    >
      <View
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: 28,
          height: 28,
          transformOrigin: 'top left',
          transform: [{ scale: scaleFactor() }],
        }}
      >
        {dots.map(dot => (
          <View
            style={{
              ...dot.style,
              position: 'absolute',
              left: 10.5,
              top: 10.5,
              width: 7,
              height: 7,
              borderRadius: 3.5,
              backgroundColor: props.color ?? p().voiceActive,
            }}
          />
        ))}
      </View>
    </View>
  );
}

/**
 * Full-window listening cursor overlay shown during held dictation:
 * - Hides the system pointer and blocks drag selection across the window.
 * - Offsets the compact listening indicator from the pointer so typed text stays visible.
 */
function DesktopListeningCursorOverlay(props: { dictation: DesktopDictation }) {
  const p = () => desktopPalette();
  const visible = () => props.dictation.heldCursorVisible();
  const isStarting = () => !props.dictation.captureReady();
  const isEditMode = () => props.dictation.heldEditMode();
  effect(() => {
    if (platform.os !== 'macos' || !visible()) return;
    void native('desktop.dictationCursor', { hidden: true }).catch(() => {});
    cleanup(() => {
      void native('desktop.dictationCursor', { hidden: false }).catch(() => {});
    });
  });
  return (
    <If when={visible()}>
      <Overlay
        testID="desktop-listening-cursor-backdrop"
        style={{ top: 0, left: 0, right: 0, bottom: 0, cursor: 'none', pointerEvents: 'auto' }}
        onMouseMove={props.dictation.onOverlayMouseMove}
        onMouseUp={props.dictation.onOverlayMouseUp}
        onContextMenu={props.dictation.onOverlayContextMenu}
      >
        <View
          testID="desktop-listening-cursor"
          accessible={false}
          style={{
            position: 'absolute',
            left: 10,
            top: 10,
            transform: [
              { translateX: props.dictation.cursorPos()?.x ?? 0 },
              { translateY: props.dictation.cursorPos()?.y ?? 0 },
            ],
            width: 27,
            height: 21,
            borderRadius: 10.5,
            backgroundColor: p().elevated,
            borderWidth: 1,
            borderColor: isEditMode()
              ? desktopColorWithAlpha(p().voiceActive, 0.56)
              : desktopColorWithAlpha(p().foreground, p().dark ? 0.14 : 0.12),
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <If
            when={isStarting()}
            else={
              <If when={isEditMode()} else={<DesktopListeningBars level={props.dictation.level} />}>
                <Icon name="edit" size={12} strokeWidth={1.75} color={p().voiceActive} />
              </If>
            }
          >
            <DesktopDictationLoading size={14} />
          </If>
        </View>
      </Overlay>
    </If>
  );
}

function DesktopListeningBars(props: { level: () => number }) {
  const bars = LISTENING_BAR_MAX_HEIGHTS.map(() => new AnimatedValue(0));
  let history: [number, number, number] = [0, 0, 0];
  let wave: ReturnType<typeof Animated.parallel> | undefined;
  let decayTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDecay = () => {
    if (decayTimer !== undefined) {
      clearTimeout(decayTimer);
      decayTimer = undefined;
    }
  };

  const applyTargets = (targets: readonly [number, number, number, number], rising: boolean) => {
    wave?.stop();
    if (reduceMotion()) {
      for (let i = 0; i < bars.length; i++) bars[i].set(targets[i]);
      return;
    }
    wave = Animated.parallel(
      bars.map((bar, i) =>
        Animated.timing(bar, {
          toValue: targets[i],
          duration: rising ? 60 : 125,
          easing: 'easeOut',
        }),
      ),
    );
    void wave.start();
  };

  const pushEnergy = (energy: number) => {
    clearDecay();
    const rising = energy > history[0];
    history = [energy, history[0], history[1]];
    applyTargets(computeDesktopListeningBars(history), rising);
    if (energy === 0 && (history[1] > 0 || history[2] > 0)) {
      decayTimer = setTimeout(() => {
        decayTimer = undefined;
        pushEnergy(0);
      }, LISTENING_DECAY_STEP_MS);
    }
  };

  effect(() => {
    const energy = mapDesktopListeningLevel(props.level());
    untracked(() => pushEnergy(energy));
  });

  cleanup(() => {
    clearDecay();
    wave?.stop();
  });

  return (
    <Canvas
      testID="desktop-listening-bars"
      accessible={false}
      style={{ width: 16, height: 15 }}
      draw={(cx, { width, height }) => {
        if (width <= 0 || height <= 0) return;
        const barWidth = 2;
        const gap = 2.5;
        const totalWidth = bars.length * barWidth + (bars.length - 1) * gap;
        const startX = (width - totalWidth) / 2;
        cx.fillStyle = desktopPalette().voiceActive;
        for (let i = 0; i < bars.length; i++) {
          const maxH = LISTENING_BAR_MAX_HEIGHTS[i];
          const barH = bars[i].interpolate({
            inputRange: [0, 1],
            outputRange: [LISTENING_BAR_MIN_HEIGHT, maxH],
          });
          const top = bars[i].interpolate({
            inputRange: [0, 1],
            outputRange: [(height - LISTENING_BAR_MIN_HEIGHT) / 2, (height - maxH) / 2],
          });
          cx.beginPath();
          cx.roundRect(startX + i * (barWidth + gap), top, barWidth, barH, barWidth / 2);
          cx.fill();
        }
      }}
    />
  );
}

/** A steady insertion caret at the native text position during dictation. */
export function DesktopDictationCaret(props: {
  dictation: DesktopDictation;
  paddingTop?: number;
  paddingLeft?: number;
  lineHeight?: number;
}) {
  const rect = computed(() => {
    const measured = props.dictation.caretBounds();
    if (measured) return measured;
    return {
      x: (props.paddingLeft ?? 2) + 1,
      y: (props.paddingTop ?? 0) + 2,
      height: Math.round((props.lineHeight ?? 22) * 0.82),
    };
  });

  return (
    <If when={props.dictation.listening()}>
      <View
        testID="desktop-dictation-caret"
        accessible={false}
        style={{
          position: 'absolute',
          left: rect().x,
          top: rect().y + 1,
          height: Math.max(1, rect().height - 2),
          width: 1.5,
          borderRadius: 1,
          backgroundColor: desktopPalette().voiceActive,
          pointerEvents: 'none',
        }}
      />
    </If>
  );
}

/** Electron-aligned composer left-rail icon button metrics (`ChatInput.tsx`: `h-6 w-6 rounded-md`, `size-[18px]`, `strokeWidth: 1.5`, `gap-x-1.5`). */
const DESKTOP_COMPOSER_ICON_BUTTON_SIZE = 24;
const DESKTOP_COMPOSER_ICON_BUTTON_RADIUS = 6;
const DESKTOP_COMPOSER_INLINE_BUTTON_SIZE = 30;
const DESKTOP_COMPOSER_INLINE_BUTTON_RADIUS = 15;
const DESKTOP_COMPOSER_ICON_SIZE = 18;
const DESKTOP_COMPOSER_ICON_STROKE_WIDTH = 1.5;
export const DESKTOP_COMPOSER_LEFT_GAP = 6;

/**
 * Active dictation ring drawn with an inset `outline` so it takes zero layout space:
 * composer height and internal padding never shift when entering/leaving hold-to-talk ASR.
 */
export function desktopDictationRingStyle(active: boolean): ViewStyle {
  if (!active) return {};
  return {
    outlineWidth: 1,
    outlineStyle: 'solid',
    outlineColor: desktopColorWithAlpha(desktopPalette().voiceActive, 0.56),
    outlineOffset: -1,
  };
}

type DesktopComposerIconVariant = 'footer' | 'inline';

function desktopComposerIconMetrics(variant: DesktopComposerIconVariant = 'footer') {
  return variant === 'inline'
    ? { size: DESKTOP_COMPOSER_INLINE_BUTTON_SIZE, borderRadius: DESKTOP_COMPOSER_INLINE_BUTTON_RADIUS }
    : { size: DESKTOP_COMPOSER_ICON_BUTTON_SIZE, borderRadius: DESKTOP_COMPOSER_ICON_BUTTON_RADIUS };
}

function desktopComposerIconHover(variant: DesktopComposerIconVariant = 'footer') {
  const p = desktopPalette();
  return desktopIconSpringHoverStyle(
    variant === 'inline' ? desktopGlassHoverFill() : desktopColorWithAlpha(p.foreground, 0.06),
  );
}

export function DesktopComposerAttachButton(props: {
  testID?: string;
  label?: string;
  disabled?: boolean;
  dimmed?: boolean;
  variant?: DesktopComposerIconVariant;
  onPress: () => void;
}) {
  const p = () => desktopPalette();
  const variant = () => props.variant ?? 'footer';
  const metrics = () => desktopComposerIconMetrics(variant());
  const label = () => props.label ?? t('chat.chatInput.actions.attachFiles');

  return (
    <Button
      testID={props.testID ?? 'desktop-composer-attach'}
      accessibilityLabel={label()}
      tooltip={label()}
      disabled={Boolean(props.disabled)}
      style={{
        width: metrics().size,
        height: metrics().size,
        borderRadius: metrics().borderRadius,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'transparent',
        opacity: props.disabled ? 0.5 : props.dimmed ? 0.4 : 1,
        ...desktopSpringTransition(),
      }}
      hoverStyle={props.disabled ? undefined : desktopComposerIconHover(variant())}
      activeStyle={props.disabled ? undefined : DESKTOP_ICON_SPRING_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      <Icon
        name="attachment-2"
        size={DESKTOP_COMPOSER_ICON_SIZE}
        strokeWidth={DESKTOP_COMPOSER_ICON_STROKE_WIDTH}
        color={p().foreground}
      />
    </Button>
  );
}

export function DesktopDictationButton(props: {
  dictation: DesktopDictation;
  disabled?: boolean;
  testID?: string;
  variant?: DesktopComposerIconVariant;
  primarySize?: number;
}) {
  const p = () => desktopPalette();
  const variant = () => props.variant ?? 'footer';
  const primary = () => props.primarySize !== undefined;
  const metrics = () => props.primarySize === undefined ? desktopComposerIconMetrics(variant()) : { size: props.primarySize, borderRadius: props.primarySize / 2 };
  const status = () => props.dictation.status();
  const isRecording = () => props.dictation.listening();
  const isProcessing = () => status() === 'processing';
  const isLoading = () => (status() === 'starting' && !props.dictation.captureReady()) || isProcessing();
  const isDisabled = () => isProcessing() || (Boolean(props.disabled) && !isRecording());
  const primaryActive = () => primary() && props.dictation.active();

  const label = () =>
    t(
      isRecording()
        ? 'settings.voice.volcengine.finishRecording'
        : isProcessing()
          ? 'chat.dictation.processing'
          : 'chat.dictation.start',
    );
  const tooltipText = () => {
    const err = props.dictation.errorMessage();
    if (err) return err;
    const combos = getEffectiveDesktopShortcutCombos('toggle_dictation');
    const shortcut = combos[0] ? formatDesktopShortcutDisplay(combos[0]) : '';
    return shortcut && !isRecording() && !isProcessing() ? `${label()} (${shortcut})` : label();
  };
  const iconColor = () => status() === 'error' ? p().error : primary() ? ELECTRON_LIGHT_PALETTE.foreground : p().foreground;

  return (
    <View
      testID={props.testID ? `${props.testID}-group` : undefined}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}
    >
      <DesktopListeningCursorOverlay dictation={props.dictation} />

      <Button
        testID={props.testID ?? 'desktop-dictation-button'}
        accessibilityLabel={label()}
        tooltip={tooltipText()}
        selected={isRecording()}
        busy={isLoading()}
        disabled={isDisabled()}
        style={{
          width: metrics().size,
          height: metrics().size,
          borderRadius: metrics().borderRadius,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: primaryActive() ? p().voiceActive : primary() ? ELECTRON_LIGHT_PALETTE.background : 'transparent',
          opacity: isDisabled() && !primaryActive() ? 0.5 : 1,
          overflow: 'visible',
          ...desktopSpringTransition(),
        }}
        hoverStyle={isRecording() || isDisabled() ? undefined : primary() ? desktopSendButtonHoverStyle() : desktopComposerIconHover(variant())}
        activeStyle={isDisabled() ? undefined : primary() ? DESKTOP_SEND_ACTIVE_STYLE : DESKTOP_ICON_SPRING_ACTIVE_STYLE}
        onPressDown={props.dictation.onPressDown}
        onPressUp={props.dictation.onPressUp}
        onPress={props.dictation.onPress}
      >
        <If
          when={isLoading()}
          else={<If when={primary()} else={
            <NativeVoiceActivityIcon
              kind="mic"
              active={isRecording()}
              size={DESKTOP_COMPOSER_ICON_SIZE}
              strokeWidth={DESKTOP_COMPOSER_ICON_STROKE_WIDTH}
              color={iconColor()}
              activeFill={p().voiceActive}
              activeColor={p().primaryForeground}
            />
          }><Icon name={isRecording() ? 'mic-fill' : 'mic'} size={DESKTOP_COMPOSER_ICON_SIZE} strokeWidth={DESKTOP_COMPOSER_ICON_STROKE_WIDTH} color={iconColor()} /></If>}
        >
          <DesktopDictationLoading size={20} color={primaryActive() ? ELECTRON_LIGHT_PALETTE.foreground : undefined} />
        </If>
      </Button>

      <If when={!primary() && variant() === 'footer' && isRecording() && !isLoading()}>
        <Text style={{ fontSize: 10.5, lineHeight: 14, numberOfLines: 1, color: p().mutedForeground }}>
          {t(
            props.dictation.heldMode()
              ? props.dictation.supportsAutoSend
                ? props.dictation.heldEditMode()
                  ? 'chat.dictation.releaseEdit'
                  : 'chat.dictation.releaseSend'
                : 'chat.dictation.releaseConfirm'
              : 'chat.dictation.keyboardHint',
          )}
        </Text>
      </If>
    </View>
  );
}
