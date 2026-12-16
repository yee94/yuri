import { effect, signal, untracked } from 'nsh';
import {
  isPluginSttProvider,
  isValidSttProvider,
  parseAsrProviders,
  type SpeechSettings as HostSpeechSettings,
} from '../ui/src/lib/voice/speechSettings';
import { invalidateDirectAsrTickets } from './asr-direct-runner';
import { record } from './model';
import { createReadSWR } from './read-swr';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { retrySpeechSettingsRead, speechSettings, type SpeechSettings } from './speech-core';
import { captureHostOperation, resolveActiveHostRuntime } from './state';

type VoiceSettings = {
  scope: RuntimeScope;
  dictation?: HostSpeechSettings['sttProvider'] | null;
  dictationConfigured?: boolean;
  playback?: SpeechSettings;
  playbackConfigured?: boolean;
};
// Windows bound to different Hosts are alive at once, so confirmed settings and reads are kept per Host.
const snapshot = signal<readonly VoiceSettings[] | undefined>(undefined), revision = signal(0);
const reads = new Map<string, ReturnType<typeof createReadSWR>>();
const read = {
  load(work: (current: () => boolean) => Promise<boolean>, force: boolean, scope: RuntimeScope) {
    // Resolved while the caller's window context is still active; an async continuation has none.
    const key = JSON.stringify([scope.hostID, scope.lease]);
    let owner = reads.get(key);
    if (!owner) reads.set(key, owner = createReadSWR(() => key));
    return owner.load(work, force);
  },
  invalidate() { for (const owner of reads.values()) owner.invalidate(); },
};
let recognitionOwner = 0;

export const nextVoiceRecognitionOwner = () => ++recognitionOwner;
export function invalidateNativeVoiceSettings() { invalidateDirectAsrTickets(); read.invalidate(); revision.set(revision() + 1); }

/** Read the public settings shared by dictation and read-aloud controls without preparing native audio. */
export function observeNativeVoiceSettings(scope: () => RuntimeScope | null | undefined) {
  const runtime = resolveActiveHostRuntime();
  const currentSnapshot = () => { const exp = scope(), all = snapshot(); return exp ? all?.find(val => sameRuntimeScope(exp, val.scope)) : undefined; };
  effect(() => {
    const expected = scope(), requestedRevision = revision();
    if (!expected) return;
    const operation = runtime ? runtime.captureHostOperation() : captureHostOperation();
    if (!operation.current() || !sameRuntimeScope(operation.scope, expected)) return;
    untracked(() => {
      void read.load(async current => {
        const valid = () => current() && operation.current() && revision() === requestedRevision;
        if (!valid()) return false;
        const data = record(await retrySpeechSettingsRead(() => operation.request('/api/voice/settings'), valid));
        if (!valid()) return false;
        const cached = snapshot()?.find(val => sameRuntimeScope(val.scope, expected));
        const p = data.sttProvider, dictation = typeof data.dictationEnabled === 'boolean' && isValidSttProvider(p) ? (data.dictationEnabled ? p : null) : undefined;
        let playback: SpeechSettings | undefined;
        try { playback = speechSettings({ visible: data.showMessageTTSButtons, provider: data.voiceProvider, mode: data.ttsInputMode, rate: data.speechRate }); }
        catch { /* Dictation can still use its independently confirmed settings. */ }
        // A valid HTTP 200 payload with no configured dictation/playback still confirms this lease
        // was read; returning true lets SWR avoid refetching on every session switch until invalidated.
        if (dictation === undefined && !playback) return true;
        const prevPb = cached?.playback;
        if (playback && prevPb?.visible === playback.visible && prevPb.provider === playback.provider && prevPb.mode === playback.mode && prevPb.rate === playback.rate) playback = prevPb;
        const pluginProviderMeta = dictation && isPluginSttProvider(dictation)
          ? parseAsrProviders(data.sttProviders).find(item => item.id === dictation)
          : undefined;
        const dictationConfigured =
          dictation === undefined
            ? cached?.dictationConfigured
            : !dictation
              ? undefined
              : dictation === 'volcengine'
                ? (typeof data.configured === 'boolean' ? data.configured : undefined)
                : dictation === 'openai-compatible'
                  ? (typeof data.sttServerUrl === 'string' ? data.sttServerUrl.trim().length > 0 : undefined)
                  : isPluginSttProvider(dictation)
                    ? (pluginProviderMeta ? pluginProviderMeta.available && pluginProviderMeta.configured : true)
                    : true;
        const playbackConfigured = playback
          ? playback.provider === 'volcengine'
            ? (typeof data.configured === 'boolean' ? data.configured : undefined)
            : playback.provider === 'openai-compatible'
              ? (typeof data.openaiCompatibleUrl === 'string' ? data.openaiCompatibleUrl.trim().length > 0 : undefined)
              : playback.provider === 'openai'
                ? (data.openaiApiKeyConfigured === true ? true : undefined)
                : true
          : cached?.playbackConfigured;
        const next: VoiceSettings = {
          scope: expected,
          dictation: dictation === undefined ? cached?.dictation : dictation,
          dictationConfigured,
          playback: playback ?? prevPb,
          playbackConfigured,
        };
        if (
          !cached ||
          cached.dictation !== next.dictation ||
          cached.dictationConfigured !== next.dictationConfigured ||
          cached.playback !== next.playback ||
          cached.playbackConfigured !== next.playbackConfigured
        ) {
          snapshot.set([next, ...(snapshot() ?? []).filter(val => val.scope.hostID !== expected.hostID)]);
        }
        return true;
      }, false, expected).catch(() => {});
    });
  });
  return currentSnapshot;
}
