import { isPluginSttProvider } from '../ui/src/lib/voice/speechSettings';
import { ASR_RETRY_DELAYS_MS, hasDirectAsrRuntime, startDirectAsrSession, waitAsrRetry } from './asr-direct-runner';
import type { VoiceTestAsrAdapter, VoiceTestAsrSession } from './settings-voice-test-core';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';

type Provider = VoiceTestAsrSession['provider'];
type Input = {
  expectedHost: RuntimeScope | null;
  remoteTarget?: import('./runtime-scope').RemoteRuntimeTarget;
  call: (name: string, input: Record<string, unknown>) => Promise<unknown>;
  on: (name: string, callback: (value: unknown) => void) => () => void;
  /** Actual page/Host-generation fence, not provider configuration or draft state. */
  current: () => boolean;
  /** Controller owner should close the tester when native cancels on interruption/limit. */
  invalidated?: () => void; level?: (value: number) => void; streaming?: boolean;
};
type Capture = { owner: string; revision: number; provider: Provider; partial: (text: string) => void; cancelled: boolean; invalidated: boolean; finishing: Promise<{ text: string }> | null; direct?: VoiceTestAsrSession; directPending?: boolean };
const builtinCapabilityProviders: readonly string[] = ['local', 'openai-compatible', 'volcengine', 'plugin:*'];
const isValidCapabilityProvider = (value: unknown): value is string =>
  typeof value === 'string' && (builtinCapabilityProviders.includes(value) || isPluginSttProvider(value));
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Explicit capability discovery: do not install this adapter from an optimistic
 * provider guess. The controller still owns save + authoritative readback and its
 * draftRevision fence. Only expected provider / owner / monotonic revision and
 * the owner's captured opaque Host scope cross JS. */
export async function createSettingsVoiceRecognitionAdapter(input: Input): Promise<VoiceTestAsrAdapter & { dispose: () => Promise<void> }> {
  const expectedHost = runtimeScopeFrom(input.expectedHost);
  const capabilities = object(await input.call('voiceRecognition.capabilities', {}));
  const available = capabilities?.providers;
  if (!Array.isArray(available) || available.some(v => !isValidCapabilityProvider(v)) || new Set(available).size !== available.length || capabilities?.maximumSeconds !== 60 || capabilities.maximumBytes !== 1_920_000) {
    throw new Error('voice-recognition-invalid-capabilities');
  }
  const supportsPluginWildcard = available.includes('plugin:*') || capabilities.pluginProviders === true;
  const directSupported = await hasDirectAsrRuntime(input.call);
  let disposed = false, capture: Capture | null = null;
  const current = (v: Capture) => !disposed && capture === v && !v.cancelled && !v.invalidated && input.current();
  const cancel = async (v: Capture) => {
    v.cancelled = true;
    if (v.direct) {
      await v.direct.cancel();
      if (capture === v) capture = null;
      return;
    }
    if (v.directPending) {
      if (capture === v) capture = null;
      return;
    }
    // Retry is allowed after transport/bridge cleanup failure. Do not clear the
    // captured lease until native has confirmed cleanup.
    await input.call('voiceRecognition.cancel', { owner: v.owner, revision: v.revision });
    if (capture === v) capture = null;
  };
  const subscriptions = ['voiceRecognition.partial', 'voiceRecognition.invalidated', ...(input.level ? ['voiceRecognition.level'] : [])].map(name => input.on(name, raw => {
    const v = object(raw), active = capture;
    if (!v || !active || v.owner !== active.owner || v.revision !== active.revision) return;
    if (name === 'voiceRecognition.invalidated') { active.invalidated = true; input.invalidated?.(); return; }
    if (!current(active)) return;
    if (name === 'voiceRecognition.level') { if (typeof v.level === 'number' && v.level >= 0 && v.level <= 1) input.level?.(v.level); }
    else if (typeof v.text === 'string' && v.text.length <= 65536) active.partial(v.text);
  }));
  const adapter: VoiceTestAsrAdapter & { dispose: () => Promise<void> } = {
    supports: provider => !disposed && !!expectedHost && (available.includes(provider) || (isPluginSttProvider(provider) && (directSupported || supportsPluginWildcard))),
    async cancelStart({ owner, revision }) { if (capture?.owner === owner && capture.revision === revision) await cancel(capture); },
    async start({ owner, revision, provider, partial }) {
      if (!expectedHost) throw new Error('scope_required');
      if (disposed || !input.current() || !adapter.supports(provider) || capture || !owner || owner.length > 128 || !Number.isSafeInteger(revision) || revision <= 0) throw new Error('voice-recognition-invalid-start');
      const active: Capture = { owner, revision, provider, partial, cancelled: false, invalidated: false, finishing: null };
      capture = active;
      if (isPluginSttProvider(provider) && (directSupported || input.streaming)) {
        if (!current(active)) {
          if (capture === active) capture = null;
          throw new Error('voice-recognition-stale-start');
        }
        active.directPending = true;
        try {
          const direct = await startDirectAsrSession({
            owner,
            revision,
            provider,
            expectedHost: input.remoteTarget ? { ...expectedHost, remoteTarget: input.remoteTarget } : expectedHost,
            call: input.call,
            on: input.on,
            current: () => current(active),
            partial,
            level: input.level,
            invalidated: () => {
              active.invalidated = true;
              input.invalidated?.();
            },
          });
          active.directPending = false;
          if (!current(active)) {
            await direct.cancel();
            if (capture === active) capture = null;
            throw new Error('voice-recognition-stale-start');
          }
          active.direct = direct;
          return {
            provider,
            cancel: () => cancel(active),
            finish: () => {
              if (!current(active)) return Promise.reject(new Error('voice-recognition-stale-session'));
              return direct.finish().then((res) => {
                if (capture === active) capture = null;
                return res;
              });
            },
          };
        } catch (error) {
          active.directPending = false;
          if (capture === active) capture = null;
          throw error;
        }
      }
      try {
        const res = object(await input.call('voiceRecognition.start', { owner, revision, provider, expectedHost, ...(input.remoteTarget ? { remoteTarget: input.remoteTarget } : {}), ...(input.streaming && capabilities.streaming === true ? { streaming: true } : {}) }));
        if (!current(active) || res?.provider !== provider || res.owner !== owner || res.revision !== revision) throw new Error('voice-recognition-stale-start');
      } catch (error) { await cancel(active); throw error; }
      return {
        provider, cancel: () => cancel(active),
        finish() {
          if (!current(active)) return Promise.reject(new Error('voice-recognition-stale-session'));
          if (active.finishing) return active.finishing;
          const pending = (async () => {
            for (let attempt = 0; ; attempt += 1) {
              try {
                const res = object(await input.call('voiceRecognition.finish', { owner, revision }));
                if (!current(active)) throw new Error('voice-recognition-stale-result');
                if (typeof res?.text !== 'string' || res.text.length > 65536) throw new Error('voice-recognition-invalid-transcript');
                return { text: res.text };
              } catch (error) {
                if (!current(active)) throw new Error('voice-recognition-stale-result');
                if (attempt >= ASR_RETRY_DELAYS_MS.length) throw error;
              }
              await waitAsrRetry(attempt);
              if (!current(active)) throw new Error('voice-recognition-stale-result');
            }
          })();
          active.finishing = pending;
          // A retry calls native finish on the same audio lease. No hidden capture.
          void pending.finally(() => { if (active.finishing === pending) active.finishing = null; }).catch(() => {});
          return pending;
        },
      };
    },
    async dispose() { disposed = true; subscriptions.forEach(stop => stop()); if (capture) await cancel(capture); },
  };
  return adapter;
}
