import { batch, cleanup, effect, host, keymap, platform, untracked } from 'nsh';
import { Haptics } from 'nsh/mobile';
import { prewarmDirectAsr } from './asr-direct-runner';
import { createChatHoldToTalk } from './chat-hold-to-talk';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch } from './chat-hold-to-talk-view';
import { createStore } from './kit/store';
import { createLiveDraftDictation, draftWithTranscript } from './live-draft-dictation';
import { native } from './runtime';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import { app, captureHostOperation } from './state';
import {
  isVoiceSettingsChangedError,
  nextVoiceRecognitionOwner,
  observeNativeVoiceSettings,
  refreshNativeVoiceSettings,
} from './voice-settings';
import { wideLayout } from './wide-layout';

export type NewSessionVoiceDeps = {
  remote?: import('./runtime-scope').RemoteRuntimeTarget;
  /** Page and Host-generation fence. */
  current: () => boolean;
  /** Draft surfaces that currently accept dictation. */
  enabled?: () => boolean; canStart: () => boolean; canHold: () => boolean; recording: () => boolean; setRecording: (value: boolean) => void;
  draft: () => string; draftRevision: () => number; attachments: () => unknown; setDraft: (text: string) => void;
  send: () => void; focus: () => void; blur: () => void; failed: () => void;
};

/** Dictation for the unsent new-session draft uses the same Host ASR pipeline and gestures as Chat. */
export function createNewSessionVoice(deps: NewSessionVoiceDeps) {
  const settings = observeNativeVoiceSettings(() => deps.current() && (platform.os === 'ios' || platform.os === 'android') ? app.runtimeScope() : null, () => deps.remote);
  const provider = () => settings()?.dictation ?? null, [state, setState] = createStore({ holding: false, tapRecording: false, live: false });
  const available = () => deps.current() && provider() !== null && deps.canStart(), canStart = (hold: boolean) => available() && !deps.recording() && (!hold || deps.canHold());
  let speechDraftRevision = 0, speechAttachments: unknown, recoveringProvider = false;
  const live = createLiveDraftDictation({ read: () => deps.draft(), write: text => deps.setDraft(text) });

  const holdToTalk = createChatHoldToTalk({
    canStart, haptic: style => Haptics.impact(style), focus: deps.focus, failed: () => { if (deps.current()) deps.failed(); },
    active: (active, held) => {
      const streaming = active && !held && wideLayout();
      if (streaming) live.begin(); else if (!active) live.end();
      if (active) { speechDraftRevision = deps.draftRevision(); speechAttachments = deps.attachments(); }
      batch(() => { setState({ holding: active && held, tapRecording: active && !held && !streaming, live: streaming }); deps.setRecording(active); });
    },
    partial: text => { if (state.live()) live.partial(text); },
    async start(capture) {
      const lane = captureHostOperation(deps.remote);
      let selected = provider();
      const baseCurrent = () => capture.current() && lane.current() && deps.current() && deps.canStart();
      const currentCapture = () => baseCurrent() && provider() === selected;
      if (!selected || !currentCapture()) throw new Error('voice_capture_stale');
      const adapter = await createSettingsVoiceRecognitionAdapter({ expectedHost: lane.scope, remoteTarget: deps.remote, call: native, on: (name, cb) => host.on(name, cb), current: currentCapture, invalidated: capture.invalidated, level: capture.level, streaming: true });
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
          refreshed = await refreshNativeVoiceSettings({ scope: deps.remote && lane.scope ? { ...lane.scope, remoteTarget: deps.remote } : lane.scope, current: baseCurrent, request: path => lane.request(path) });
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
      if (intent === 'send' && sameDraft) deps.send(); else if (intent === 'edit' && !wideLayout()) deps.focus();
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
  // Rotation or split view must not carry a capture into a different composer presentation.
  effect(() => { wideLayout(); untracked(holdToTalk.cancel); });
  effect(() => {
    if (!state.live() || typeof keymap?.bind !== 'function') return;
    cleanup(keymap.bind('escape', () => { untracked(holdToTalk.cancel); }, { when: 'always', overFocused: true }));
    cleanup(keymap.bind('enter', () => { untracked(() => holdToTalk.finishInline('edit')); }, { when: 'always', overFocused: true }));
  });

  const pressDictation = () => { if (state.live()) holdToTalk.finishInline('edit'); else if (holdToTalk.startInline()) deps.blur(); };
  return {
    cancel: holdToTalk.cancel,
    inlineVoice: { owner: holdToTalk, visible: state.tapRecording },
    dictation: {
      enabled: () => provider() !== null && (deps.enabled ? deps.enabled() : available()),
      disabled: () => !state.tapRecording() && !state.live() && !canStart(false),
      recording: () => state.tapRecording() || state.live(),
      onPress: pressDictation,
    },
    /** True while wide-layout dictation streams into the draft instead of the inline voice bar. */
    live: state.live,
    readonly: () => state.tapRecording() || state.live() || (deps.recording() && holdToTalk.phase() !== 'processing'),
    touch: <If when={holdToTalk.held() || canStart(true)}><NativeHoldToTalkTouch owner={holdToTalk} testID="new-session-voice-hold" /></If>,
    micTouch: <If when={holdToTalk.held() || canStart(true)}><NativeHoldToTalkTouch owner={holdToTalk} testID="new-session-voice-hold-mic" onTap={pressDictation} hitSlop={{ left: 3, right: 5 }} /></If>,
    overlay: <If when={state.holding()}><NativeHoldToTalkOverlay owner={holdToTalk} /></If>,
  };
}
