import { batch, cleanup, effect, host, platform, untracked } from 'nsh';
import { Haptics } from 'nsh/mobile';
import { prewarmDirectAsr } from './asr-direct-runner';
import { createChatHoldToTalk } from './chat-hold-to-talk';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch } from './chat-hold-to-talk-view';
import { createStore } from './kit/store';
import { native } from './runtime';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import { app, captureHostOperation } from './state';
import {
  isVoiceSettingsChangedError,
  nextVoiceRecognitionOwner,
  observeNativeVoiceSettings,
  refreshNativeVoiceSettings,
} from './voice-settings';

export type NewSessionVoiceDeps = {
  /** Page and Host-generation fence. */
  current: () => boolean;
  /** Draft surfaces that currently accept dictation. */
  enabled?: () => boolean; canStart: () => boolean; canHold: () => boolean; recording: () => boolean; setRecording: (value: boolean) => void;
  draft: () => string; draftRevision: () => number; attachments: () => unknown; setDraft: (text: string) => void;
  send: () => void; focus: () => void; blur: () => void; failed: () => void;
};

const draftWithTranscript = (draft: string, transcript: string) => transcript ? `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${transcript}` : draft;

/** Dictation for the unsent new-session draft uses the same Host ASR pipeline and gestures as Chat. */
export function createNewSessionVoice(deps: NewSessionVoiceDeps) {
  const settings = observeNativeVoiceSettings(() => deps.current() && (platform.os === 'ios' || platform.os === 'android') ? app.runtimeScope() : null);
  const provider = () => settings()?.dictation ?? null, [state, setState] = createStore({ holding: false, tapRecording: false });
  const available = () => deps.current() && provider() !== null && deps.canStart(), canStart = (hold: boolean) => available() && !deps.recording() && (!hold || deps.canHold());
  let speechDraftRevision = 0, speechAttachments: unknown, recoveringProvider = false;

  const holdToTalk = createChatHoldToTalk({
    canStart, haptic: style => Haptics.impact(style), focus: deps.focus, failed: () => { if (deps.current()) deps.failed(); },
    active: (active, held) => {
      if (active) { speechDraftRevision = deps.draftRevision(); speechAttachments = deps.attachments(); }
      batch(() => { setState({ holding: active && held, tapRecording: active && !held }); deps.setRecording(active); });
    },
    async start(capture) {
      const lane = captureHostOperation();
      let selected = provider();
      const baseCurrent = () => capture.current() && lane.current() && deps.current() && deps.canStart();
      const currentCapture = () => baseCurrent() && provider() === selected;
      if (!selected || !currentCapture()) throw new Error('voice_capture_stale');
      const adapter = await createSettingsVoiceRecognitionAdapter({ expectedHost: lane.scope, call: native, on: (name, cb) => host.on(name, cb), current: currentCapture, invalidated: capture.invalidated, level: capture.level, streaming: true });
      let disposal: Promise<void> | undefined;
      const dispose = () => disposal ??= adapter.dispose().catch(async () => adapter.dispose());
      if (!currentCapture()) { await dispose(); throw new Error('voice_capture_stale'); }
      capture.onCancel(dispose);
      try {
        return await adapter.start({ owner: `new-session-voice:${nextVoiceRecognitionOwner()}`, revision: 1, provider: selected, partial: capture.partial });
      } catch (error) {
        if (!isVoiceSettingsChangedError(error) || !baseCurrent()) throw error;
        let refreshed: Awaited<ReturnType<typeof refreshNativeVoiceSettings>>;
        recoveringProvider = true;
        try {
          refreshed = await refreshNativeVoiceSettings({ scope: lane.scope, current: baseCurrent, request: path => lane.request(path) });
        } finally {
          recoveringProvider = false;
        }
        const nextProvider = refreshed?.dictation ?? null;
        if (!nextProvider || nextProvider === selected || !baseCurrent()) throw error;
        selected = nextProvider;
        if (!currentCapture() || !adapter.supports(nextProvider)) throw error;
        return adapter.start({ owner: `new-session-voice:${nextVoiceRecognitionOwner()}`, revision: 1, provider: nextProvider, partial: capture.partial });
      }
    },
    complete: (intent, transcript) => {
      if (!available()) return;
      const sameDraft = deps.draftRevision() === speechDraftRevision && deps.attachments() === speechAttachments;
      deps.setDraft(draftWithTranscript(deps.draft(), transcript));
      if (intent === 'send' && sameDraft) deps.send(); else if (intent === 'edit') deps.focus();
    },
  });
  let previousProvider = provider();
  effect(() => {
    const currentSettings = settings();
    const next = currentSettings?.dictation ?? null;
    if ((previousProvider !== next && !(recoveringProvider && next !== null)) || !available()) untracked(holdToTalk.cancel);
    previousProvider = next;
    if ((platform.os === 'ios' || platform.os === 'android') && next && currentSettings?.scope) {
      untracked(() => { void prewarmDirectAsr({ expectedHost: currentSettings.scope, provider: next, call: native }); });
    }
  });
  cleanup(holdToTalk.cancel);

  return {
    cancel: holdToTalk.cancel,
    inlineVoice: { owner: holdToTalk, visible: state.tapRecording },
    dictation: {
      enabled: () => provider() !== null && (deps.enabled ? deps.enabled() : available()),
      disabled: () => !state.tapRecording() && !canStart(false),
      recording: state.tapRecording,
      onPress: () => { if (holdToTalk.startInline()) deps.blur(); },
    },
    readonly: () => state.tapRecording() || (deps.recording() && holdToTalk.phase() !== 'processing'),
    touch: <If when={holdToTalk.held() || canStart(true)}><NativeHoldToTalkTouch owner={holdToTalk} testID="new-session-voice-hold" /></If>,
    overlay: <If when={state.holding()}><NativeHoldToTalkOverlay owner={holdToTalk} /></If>,
  };
}
