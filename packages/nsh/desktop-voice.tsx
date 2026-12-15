import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { shake } from 'radashi';
import {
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
import { effectiveLocale, t } from './i18n';
import { native } from './runtime';
import type { RuntimeScope } from './runtime-scope';
import { app } from './state';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import type { SttProvider } from '../ui/src/lib/voice/speechSettings';
import { observeNativeVoiceSettings } from './voice-settings';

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
const CJK_CHAR_RE = /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const B2_ORBIT_RADIUS = 6.5;
const B2_DOT_PHASES_DEG = [0, 120, 240] as const;
const LISTENING_BAR_HEIGHTS = [8, 13, 10] as const;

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

/**
 * Electron-aligned composer placeholder:
 * - While dictating: shows the recording placeholder ("Start speaking, release to end").
 * - While idle with ASR enabled: appends mouse hold-to-talk guidance inline.
 * - Otherwise: base placeholder.
 */
export function desktopVoiceInputPlaceholder(asrSupported: boolean, dictationActive = false): string {
  if (dictationActive) return t('chat.dictation.recordingPlaceholder');
  const base = t('chat.chatInput.placeholder.chat');
  if (!asrSupported) return base;
  const active = effectiveLocale().toLowerCase();
  const separator = active.startsWith('zh') ? '，' : active.startsWith('ja') ? '、' : ', ';
  return `${base}${separator}${t('chat.dictation.holdHere')}`;
}

const asrAvailableSignal = signal(false);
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
      asrProvidersSignal.set([]);
      asrPluginWildcardSignal.set(false);
      asrStreamingSignal.set(false);
      return;
    }
  } catch {
    asrAvailableSignal.set(false);
    asrProvidersSignal.set([]);
    asrPluginWildcardSignal.set(false);
    asrStreamingSignal.set(false);
    return;
  }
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
  const captureReady = signal(false);
  const cursorPos = signal<{ x: number; y: number } | null>(null);
  const caretBounds = signal<DesktopDictationCaretRect | null>(null);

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
    if (!asrAvailableSignal()) return false;
    const provider = configuredProvider();
    if (!provider) return false;
    const supported = asrProvidersSignal();
    return (
      supported.length === 0 ||
      supported.includes(provider) ||
      (isPluginSttProvider(provider) && asrPluginWildcardSignal())
    );
  });

  const recording = computed(() => status() === 'recording');
  const starting = computed(() => status() === 'starting');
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
  let pendingFinish = false;
  let restoreFocusOnFinish = false;
  let baseText = '';
  let expectedText = '';
  let lastPartial = '';
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdTriggered = false;
  let holdOrigin: { x: number; y: number } | null = null;
  let pendingHoldPosition: { x: number; y: number } | null = null;
  let pendingHoldTicket = 0;
  let inputHoldActive = false;
  let suppressNextPress = false;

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
    activeCapture = null;
    pendingFinish = false;
    restoreFocusOnFinish = false;
    inputHoldActive = false;
    level.set(0);
    captureReady.set(false);
    heldMode.set(false);
    cursorPos.set(null);
    errorMessage.set(err);
    status.set(next);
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
    void finish({ restoreFocus: true });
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
            const x = typeof payload?.x === 'number' ? payload.x : NaN;
            const y = typeof payload?.y === 'number' ? payload.y : NaN;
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
            if (Number.isFinite(x) && Number.isFinite(y)) handlePointerMoveCoords(x, y);
          } else if (phase === 'up') {
            handlePointerUpRelease();
          } else if (phase === 'key') {
            clearHoldTimer();
          } else if (phase === 'cancel') {
            clearHoldTimer();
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
    errorMessage.set(null);
    level.set(0);
    heldMode.set(Boolean(opts?.held));
    status.set('starting');
    if (!opts?.held) options.focusInput?.();

    const cap = { owner, revision: ++revision };
    activeCapture = cap;

    try {
      const scope = untracked(scopeAccessor);
      const supported = untracked(asrProvidersSignal);
      const provider: AsrProvider | undefined =
        configured ?? (supported.length > 0 ? supported[0] : undefined);
      const res = await native('voiceRecognition.start', shake({
        owner: cap.owner,
        revision: cap.revision,
        provider: provider || undefined,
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
        failWith(msg);
        return;
      }
      captureReady.set(true);
      status.set('recording');
      if (pendingFinish) {
        pendingFinish = false;
        const shouldFocus = restoreFocusOnFinish;
        void finish({ restoreFocus: shouldFocus });
      }
    } catch (cause) {
      if (!alive() || activeCapture !== cap) return;
      restoreBaseIfUnmodified();
      failWith(cause);
    }
  }

  async function finish(opts?: { restoreFocus?: boolean }) {
    if (!alive() || !activeCapture) return;
    const currentStatus = untracked(status);
    if (currentStatus === 'starting') {
      if (!pendingFinish) void native('voiceRecognition.stopCapture', activeCapture).catch(() => {});
      pendingFinish = true;
      captureReady.set(false);
      restoreFocusOnFinish = restoreFocusOnFinish || Boolean(opts?.restoreFocus);
      heldMode.set(false);
      cursorPos.set(null);
      return;
    }
    if (currentStatus !== 'recording') return;

    const shouldFocus = Boolean(opts?.restoreFocus) || restoreFocusOnFinish;
    const cap = activeCapture;
    status.set('processing');
    level.set(0);
    heldMode.set(false);
    cursorPos.set(null);

    try {
      const res = await native('voiceRecognition.finish', {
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
      // Cleanly close native capture lease after successful finalization.
      cancelNativeCapture(cap);
      resetTo('idle', untracked(errorMessage));
      if (shouldFocus && alive() && !options.disabled?.()) {
        options.focusInput?.();
      }
    } catch (cause) {
      if (!alive() || activeCapture !== cap) return;
      cancelNativeCapture(cap);
      restoreBaseIfUnmodified();
      failWith(cause);
    }
  }

  function cancel() {
    clearHoldTimer();
    holdTriggered = false;
    inputHoldActive = false;
    const cap = activeCapture;
    if (cap) {
      restoreBaseIfUnmodified();
      cancelNativeCapture(cap);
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
    if (!alive() || options.disabled?.() || untracked(active)) return;
    clearHoldTimer();
    holdTriggered = false;
    if (e?.pagePosition) cursorPos.set({ x: e.pagePosition.x, y: e.pagePosition.y });
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      if (!alive() || options.disabled?.() || untracked(active)) return;
      holdTriggered = true;
      void start({ held: true });
    }, HOLD_THRESHOLD_MS);
  }

  function onPressUp() {
    clearHoldTimer();
    if (!holdTriggered) return;
    holdTriggered = false;
    suppressNextPress = true;
    void finish({ restoreFocus: true });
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

  function onInputPressUp() {
    handlePointerUpRelease();
  }

  function onOverlayMouseMove(e: MouseEvent) {
    handlePointerMoveCoords(e.pagePosition.x, e.pagePosition.y);
  }

  function onOverlayMouseUp() {
    if (holdTriggered) {
      onPressUp();
      return;
    }
    handlePointerUpRelease();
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
        if (untracked(active)) cancel();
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
    cursorPos,
    caretBounds,
    heldCursorVisible,
    captureReady,
    selectedRange,
    enabled,
    configuredProvider,
    recording,
    starting,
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
    onOverlayMouseMove,
    onOverlayMouseUp,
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
            borderColor: desktopColorWithAlpha(p().foreground, p().dark ? 0.14 : 0.12),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 2.5,
            pointerEvents: 'none',
          }}
        >
          <If when={isStarting()} else={<DesktopListeningBars />}>
            <DesktopDictationLoading size={14} />
          </If>
        </View>
      </Overlay>
    </If>
  );
}

function DesktopListeningBars() {
  return <>{LISTENING_BAR_HEIGHTS.map((height, index) => {
    const motion = createMotion({ initial: { scaleY: 1 } });
    effect(() => {
      if (reduceMotion()) { motion.reset(); return; }
      void motion.play(
        { keyframes: [{ scaleY: 0.56 }, { scaleY: 1 }] },
        { duration: 420, delay: index * 95, easing: 'easeInOut', direction: 'alternate', iterations: 'infinite' },
      );
      cleanup(() => motion.stop());
    });
    return <View style={{ ...motion.style, width: 2, height, borderRadius: 1, backgroundColor: desktopPalette().voiceActive }} />;
  })}</>;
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
    <If when={props.dictation.active()}>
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
  const isRecording = () => status() === 'recording' || (status() === 'starting' && props.dictation.captureReady());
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
          {t(props.dictation.heldMode() ? 'chat.dictation.releaseConfirm' : 'chat.dictation.keyboardHint')}
        </Text>
      </If>
    </View>
  );
}
