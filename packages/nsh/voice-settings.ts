import { effect, signal, untracked } from 'nsh';
import type { SpeechSettings as HostSpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { record } from './model';
import { createReadSWR } from './read-swr';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { retrySpeechSettingsRead, speechSettings, type SpeechSettings } from './speech-core';
import { app, captureHostOperation } from './state';

type VoiceSettings = { scope: RuntimeScope; dictation?: HostSpeechSettings['sttProvider'] | null; playback?: SpeechSettings };
const snapshot = signal<VoiceSettings | undefined>(undefined), revision = signal(0);
const read = createReadSWR(() => { const s = app.runtimeScope(); return s ? JSON.stringify([s.hostID, s.lease]) : null; });
let recognitionOwner = 0;

export const nextVoiceRecognitionOwner = () => ++recognitionOwner;
export function invalidateNativeVoiceSettings() { read.invalidate(); revision.set(revision() + 1); }

/** Read the public settings shared by dictation and read-aloud controls without preparing native audio. */
export function observeNativeVoiceSettings(scope: () => RuntimeScope | null | undefined) {
  const currentSnapshot = () => { const exp = scope(), val = snapshot(); return exp && val && sameRuntimeScope(exp, val.scope) ? val : undefined; };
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
        const prev = snapshot(), cached = prev && sameRuntimeScope(prev.scope, expected) ? prev : undefined;
        const p = data.sttProvider, dictation = typeof data.dictationEnabled === 'boolean' && (p === 'local' || p === 'volcengine' || p === 'openai-compatible') ? (data.dictationEnabled ? p : null) : undefined;
        let playback: SpeechSettings | undefined;
        try { playback = speechSettings({ visible: data.showMessageTTSButtons, provider: data.voiceProvider, mode: data.ttsInputMode }); }
        catch { /* Dictation can still use its independently confirmed settings. */ }
        if (dictation === undefined && !playback) return false;
        const prevPb = cached?.playback;
        if (playback && prevPb?.visible === playback.visible && prevPb.provider === playback.provider && prevPb.mode === playback.mode) playback = prevPb;
        const next = { scope: expected, dictation: dictation === undefined ? cached?.dictation : dictation, playback: playback ?? prevPb };
        if (!cached || cached.dictation !== next.dictation || cached.playback !== next.playback) snapshot.set(next);
        return true;
      }, false).catch(() => {});
    });
  });
  return currentSnapshot;
}
