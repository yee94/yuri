import { parseSpeechSettings, type SpeechSettings } from '../ui/src/lib/voice/speechSettings';
import { speechSettings } from './speech-core';

export type VoiceTestKind = 'tts' | 'asr';
/** Returned only after the editor has saved AND successfully read back the Host. Never include a draft or secret. */
export type VoiceTestConfirmation = { settings: SpeechSettings; draftRevision: number };
export type VoiceTestError = 'save-failed' | 'changed' | 'not-configured' | 'playback-failed' | 'asr-failed' | 'cleanup-failed';
export type VoiceTestState = {
  tts: 'idle' | 'saving' | 'loading' | 'playing' | 'stopping' | 'failed'; ttsError: VoiceTestError | null;
  asr: 'closed' | 'saving' | 'idle' | 'starting' | 'recording' | 'processing' | 'finished' | 'failed' | 'unsupported';
  asrOpen: boolean; asrRevision: number; asrError: VoiceTestError | null; asrProvider: SpeechSettings['sttProvider'] | null;
  partial: string; transcript: string;
};
/** Native capture must use the current Host's configured STT, not NSH's system recognizer. */
export type VoiceTestAsrSession = {
  provider: SpeechSettings['sttProvider'];
  /** After a retryable failure, retry the same captured audio/provider, never begin a new recording implicitly. */
  finish: () => Promise<{ text: string }>;
  /** Must release capture/socket/replay audio even after a failed finish. */
  cancel: () => Promise<void>;
};
export type VoiceTestAsrAdapter = {
  supports: (provider: SpeechSettings['sttProvider']) => boolean;
  /** Cancels an in-flight start before a session exists. Must be idempotent and scoped to this owner/revision. */
  cancelStart: (input: { owner: string; revision: number }) => Promise<void>;
  /** `provider` is an expected identity check, NOT a provider override or credential. */
  start: (input: { owner: string; revision: number; provider: SpeechSettings['sttProvider']; partial: (text: string) => void }) => Promise<VoiceTestAsrSession>;
};
type Audio = { owner: string; revision: number; preparing: Promise<unknown> | null };
type Starting = { revision: number; promise: Promise<VoiceTestAsrSession>; cancelling?: Promise<boolean> };
const initial = (): VoiceTestState => ({ tts: 'idle', ttsError: null, asr: 'closed', asrOpen: false, asrRevision: 0, asrError: null, asrProvider: null, partial: '', transcript: '' });
const utf8Bytes = (v: string) => { let n = 0; for (const c of v) { const cp = c.codePointAt(0)!; n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4; } return n; };

