import { batch, cleanup, effect, host, platform, signal, untracked } from 'nsh';
import { Haptics } from 'nsh/mobile';
import { voiceSettingsBridge } from './app-navigation';
import { createChatHoldToTalk } from './chat-hold-to-talk';
import { NativeHoldToTalkOverlay, NativeHoldToTalkTouch } from './chat-hold-to-talk-view';
import { record } from './model';
import { native } from './runtime';
import { sameRuntimeScope } from './runtime-scope';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import { retrySpeechSettingsRead } from './speech-core';
import { app, captureHostOperation } from './state';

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
  const settings = signal<ReturnType<typeof voiceSettingsBridge.getDictationSnapshot>>(undefined);
  const provider = () => {
    const snapshot = settings();
    return snapshot && sameRuntimeScope(snapshot.scope, app.runtimeScope()) ? snapshot.provider : null;
  };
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
      });
      let disposal: Promise<void> | undefined;
      const dispose = () => disposal ??= adapter.dispose().catch(async () => adapter.dispose());
      if (!currentCapture()) { await dispose(); throw new Error('voice_capture_stale'); }
      capture.onCancel(dispose);
      return adapter.start({ owner: `new-session-voice:${voiceSettingsBridge.nextOwnerID()}`, revision: 1, provider: selected, partial: capture.partial });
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

  effect(() => {
    const revision = voiceSettingsBridge.revision();
    app.connection();
    app.runtimeScope();
    if (!deps.current() || (platform.os !== 'ios' && platform.os !== 'android')) return;
    let currentRead = true;
    untracked(() => {
      const operation = captureHostOperation(), scope = operation.scope;
      if (!scope) return;
      const publish = () => {
        const snapshot = voiceSettingsBridge.getDictationSnapshot();
        if (!currentRead || !operation.current() || !snapshot || !sameRuntimeScope(snapshot.scope, scope)) return;
        if (provider() !== snapshot.provider) holdToTalk.cancel();
        settings.set(snapshot);
      };
      publish();
      void voiceSettingsBridge.read.load(async isCurrent => {
        const valid = () => isCurrent() && operation.current() && voiceSettingsBridge.revision() === revision;
        if (!valid()) return false;
        const settings = record(await retrySpeechSettingsRead(() => operation.request('/api/voice/settings'), valid));
        if (!valid() || typeof settings.dictationEnabled !== 'boolean') return false;
        const sttProvider = settings.sttProvider;
        if (sttProvider !== 'local' && sttProvider !== 'volcengine' && sttProvider !== 'openai-compatible') return false;
        voiceSettingsBridge.setDictationSnapshot({ scope, provider: settings.dictationEnabled ? sttProvider : null });
        return true;
      }, false).then(publish, () => {});
    });
    return () => { currentRead = false; };
  });
  effect(() => {
    if (!available()) untracked(holdToTalk.cancel);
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
