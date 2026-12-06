import { batch, cleanup, effect, host, platform, signal, untracked } from 'nsh';
import { Haptics } from 'nsh/mobile';
import { createChatHoldToTalk } from './chat-hold-to-talk';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch } from './chat-hold-to-talk-view';
import { native } from './runtime';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import { app, captureHostOperation } from './state';
import { nextVoiceRecognitionOwner, observeNativeVoiceSettings } from './voice-settings';

export type NewSessionVoiceDeps = {
  /** Page and Host-generation fence. */
  current: () => boolean;
  /** Draft surfaces that currently accept dictation. */
  canStart: () => boolean;
  canHold: () => boolean;
  recording: () => boolean;
  setRecording: (value: boolean) => void;
  draft: () => string;
  draftRevision: () => number;
  attachments: () => unknown;
  setDraft: (text: string) => void;
  send: () => void;
  focus: () => void;
  failed: () => void;
};

const draftWithTranscript = (draft: string, transcript: string) =>
  transcript ? `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}${transcript}` : draft;

/** Dictation for the unsent new-session draft uses the same Host ASR pipeline and gestures as Chat. */
export function createNewSessionVoice(deps: NewSessionVoiceDeps) {
  const settings = observeNativeVoiceSettings(() => deps.current() && (platform.os === 'ios' || platform.os === 'android') ? app.runtimeScope() : null);
  const provider = () => settings()?.dictation ?? null;
  const holding = signal(false);
  const tapRecording = signal(false);
  const available = () => deps.current() && provider() !== null && deps.canStart();
  const canStart = (hold: boolean) => available() && !deps.recording() && (!hold || deps.canHold());
  let speechDraftRevision = 0;
  let speechAttachments: unknown;

  const holdToTalk = createChatHoldToTalk({
    canStart,
    active: (active, held) => {
      if (active) { speechDraftRevision = deps.draftRevision(); speechAttachments = deps.attachments(); }
      batch(() => { holding.set(active && held); tapRecording.set(active && !held); deps.setRecording(active); });
    },
    async start(capture) {
      const lane = captureHostOperation(), selected = provider();
      const currentCapture = () => capture.current() && lane.current() && available() && provider() === selected;
      if (!selected || !currentCapture()) throw new Error('voice_capture_stale');
      const adapter = await createSettingsVoiceRecognitionAdapter({
        expectedHost: lane.scope,
        call: native,
        on: (name, callback) => host.on(name, callback),
        current: currentCapture,
        invalidated: capture.invalidated,
        level: capture.level,
        streaming: true,
      });
      let disposal: Promise<void> | undefined;
      const dispose = () => disposal ??= adapter.dispose().catch(async () => adapter.dispose());
      if (!currentCapture()) { await dispose(); throw new Error('voice_capture_stale'); }
      capture.onCancel(dispose);
      return adapter.start({ owner: `new-session-voice:${nextVoiceRecognitionOwner()}`, revision: 1, provider: selected, partial: capture.partial });
    },
    haptic: style => Haptics.impact(style),
    focus: deps.focus,
    complete: (intent, transcript) => {
      if (!available()) return;
      const sameDraft = deps.draftRevision() === speechDraftRevision && deps.attachments() === speechAttachments;
      deps.setDraft(draftWithTranscript(deps.draft(), transcript));
      if (intent === 'send' && sameDraft) deps.send();
      else if (intent === 'edit') deps.focus();
    },
    failed: () => { if (deps.current()) deps.failed(); },
  });

  let previousProvider = provider();
  effect(() => {
    const next = provider();
    if (previousProvider !== next || !available()) untracked(holdToTalk.cancel);
    previousProvider = next;
  });
  cleanup(holdToTalk.cancel);

  const touchVisible = () => holdToTalk.held() || canStart(true);
  return {
    cancel: holdToTalk.cancel,
    dictation: { enabled: () => available() && (!deps.recording() || tapRecording()), recording: tapRecording, onPress: holdToTalk.toggle },
    text: () => tapRecording() ? draftWithTranscript(deps.draft(), holdToTalk.caption().trim()) : deps.draft(),
    readonly: () => tapRecording() || (deps.recording() && holdToTalk.phase() !== 'processing'),
    touch: <If when={touchVisible()}><NativeHoldToTalkTouch owner={holdToTalk} testID="new-session-voice-hold" /></If>,
    overlay: <If when={holding()}><NativeHoldToTalkOverlay owner={holdToTalk} /></If>,
  };
}
