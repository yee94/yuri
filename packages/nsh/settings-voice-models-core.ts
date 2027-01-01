import { errMsg, record, text } from './model';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { createSettingsLaneOwner, type SettingsRequestLane } from './settings-protocol';
import type { RuntimeScope } from './runtime-scope';

export const voiceLocalModels: readonly { id: string; kind: 'stt' | 'tts'; label?: I18nKey; badge?: I18nKey; name?: string; sizeMB: number; accuracy?: number; speed?: number }[] = [
  { id: 'parakeet-tdt-0.6b-v2-int8', kind: 'stt', label: 'settings.voice.page.stt.model.parakeetV2', badge: 'settings.voice.page.stt.badge.bestForEnglish', sizeMB: 460, accuracy: 5, speed: 5 },
  { id: 'parakeet-tdt-0.6b-v3-int8', kind: 'stt', label: 'settings.voice.page.stt.model.parakeetV3', badge: 'settings.voice.page.stt.badge.bestForMultilingual', sizeMB: 465, accuracy: 5, speed: 4 },
  { id: 'whisper-base-int8', kind: 'stt', label: 'settings.voice.page.stt.model.whisperBase', sizeMB: 200, accuracy: 3, speed: 3 },
  { id: 'whisper-tiny-int8', kind: 'stt', label: 'settings.voice.page.stt.model.whisperTiny', sizeMB: 115, accuracy: 2, speed: 4 },
  { id: 'kokoro-en-v0_19', kind: 'tts', name: 'Kokoro', sizeMB: 305 },
];
export type VoiceModelStatus = { id: string; installed: boolean; downloading: boolean; downloadProgress: number | null; downloadError: string | null };

type ModelUpdate = (scope: RuntimeScope, models: readonly VoiceModelStatus[]) => void;
const observers = new Set<ModelUpdate>();
export function observeModelDownloads(observer: ModelUpdate) {
  observers.add(observer);
  return () => { observers.delete(observer); };
}
export function publishModelDownloads(scope: RuntimeScope, models: readonly VoiceModelStatus[]) {
  for (const observer of observers) observer(scope, models);
}

export function voiceModelSnapshot(value: unknown): VoiceModelStatus[] {
  const body = record(value);
  if (body.provider !== 'local' || !Array.isArray(body.models) || !Array.isArray(body.ttsModels) || body.ok === false || body.failed === true) throw new Error('voice-model-invalid-status');
  const seen = new Set<string>();
  return [...body.models, ...body.ttsModels].map(entry => {
    const row = record(entry), id = text(row.id);
    if (!id || seen.has(id) || typeof row.installed !== 'boolean' || typeof row.downloading !== 'boolean'
      || row.downloadProgress !== null && (typeof row.downloadProgress !== 'number' || !Number.isFinite(row.downloadProgress) || row.downloadProgress < 0 || row.downloadProgress > 100)
      || row.downloadError !== null && typeof row.downloadError !== 'string') throw new Error('voice-model-invalid-state');
    seen.add(id);
    return { id, installed: row.installed, downloading: row.downloading, downloadProgress: row.downloadProgress as number | null, downloadError: row.downloadError as string | null };
  });
}

/** Host owns downloads, including while this page is hidden. No optimistic install. */
export function createVoiceModelManager(options: {
  send: (path: string, method?: string) => Promise<unknown>; current: () => boolean; changed: () => void;
  scope?: () => RuntimeScope | null;
  schedule?: (work: () => void, delay: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
}) {
  const transport = createSettingsLaneOwner(options.send, options.current);
  const receipts = new Map<string, { method: 'POST' | 'DELETE'; acknowledged: boolean }>();
  const schedule = options.schedule ?? setTimeout, cancel = options.cancel ?? clearTimeout;
  let models: VoiceModelStatus[] = [], error = '', loading = false, active = false, alive = true, generation = 0;
  let pending: string | null = null, operationError: { id: string; message: string } | null = null, timer: ReturnType<typeof setTimeout> | undefined, reading: Promise<void> | undefined;
  const valid = (ticket: number, lane: SettingsRequestLane) => alive && active && lane.current() && ticket === generation;
  const notify = () => { if (alive && transport.capture()?.current()) options.changed(); };
  const stopTimer = () => { if (timer !== undefined) cancel(timer); timer = undefined; };
  const resetTransient = () => { generation++; stopTimer(); reading = undefined; loading = false; pending = null; };
  function poll() {
    stopTimer();
    const lane = transport.capture();
    if (!alive || !active || !lane?.current() || error || !models.some(m => m.downloading)) return;
    const ticket = generation;
    timer = schedule(() => { if (valid(ticket, lane)) { timer = undefined; void refresh(); } }, 2000);
  }
  async function refresh(): Promise<void> {
    const lane = transport.capture();
    if (!alive || !active || !lane?.current()) return;
    if (reading) return reading;
    const ticket = generation; loading = true; error = ''; stopTimer(); notify();
    const flight = (async () => {
      try {
        const next = voiceModelSnapshot(await lane.request('/api/dictation/status?provider=local'));
        if (valid(ticket, lane)) {
          models = next;
          const scope = options.scope?.();
          if (scope) publishModelDownloads(scope, models);
          for (const [id, r] of receipts) {
            const st = next.find(m => m.id === id);
            if (st && (r.method === 'POST' ? st.installed || st.downloading || !!st.downloadError : !st.installed && !st.downloading)) receipts.delete(id);
          }
        }
      } catch (cause) { if (valid(ticket, lane)) error = errMsg(cause); }
      finally { if (valid(ticket, lane)) { loading = false; notify(); poll(); } }
    })();
    reading = flight;
    try { await flight; } finally { if (reading === flight) reading = undefined; }
  }
  async function mutate(id: string, method: 'POST' | 'DELETE') {
    const lane = transport.capture();
    if (!alive || !active || !lane?.current() || pending || loading || error || !voiceLocalModels.some(m => m.id === id)) return;
    if (receipts.has(id)) { await refresh(); return; }
    const model = models.find(m => m.id === id);
    if (!model || model.downloading || method === 'DELETE' && !model.installed || method === 'POST' && model.installed) return;
    const ticket = generation, receipt = { method, acknowledged: false };
    pending = id; operationError = null; stopTimer(); notify(); receipts.set(id, receipt);
    try {
      const result = record(await lane.request(`/api/dictation/models/${encodeURIComponent(id)}${method === 'POST' ? '/download' : ''}`, method));
      if (!valid(ticket, lane)) return;
      if (result.ok !== true) { if (result.ok === false) receipts.delete(id); throw new Error(text(result.error) || 'voice-model-request-failed'); }
      receipt.acknowledged = true;
    } catch (cause) { if (valid(ticket, lane)) operationError = { id, message: errMsg(cause) }; }
    finally { if (valid(ticket, lane)) { pending = null; notify(); await refresh(); } }
  }
  return {
    snapshot: () => ({ models, error, loading, pending, operationError }), refresh, mutate,
    activate(value: boolean) { if (!alive || active === value) return; active = value; resetTransient(); if (value) void refresh(); notify(); },
    dispose() { alive = false; generation++; active = false; stopTimer(); },
    captureLane: transport.capture,
    replaceLane(next: SettingsRequestLane | null) { transport.replaceLane(next); active = false; resetTransient(); notify(); },
  };
}
