import { cleanup, computed, createMotion, effect, host, keymap, reduceMotion, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DesktopSpinner,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { desktopColorWithAlpha, desktopPalette } from './desktop-theme';
import { Icon } from './Icon';
import { effectiveLocale, t } from './i18n';
import { native } from './runtime';
import { app } from './state';
import { NativeVoiceActivityIcon } from './voice-activity-icon';

export type DesktopDictationStatus = 'idle' | 'starting' | 'recording' | 'processing' | 'error';

export type DesktopDictationOptions = {
  getText: () => string;
  setText: (next: string) => void;
  disabled?: () => boolean;
  onError?: (message: string) => void;
  onRecordingChange?: (recording: boolean) => void;
};

type CaptureRef = { owner: string; revision: number };
type AsrProvider = 'local' | 'volcengine' | 'openai-compatible';

const HOLD_THRESHOLD_MS = 500;
const WAVEFORM_BAR_SCALES = [0.75, 1.0, 0.65] as const;
const CJK_CHAR_RE = /[\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const errorText = (cause: unknown) =>
  cause instanceof Error && cause.message ? cause.message : t('chat.dictation.failed');

const cancelNativeCapture = (cap: CaptureRef) => {
  void native('voiceRecognition.cancel', { owner: cap.owner, revision: cap.revision }).catch(() => {});
};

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
 * Electron-aligned composer placeholder that appends the voice dictation hint
 * when desktop ASR is available.
 */
export function desktopVoiceInputPlaceholder(asrSupported: boolean): string {
  const base = t('chat.chatInput.placeholder.chat');
  if (!asrSupported) return base;
  const active = effectiveLocale().toLowerCase();
  const separator = active.startsWith('zh') ? '，' : active.startsWith('ja') ? '、' : ', ';
  return `${base}${separator}${t('chat.dictation.holdHere')}`;
}

const asrAvailableSignal = signal(false);
const asrProviderSignal = signal<AsrProvider>('local');
let capabilitiesProbed = false;

function probeDesktopDictationCapabilities(): void {
  if (capabilitiesProbed) return;
  capabilitiesProbed = true;
  try {
    if (typeof host.available === 'function' && !host.available()) {
      asrAvailableSignal.set(false);
      return;
    }
  } catch {
    asrAvailableSignal.set(false);
    return;
  }
  void native('voiceRecognition.capabilities', {})
    .then(raw => {
      const rec = asRecord(raw);
      if (!rec) {
        asrAvailableSignal.set(false);
        return;
      }
      const providers = Array.isArray(rec.providers)
        ? rec.providers.filter((item): item is string => typeof item === 'string')
        : [];
      if (providers.includes('local')) {
        asrProviderSignal.set('local');
      } else if (providers[0] === 'volcengine' || providers[0] === 'openai-compatible') {
        asrProviderSignal.set(providers[0]);
      }
      asrAvailableSignal.set(rec.supported === true || providers.length > 0);
    })
    .catch(() => {
      asrAvailableSignal.set(false);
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
  const status = signal<DesktopDictationStatus>('idle');
  const level = signal(0);
  const errorMessage = signal<string | null>(null);
  const heldMode = signal(false);

  const recording = computed(() => status() === 'recording');
  const starting = computed(() => status() === 'starting');
  const processing = computed(() => status() === 'processing');
  const loading = computed(() => status() === 'starting' || status() === 'processing');
  const active = computed(
    () => status() === 'starting' || status() === 'recording' || status() === 'processing',
  );

  const owner = `desktop-dictation-${Date.now()}-${++dictationOwnerSeq}`;
  const isAlive = signal(true);
  let revision = 0;
  let activeCapture: CaptureRef | null = null;
  let pendingFinish = false;
  let baseText = '';
  let expectedText = '';
  let lastPartial = '';
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdTriggered = false;
  let suppressNextPress = false;

  const clearHoldTimer = () => {
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
  };
  const alive = () => untracked(isAlive);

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
    level.set(0);
    heldMode.set(false);
    errorMessage.set(err);
    status.set(next);
  }

  function failWith(message: string) {
    resetTo('error', message);
    options.onError?.(message);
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
    }
  } catch {
    // Graceful no-op when native event bridge is unavailable (e.g. headless tests).
  }

  async function start(opts?: { held?: boolean }) {
    if (!alive() || options.disabled?.()) return;
    if (untracked(active)) return;

    baseText = options.getText();
    expectedText = baseText;
    lastPartial = '';
    pendingFinish = false;
    errorMessage.set(null);
    level.set(0);
    heldMode.set(Boolean(opts?.held));
    status.set('starting');

    const cap = { owner, revision: ++revision };
    activeCapture = cap;

    try {
      const scope = untracked(() => app.runtimeScope());
      const res = await native('voiceRecognition.start', {
        owner: cap.owner,
        revision: cap.revision,
        provider: untracked(asrProviderSignal),
        ...(scope ? { expectedHost: scope } : {}),
      });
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
      status.set('recording');
      if (pendingFinish) {
        pendingFinish = false;
        void finish();
      }
    } catch (cause) {
      if (!alive() || activeCapture !== cap) return;
      restoreBaseIfUnmodified();
      failWith(errorText(cause));
    }
  }

  async function finish() {
    if (!alive() || !activeCapture) return;
    const currentStatus = untracked(status);
    if (currentStatus === 'starting') {
      pendingFinish = true;
      return;
    }
    if (currentStatus !== 'recording') return;

    const cap = activeCapture;
    status.set('processing');
    level.set(0);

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
        expectedText = next;
        options.setText(next);
      }
      resetTo('idle', untracked(errorMessage));
    } catch (cause) {
      if (!alive() || activeCapture !== cap) return;
      restoreBaseIfUnmodified();
      failWith(errorText(cause));
    }
  }

  function cancel() {
    clearHoldTimer();
    holdTriggered = false;
    const cap = activeCapture;
    if (cap) {
      restoreBaseIfUnmodified();
      cancelNativeCapture(cap);
    }
    resetTo('idle', null);
  }

  function toggle() {
    const currentStatus = untracked(status);
    if (currentStatus === 'recording') void finish();
    else if (currentStatus === 'idle' || currentStatus === 'error') void start({ held: false });
  }

  function onPressDown() {
    if (!alive() || options.disabled?.() || untracked(active)) return;
    clearHoldTimer();
    holdTriggered = false;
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
    void finish();
  }

  function onPress() {
    if (suppressNextPress) {
      suppressNextPress = false;
      return;
    }
    toggle();
  }

  // Bind Escape to cancel and Enter to confirm while recording.
  effect(() => {
    if (!recording()) return;
    const unbindEscape = keymap.bind('escape', () => cancel(), { when: 'always', overFocused: true });
    const unbindEnter = keymap.bind('enter', () => { void finish(); }, { when: 'always', overFocused: true });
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
    recording,
    starting,
    processing,
    loading,
    active,
    start,
    finish,
    cancel,
    toggle,
    onPressDown,
    onPressUp,
    onPress,
  };
}

export type DesktopDictation = ReturnType<typeof createDesktopDictation>;

export function DesktopDictationButton(props: {
  dictation: DesktopDictation;
  disabled?: boolean;
  testID?: string;
}) {
  const p = () => desktopPalette();
  const status = () => props.dictation.status();
  const isRecording = () => status() === 'recording';
  const isProcessing = () => status() === 'processing';
  const isLoading = () => status() === 'starting' || isProcessing();
  const isDisabled = () => isProcessing() || (Boolean(props.disabled) && !isRecording());

  const label = () =>
    t(
      isRecording()
        ? 'settings.voice.volcengine.finishRecording'
        : isProcessing()
          ? 'chat.dictation.processing'
          : 'chat.dictation.start',
    );
  const iconColor = () =>
    status() === 'error' ? p().error : isRecording() ? p().primary : p().mutedForeground;
  const barHeight = (scale: number) =>
    Math.round(4 + Math.min(1, Math.max(0.12, props.dictation.level() * scale + 0.15)) * 10);

  const pulse = createMotion({ initial: { scale: 1, opacity: 0 } });
  effect(() => {
    if (!isRecording() || reduceMotion()) {
      pulse.stop();
      pulse.reset();
      return;
    }
    void pulse.play(
      {
        keyframes: [
          { scale: 1, opacity: 0.42 },
          { scale: 1.45, opacity: 0 },
        ],
      },
      { duration: 1200, easing: 'easeOut', iterations: Infinity },
    );
  });
  cleanup(() => pulse.stop());

  return (
    <View
      testID={props.testID ? `${props.testID}-group` : undefined}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}
    >
      <View style={{ position: 'relative', width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
        <If when={isRecording()}>
          <View
            accessible={false}
            style={{
              ...pulse.style,
              position: 'absolute',
              width: 28,
              height: 28,
              borderRadius: 14,
              backgroundColor: desktopColorWithAlpha(p().voiceActive, p().dark ? 0.30 : 0.22),
              pointerEvents: 'none',
            }}
          />
        </If>
        <Button
          testID={props.testID ?? 'desktop-dictation-button'}
          accessibilityLabel={label()}
          selected={isRecording()}
          busy={isLoading()}
          disabled={isDisabled()}
          style={{
            width: 28,
            height: 28,
            borderRadius: 7,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: isRecording() ? desktopColorWithAlpha(p().voiceActive, p().dark ? 0.16 : 0.12) : 'transparent',
            overflow: 'visible',
            ...desktopSpringTransition(),
          }}
          hoverStyle={desktopIconSpringHoverStyle()}
          activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
          onPressDown={props.dictation.onPressDown}
          onPressUp={props.dictation.onPressUp}
          onPress={props.dictation.onPress}
        >
          <If
            when={isLoading()}
            else={<NativeVoiceActivityIcon kind="mic" active={isRecording()} size={17} color={iconColor()} />}
          >
            <DesktopSpinner size={14} color={p().mutedForeground} />
          </If>
        </Button>
      </View>

      <If when={isRecording()}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, height: 14 }}>
            {WAVEFORM_BAR_SCALES.map(scale => (
              <View
                style={{
                  width: 2.5,
                  height: barHeight(scale),
                  borderRadius: 2,
                  backgroundColor: p().voiceActive,
                }}
              />
            ))}
          </View>
          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
            {t(props.dictation.heldMode() ? 'chat.dictation.releaseConfirm' : 'chat.dictation.keyboardHint')}
          </Text>
          <Button
            testID={props.testID ? `${props.testID}-cancel` : 'desktop-dictation-cancel'}
            accessibilityLabel={t('settings.common.actions.cancel')}
            style={{
              width: 18,
              height: 18,
              borderRadius: 5,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => props.dictation.cancel()}
          >
            <Icon name="close" size={11} color={p().mutedForeground} />
          </Button>
        </View>
      </If>

      <If when={isProcessing()}>
        <Text style={{ fontSize: 11, color: p().mutedForeground }}>{t('chat.dictation.processing')}</Text>
      </If>
    </View>
  );
}
