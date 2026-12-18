import {
  parseAsrProviders,
  parseSpeechSettings,
  speechSecretFields,
  type AsrProviderInfo,
  type SpeechSettings,
} from '../ui/src/lib/voice/speechSettings';
import { settingsBasicFields } from './settings-basics-core';
import { settingsObject, type SettingsRequest } from './settings-protocol';
import type { VoiceTestConfirmation, VoiceTestKind } from './settings-voice-test-core';

type Draft = Record<string, unknown>;
type Pending = { patch: Draft; edits: Record<string, number>; revision: number; acknowledged: boolean };
type Lane = { send: SettingsRequest; current: () => boolean };
export type SettingsVoiceConfirmationState = {
  data: Draft;
  changes: Draft;
  draftRevision: number;
  ready: boolean;
  sttProviders?: readonly AsrProviderInfo[];
};
const path = '/api/voice/settings', fields = settingsBasicFields('voice');
const configured = (key: string) => key === 'apiKey' ? 'configured' : `${key}Configured`;
// Public responses never supply editable credentials. Reject pasted mask/help text,
// too; an explicit empty string remains the deliberate clear-credential operation.
const placeholder = (value: string) => /^(?:[*•●·…]+|(?:sk-)?[*•●·…]+(?:.{0,4})?|<[^>]+>|\[[^\]]+\]|(?:your|enter|replace)[ _-].*(?:key|token).*)$/i.test(value.trim());

/** Production Voice editor owner: write once, then reconcile through a complete GET.
 * A public configured flag cannot prove an uncertain credential replacement. Such
 * an unknown write stays blocked instead of certifying or replaying the secret. */
export function createSettingsVoiceConfirmation(input: {
  send: SettingsRequest; current: () => boolean; active: () => boolean;
  changed: (state: SettingsVoiceConfirmationState) => void; invalidField?: (key: string) => string;
  onConfirmed?: (raw: Record<string, unknown>) => void;
}) {
  let state: SettingsVoiceConfirmationState = { data: {}, changes: {}, draftRevision: 0, ready: false };
  let edits: Record<string, number> = {}, pending: Pending | null = null, busy: object | null = null, disposed = false, readSequence = 0, active = false, generation = 0;
  let lane: Lane | null = { send: input.send, current: input.current };
  const current = (captured = lane) => !!captured && captured === lane && !disposed && active && captured.current() && input.active();
  const fail = (code: string): never => { throw new Error(code); };
  const read = async (captured: Lane) => {
    const seq = ++readSequence;
    const raw = settingsObject(await captured.send(path));
    const full = parseSpeechSettings(raw);
    const sttProviders = parseAsrProviders(raw.sttProviders);
    return current(captured) && seq === readSequence ? { raw, full, sttProviders } : null;
  };
  const apply = (full: SpeechSettings, confirmed: Pending | null, sttProviders?: readonly AsrProviderInfo[]) => {
    const changes = { ...state.changes }, data: Draft = {};
    for (const f of fields) data[f.key] = speechSecretFields.has(f.key) ? '' : full[f.key as keyof SpeechSettings];
    if (confirmed) for (const k of Object.keys(confirmed.patch)) if (edits[k] === confirmed.edits[k]) delete changes[k];
    // Newer input wins even if it happens to equal a previous submitted value.
    Object.assign(data, changes);
    state = { ...state, data, changes, ready: true, ...(sttProviders ? { sttProviders } : {}) }; input.changed(state);
  };
  const snapshotPatch = (): Draft => {
    const patch = { ...state.changes };
    for (const f of fields) if (f.key in patch) {
      if (f.kind === 'secret') { if (typeof patch[f.key] !== 'string' || placeholder(patch[f.key] as string)) fail('voice-secret-placeholder'); }
      else if (f.kind === 'number') {
        const v = Number(patch[f.key]);
        if (patch[f.key] === '' || !Number.isFinite(v) || v < (f.min ?? 0) || v > (f.max ?? Infinity)) fail(input.invalidField?.(f.key) ?? 'voice-number-invalid');
        patch[f.key] = f.max ? Math.round(v) : v;
      }
    }
    return patch;
  };
  const matches = (full: SpeechSettings, tx: Pending) => Object.entries(tx.patch).every(([k, v]) =>
    speechSecretFields.has(k) ? tx.acknowledged && full[configured(k) as keyof SpeechSettings] === !!String(v).trim() : full[k as keyof SpeechSettings] === (typeof v === 'string' ? v.trim() : v));

  return {
    snapshot: () => state,
    replaceLane(next: Lane | null) { if (!disposed && lane !== next) { lane = next; generation++; readSequence++; busy = null; } },
    activate(value: boolean) { if (active !== value) { active = value; generation++; readSequence++; } },
    update(key: string, value: unknown) {
      if (!current() || !fields.some(f => f.key === key)) return;
      const rev = state.draftRevision + 1; edits[key] = rev;
      state = { ...state, data: { ...state.data, [key]: value }, changes: { ...state.changes, [key]: value }, draftRevision: rev }; input.changed(state);
    },
    async load() {
      const captured = lane; if (!captured || !current(captured) || busy) return;
      const flight = {}; busy = flight;
      try { const loaded = await read(captured); if (loaded) apply(loaded.full, null, loaded.sttProviders); } finally { if (busy === flight) busy = null; }
    },
    async confirm(_kind: VoiceTestKind): Promise<VoiceTestConfirmation | null> {
      const captured = lane; if (!captured || !current(captured) || busy || !state.ready) return null;
      const flight = {}, rev = state.draftRevision, turn = generation; busy = flight;
      try {
        if (!pending) {
          const patch = snapshotPatch();
          if (Object.keys(patch).length) {
            const tx: Pending = { patch, edits: { ...edits }, revision: rev, acknowledged: false }; pending = tx;
            let response: unknown;
            try { response = await captured.send(path, 'PUT', patch); }
            catch (error) {
              // This Host's 400 is an explicit validation rejection. Do not
              // generalize to every 4xx (e.g. a timeout may hide a commit).
              // Other failures retain the journal and only enter the GET lane.
              if ((error as { status?: number } | null)?.status === 400 && current(captured) && pending === tx) pending = null;
              throw error;
            }
            // The real Host PUT returns the full public settings object. Do not
            // treat {}, null, or a success-shaped placeholder as a save receipt.
            const ack = parseSpeechSettings(settingsObject(response));
            tx.acknowledged = true;
            if (!matches(ack, tx)) fail('voice-save-unconfirmed');
            if (!current(captured) || turn !== generation) return null;
          }
        }
        const tx = pending, loaded = await read(captured);
        if (!loaded || turn !== generation) return null;
        const { raw, full, sttProviders } = loaded;
        if (tx && !matches(full, tx)) fail('voice-save-unconfirmed');
        apply(full, tx, sttProviders); pending = null;
        input.onConfirmed?.(raw);
        return rev !== state.draftRevision || tx && tx.revision !== state.draftRevision || Object.keys(state.changes).length ? null : { settings: full, draftRevision: state.draftRevision };
      } finally { if (busy === flight) busy = null; }
    },
    dispose() { disposed = true; readSequence++; pending = null; edits = {}; state = { ...state, data: {}, changes: {} }; },
  };
}