/** Settings-only lifecycle. All audio still goes through the existing single Swift SpeechPlaybackBridge. */
export function createSettingsVoiceTestController(input: {
  owner: string; current: () => boolean; dirty: () => boolean; draftRevision: () => number;
  disabled: () => boolean; allowed: (kind: VoiceTestKind) => boolean;
  confirm: (kind: VoiceTestKind) => Promise<VoiceTestConfirmation | null>;
  call: (name: string, data: Record<string, unknown>) => Promise<unknown>;
  asr: VoiceTestAsrAdapter | null; previewText: (settings: SpeechSettings) => string; changed: (state: VoiceTestState) => void;
}) {
  let state = initial(), active = false, disposed = false, generation = 0, sequence = 0, dialogSequence = 0;
  let audio: Audio | null = null, session: VoiceTestAsrSession | null = null, starting: Starting | null = null;
  let finalResult: string | null = null, receipt: VoiceTestConfirmation | null = null, cleanup: Promise<boolean> = Promise.resolve(true);
  const retiredAudio = new Set<Audio>(), retiredSessions = new Set<VoiceTestAsrSession>(), retiredStarts = new Set<Starting>();

  const current = () => !disposed && active && input.current();
  const set = (change: Partial<VoiceTestState>) => { state = { ...state, ...change }; if (!disposed) input.changed(state); };
  const confirmed = (v: VoiceTestConfirmation) => !input.dirty() && v.draftRevision === input.draftRevision();
  const valid = (turn: number, v?: VoiceTestConfirmation) => turn === generation && current() && (!v || confirmed(v));
  const blocked = (kind: VoiceTestKind) => !current() || input.disabled() || !input.allowed(kind);
  const audioCall = (h: Audio, name: string, extra: Record<string, unknown> = {}) => input.call(`speech.${name}`, { owner: h.owner, ...extra });

  async function releaseAudio(handle: Audio) {
    let ok = true;
    const preparing = handle.preparing;
    try { await audioCall(handle, 'stop', { revision: ++handle.revision }); } catch { ok = false; }
    try { await audioCall(handle, 'release'); } catch { ok = false; }
    // Existing Swift releases only acquired owners. Retire a late prepare as well;
    // never allow an old prepare completion to become an orphaned page lease.
    if (preparing) {
      try { await preparing; } catch { /* A rejected prepare acquired no new lease. */ }
      try { await audioCall(handle, 'release'); } catch { ok = false; }
    }
    return ok;
  }

  function retire() {
    if (audio) retiredAudio.add(audio);
    if (session) retiredSessions.add(session);
    if (starting) retiredStarts.add(starting);
    audio = null; session = null; starting = null; receipt = null; finalResult = null;
    for (const pending of retiredStarts) pending.cancelling ??= (async () => {
      let ok = true, acquired: VoiceTestAsrSession | null = null;
      try { await input.asr!.cancelStart({ owner: input.owner, revision: pending.revision }); } catch { ok = false; }
      try { acquired = await pending.promise; } catch { /* A failed start acquired no session. */ }
      if (acquired) try { await acquired.cancel(); } catch { ok = false; retiredSessions.add(acquired); }
      return ok;
    })();
    return (cleanup = cleanup.then(async () => (await Promise.allSettled([
      ...[...retiredAudio].map(async h => { const ok = await releaseAudio(h); if (ok) retiredAudio.delete(h); return ok; }),
      ...[...retiredSessions].map(async h => { await h.cancel(); retiredSessions.delete(h); return true; }),
      ...[...retiredStarts].map(async h => { const ok = await h.cancelling; if (ok) retiredStarts.delete(h); else h.cancelling = undefined; return ok; }),
    ])).every(r => r.status === 'fulfilled' && r.value)));
  }

  async function prepare(kind: VoiceTestKind, before: Partial<VoiceTestState> | null, onDirty: Partial<VoiceTestState>, saving: Partial<VoiceTestState>) {
    const turn = ++generation;
    if (before) set(before);
    const clean = await retire();
    if (!valid(turn)) return null;
    if (!clean) { set(onDirty); return null; }
    set(saving);
    let result: VoiceTestConfirmation | null;
    try { const v = await input.confirm(kind); result = v ? { settings: parseSpeechSettings(v.settings), draftRevision: v.draftRevision } : null; }
    catch { result = null; }
    if (!valid(turn)) return null;
    const err: VoiceTestError | null = !result ? 'save-failed' : !confirmed(result) ? 'changed'
      : (kind === 'tts' ? result.settings.voiceProvider : result.settings.sttProvider) === 'volcengine' && !result.settings.configured ? 'not-configured'
      : kind === 'tts' && result.settings.voiceProvider === 'openai-compatible' && !result.settings.openaiCompatibleUrl.trim() ? 'not-configured' : null;
    if (!result || err) { set(kind === 'tts' ? { tts: 'failed', ttsError: err ?? 'save-failed' } : { asr: 'failed', asrError: err ?? 'save-failed' }); return null; }
    receipt = result;
    return { turn, value: result };
  }

  async function stopPreview() {
    if (!audio && !['saving', 'loading', 'playing', 'stopping'].includes(state.tts)) return;
    const turn = ++generation;
    set({ tts: 'stopping', ttsError: null });
    const ok = await retire();
    if (turn === generation && !disposed) set({ tts: ok ? 'idle' : 'failed', ttsError: ok ? null : 'cleanup-failed' });
  }

  async function preview() {
    if (['saving', 'loading', 'playing', 'stopping'].includes(state.tts)) return stopPreview();
    if (blocked('tts')) return;
    const ready = await prepare('tts', { asrOpen: false, asr: 'closed', partial: '', transcript: '' }, { tts: 'failed', ttsError: 'cleanup-failed', asrError: 'cleanup-failed' }, { tts: 'saving', ttsError: null, asr: 'closed', asrOpen: false, asrError: null, partial: '', transcript: '' });
    if (!ready) return;
    const { turn, value } = ready, handle: Audio = { owner: `${input.owner}-${++sequence}`, revision: 0, preparing: null };
    audio = handle; set({ tts: 'loading' });
    try {
      handle.preparing = audioCall(handle, 'prepare');
      const prepared = speechSettings(await handle.preparing); handle.preparing = null;
      if (!valid(turn, value)) { if (audio === handle) { audio = null; await releaseAudio(handle); } return; }
      if (prepared.provider !== value.settings.voiceProvider) throw new Error('voice-test-provider-changed');
      const text = input.previewText(value.settings);
      if (!text.trim() || utf8Bytes(text) > 4096) throw new Error('voice-test-text-invalid');
      await audioCall(handle, 'segment', { revision: ++handle.revision, text, source: 'settings-preview' });
      if (valid(turn, value)) set({ tts: 'idle' });
    } catch { if (valid(turn)) set({ tts: 'failed', ttsError: 'playback-failed' }); }
    finally { if (audio === handle) { audio = null; const ok = await releaseAudio(handle); if (!ok) { retiredAudio.add(handle); if (valid(turn)) set({ tts: 'failed', ttsError: 'cleanup-failed' }); } } }
  }

  async function closeAsr(expectedRevision?: number) {
    if (expectedRevision !== undefined && expectedRevision !== state.asrRevision || !state.asrOpen && state.asr !== 'saving') return;
    const turn = ++generation;
    set({ asrOpen: false, asr: 'closed', asrError: null, partial: '', transcript: '', asrProvider: null });
    if (!(await retire()) && turn === generation && !disposed) set({ asrError: 'cleanup-failed' });
  }

  async function openAsr() {
    if (blocked('asr')) return;
    const ready = await prepare('asr', { asrRevision: ++dialogSequence, asrOpen: false }, { asr: 'failed', asrError: 'cleanup-failed' }, { tts: 'idle', ttsError: null, asr: 'saving', asrOpen: false, asrError: null, partial: '', transcript: '' });
    if (!ready) return;
    const provider = ready.value.settings.sttProvider;
    set({ asrOpen: true, asrProvider: provider, asr: input.asr?.supports(provider) ? 'idle' : 'unsupported' });
  }

  async function startAsr() {
    if (blocked('asr') || !state.asrOpen || ['saving', 'starting', 'recording', 'processing', 'unsupported'].includes(state.asr)) return;
    const ready = await prepare('asr', null, { asr: 'failed', asrError: 'cleanup-failed' }, { asr: 'saving', asrError: null, partial: '', transcript: '' });
    if (!ready) return;
    const { turn, value } = ready, provider = value.settings.sttProvider, adapter = input.asr;
    if (!adapter?.supports(provider)) { set({ asr: 'unsupported' }); return; }
    set({ asr: 'starting', asrProvider: provider });
    let acquisition: Starting | null = null;
    try {
      const revision = ++sequence;
      acquisition = { revision, promise: adapter.start({ owner: input.owner, revision, provider, partial: t => { if (valid(turn, value) && ['starting', 'recording', 'processing'].includes(state.asr) && typeof t === 'string') set({ partial: t }); } }) };
      starting = acquisition;
      const acquired = await acquisition.promise;
      if (!valid(turn, value)) { if (acquisition.cancelling) await acquisition.cancelling; else await acquired.cancel(); return; }
      if (acquired.provider !== provider) { retiredSessions.add(acquired); await acquired.cancel(); retiredSessions.delete(acquired); throw new Error('voice-test-provider-changed'); }
      session = acquired; set({ asr: 'recording' });
    } catch { if (valid(turn)) set({ asr: 'failed', asrError: 'asr-failed' }); }
    finally { if (starting === acquisition) starting = null; }
  }

  async function finishAsr() {
    if (blocked('asr') || !session || !receipt || !['recording', 'failed'].includes(state.asr)) return;
    if (!confirmed(receipt)) { await closeAsr(); set({ asrError: 'changed' }); return; }
    const turn = generation, captured = session, value = receipt;
    set({ asr: 'processing', asrError: null });
    try {
      const result = finalResult === null ? await captured.finish() : { text: finalResult };
      if (!valid(turn, value) || session !== captured) return;
      if (!result || typeof result.text !== 'string') throw new Error('voice-test-invalid-transcript');
      finalResult = result.text; await captured.cancel();
      if (!valid(turn, value) || session !== captured) return;
      session = null; finalResult = null; set({ asr: 'finished', transcript: result.text, partial: '' });
    } catch { if (valid(turn)) set({ asr: 'failed', asrError: finalResult === null ? 'asr-failed' : 'cleanup-failed' }); }
  }

  const retireWithFailure = (patch: Partial<VoiceTestState>) => { const turn = ++generation; set(patch); void retire().then(ok => { if (!ok && turn === generation && !disposed) set({ tts: 'failed', ttsError: 'cleanup-failed' }); }); };

  return {
    snapshot: () => state, preview, stopPreview, openAsr, closeAsr, startAsr, finishAsr,
    async retryAsr() { await (session ? finishAsr() : startAsr()); },
    activate(value: boolean) {
      active = value;
      const stale = !!receipt && !confirmed(receipt), hasWork = audio || session || starting || ['saving', 'loading', 'playing'].includes(state.tts) || state.asrOpen || state.asr === 'saving';
      if (hasWork && (!current() || stale || audio && !input.allowed('tts') || state.asrOpen && !input.allowed('asr'))) retireWithFailure({ ...initial(), ...(stale ? { ttsError: 'changed' as const, asrError: 'changed' as const } : {}) });
    },
    event(name: string, payload: unknown) {
      const v = payload as { owner?: unknown; revision?: unknown } | null;
      if (!audio || !v || v.owner !== audio.owner || !current()) return;
      if (name === 'speech.playing' && v.revision === audio.revision && receipt && confirmed(receipt)) set({ tts: 'playing' });
      if (name === 'speech.invalidated') retireWithFailure({ tts: 'idle', ttsError: null });
    },
    async dispose() { if (disposed) return; disposed = true; active = false; generation++; state = initial(); await retire(); },
  };
}
