import { effect, signal, untracked } from 'nsh';
import type { SpeechSettings as HostSpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { record } from './model';
import { createReadSWR } from './read-swr';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { retrySpeechSettingsRead, speechSettings, type SpeechSettings } from './speech-core';
import { app, captureHostOperation } from './state';

type VoiceSettings = {
  scope: RuntimeScope;
  dictation?: HostSpeechSettings['sttProvider'] | null;
  playback?: SpeechSettings;
};

const snapshot = signal<VoiceSettings | undefined>(undefined);
const revision = signal(0);
const read = createReadSWR(() => {
  const scope = app.runtimeScope();
  return scope ? JSON.stringify([scope.hostID, scope.lease]) : null;
});
let recognitionOwner = 0;

export const nextVoiceRecognitionOwner = () => ++recognitionOwner;

export function invalidateNativeVoiceSettings() {
  read.invalidate();
  revision.set(revision() + 1);
}

/** Read the public settings shared by dictation and read-aloud controls without preparing native audio. */
export function observeNativeVoiceSettings(scope: () => RuntimeScope | null | undefined) {
  const currentSnapshot = () => {
    const expected = scope(), value = snapshot();
    return expected && value && sameRuntimeScope(expected, value.scope) ? value : undefined;
  };
  effect(() => {
    const expected = scope(), requestedRevision = revision();
    if (!expected) return;
    const operation = captureHostOperation();
    if (!operation.current() || !sameRuntimeScope(operation.scope, expected)) return;
    untracked(() => {
      void read.load(async current => {
        const valid = () => current() && operation.current() && revision() === requestedRevision;
        if (!valid()) return false;
        const data = record(await retrySpeechSettingsRead(() => operation.request('/api/voice/settings'), valid));
        if (!valid()) return false;

        const previous = snapshot();
        const cached = previous && sameRuntimeScope(previous.scope, expected) ? previous : undefined;
        const provider = data.sttProvider;
        const dictation = typeof data.dictationEnabled === 'boolean' && (provider === 'local' || provider === 'volcengine' || provider === 'openai-compatible')
          ? data.dictationEnabled ? provider : null : undefined;
        let playback: SpeechSettings | undefined;
        try { playback = speechSettings({ visible: data.showMessageTTSButtons, provider: data.voiceProvider, mode: data.ttsInputMode }); }
        catch { /* Dictation can still use its independently confirmed settings. */ }
        if (dictation === undefined && !playback) return false;

        const previousPlayback = cached?.playback;
        if (playback && previousPlayback?.visible === playback.visible && previousPlayback.provider === playback.provider && previousPlayback.mode === playback.mode) playback = previousPlayback;
        const next = { scope: expected, dictation: dictation === undefined ? cached?.dictation : dictation, playback: playback ?? previousPlayback };
        if (!cached || cached.dictation !== next.dictation || cached.playback !== next.playback) snapshot.set(next);
        return true;
      }, false).catch(() => {});
    });
  });
  return currentSnapshot;
}
