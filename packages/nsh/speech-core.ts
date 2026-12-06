import { sanitizeForTTS } from '../ui/src/lib/voice/summarize';
import { splitSpeechText } from '../ui/src/lib/voice/speech-segments';
import { createSpeechTimeline, type SpeechCue } from '../ui/src/lib/voice/speech-timeline';

export type SpeechSettings = { visible: boolean; provider: string; mode: string };
export type SpeechState = { status: 'unloaded' | 'loading-settings' | 'idle' | 'loading' | 'playing' | 'error'; messageID?: string; settings?: SpeechSettings; failed?: boolean; cancelled?: boolean };
export type SpeechPlaybackResult = 'completed' | 'cancelled' | 'unavailable' | 'failed';
export type SpeechOperationSource = 'manual' | 'auto-read' | 'lifecycle';
export type SpeechIntent = { kind: 'play' | 'stop' | 'invalidate' | 'dispose'; source: SpeechOperationSource };
export type SpeechPassage = { source: string; start: number; end: number };
type Checkpoint = { id: string; text: string; chunks: string[]; index: number; offset: number; mediaOffset: number; trackable: boolean };
export const normalizeSpeechText = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '').replace(/./gu, character => character.toLowerCase());
export function nativeSpokenText(markdown: string) {
  return sanitizeForTTS(markdown
    .replace(/^[ \t]*~~~[^\n]*\n[\s\S]*?^[ \t]*~~~[ \t]*$/gm, '')
    .replace(/(?<!!)\[([^\]\n]+)\]\((?:\\.|[^()\\]|\([^()]*\))*\)/g, '$1')
    .replace(/&(?:amp|nbsp|lt|gt|quot|apos);/g, ' ')
    .replace(/&#(x[\da-f]{1,6}|\d{1,7});/gi, (_entity, value: string) => {
      const hexadecimal = value[0].toLowerCase() === 'x';
      const point = hexadecimal ? Number.parseInt(value.slice(1), 16) : Number(value);
      return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : ' ';
    })
    .replace(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, ''), true);
}
const providers = ['browser', 'local', 'say', 'openai', 'openai-compatible', 'volcengine'];
export function speechSettings(value: unknown): SpeechSettings {
  const v = value as Partial<SpeechSettings> | null;
  if (!v || typeof v.visible !== 'boolean' || !providers.includes(v.provider!) || !['final', 'sanitized', 'raw', 'summarized'].includes(v.mode!)) throw new Error('Invalid speech settings');
  return { visible: v.visible, provider: v.provider!, mode: v.mode! };
}
export async function retrySpeechSettingsRead<T>(read: () => Promise<T>, current: () => boolean): Promise<T> {
  try { return await read(); }
  catch (failure) {
    if (!current()) throw failure;
    await new Promise<void>(resolve => setTimeout(resolve, 400));
    if (!current()) throw failure;
    return read();
  }
}
/**
 * A prepare another owner took over, a Host retirement cancelled or the background ended: the native
 * bridge reports it as `cancelled` (Android `SpeechFailure`, iOS `SpeechFailure.cancelled`). It is a
 * lost race, not a voice failure the user can act on, so presentation must not claim one.
 */
export function isSpeechCancellation(failure: unknown) {
  return (failure as { message?: unknown } | null | undefined)?.message === 'cancelled';
}
/** One page owner, no per-row IO. A checkpoint resumes at the interrupted segment. */
export function createSpeechController(input: {
  owner: string;
  current: () => boolean;
  call: (name: string, data: Record<string, unknown>) => Promise<unknown>;
  changed: (state: SpeechState) => void;
  playbackFailed?: (source: SpeechOperationSource) => void;
  passage?: (value: SpeechPassage | null) => void;
  summarize?: (text: string) => Promise<string | null>;
}) {
  let state: SpeechState = { status: 'unloaded' }, disposed = false, generation = 0, revision = 0;
  let preparing: Promise<void> | undefined, checkpoint: Checkpoint | undefined;
  let preparation = 0;
  let audible: { revision: number; valid: () => boolean; passage: SpeechPassage | null;
    timed?: { timeline: ReturnType<typeof createSpeechTimeline>; source: string; trackable: boolean; progress: Checkpoint; base: number; cue?: SpeechCue; lastCueStart: number; position?: number } } | undefined;
  let awakeRevision = 0, awakeGeneration = 0, awakeRequested = false;
  const listeners = new Set<(intent: SpeechIntent) => void>();
  const notify = (kind: SpeechIntent['kind'], source: SpeechOperationSource) => listeners.forEach(listener => listener({ kind, source }));
  const current = () => !disposed && input.current();
  const set = (next: SpeechState) => { state = next; if (!disposed) input.changed(next); };
  const call = (name: string, extra: Record<string, unknown> = {}) => input.call(`speech.${name}`, { owner: input.owner, ...extra });
  const clearPassage = () => { audible = undefined; input.passage?.(null); };
  async function prepare() {
    if (!current() || state.settings) return;
    if (preparing) return preparing;
    const ticket = ++preparation;
    set({ status: 'loading-settings' });
    preparing = (async () => {
      try {
        const settings = speechSettings(await call('prepare'));
        if (current() && ticket === preparation) set({ status: 'idle', settings });
      } catch (failure) {
        if (current() && ticket === preparation) set({ status: 'error', failed: true, ...(isSpeechCancellation(failure) ? { cancelled: true } : {}) });
      } finally { if (ticket === preparation) preparing = undefined; }
    })();
    return preparing;
  }
  async function halt(onFailure?: () => void) {
    generation++;
    clearPassage();
    const next = ++revision;
    set({ ...state, status: state.settings ? 'idle' : 'unloaded', failed: false });
    try { await call('stop', { revision: next }); }
    catch (failure) {
      if (current() && next === revision && !isSpeechCancellation(failure)) {
        set({ ...state, status: 'error', failed: true });
        onFailure?.();
      }
      throw failure;
    }
  }
  async function stop(source: SpeechOperationSource = 'manual') {
    notify('stop', source);
    await halt(() => input.playbackFailed?.(source));
  }
  /** Same page owner, independent of audio revisions; false means no screen assertion was acquired. */
  async function awake(enabled: boolean): Promise<boolean> {
    if (disposed) return false;
    const ticket = ++awakeGeneration;
    if (enabled) {
      if (!current()) throw new Error('Speech owner is inactive');
      await prepare();
      if (!current() || ticket !== awakeGeneration) return false;
      if (!state.settings) throw new Error('Speech settings are unavailable');
    } else if (!awakeRequested) return false;
    awakeRequested = enabled;
    const response = await call('awake', { revision: ++awakeRevision, enabled });
    if (disposed || ticket !== awakeGeneration) return false;
    const result = response as { supported?: unknown; enabled?: unknown } | null;
    if (!result || typeof result.supported !== 'boolean' || typeof result.enabled !== 'boolean'
        || (result.enabled && (!enabled || !result.supported)) || (enabled && result.supported && !result.enabled)) throw new Error('Invalid speech awake response');
    return result.enabled;
  }
  async function play(id: string, text: string, restart = false, source: SpeechOperationSource = 'manual', targetCurrent = () => true): Promise<SpeechPlaybackResult> {
    if (!current() || !targetCurrent()) return 'cancelled';
    notify('play', source);
    const request = generation + 1;
    const valid = () => current() && request === generation && targetCurrent();
    const fail = () => {
      set({ settings: state.settings, status: 'error', messageID: id, failed: true });
      input.playbackFailed?.(source);
      return 'failed' as const;
    };
    try { await halt(); }
    catch (failure) { return valid() && !isSpeechCancellation(failure) ? fail() : 'cancelled'; }
    if (!valid()) return 'cancelled';
    await prepare();
    const settings = state.settings;
    if (!valid()) return 'cancelled';
    if (!settings) return state.cancelled ? 'cancelled' : state.failed ? fail() : 'unavailable';
    if (!settings.visible && source !== 'auto-read') return 'unavailable';
    set({ settings, status: 'loading', messageID: id });
    try {
      if (restart || checkpoint?.id !== id || checkpoint.text !== text) {
        let source = text;
        if (settings.mode === 'summarized' && text.length >= 600) {
          // Same explicit fallback as Web: model failure uses the cleaned original.
          try { source = await input.summarize?.(text) || text; } catch { source = text; }
          if (!valid()) return 'cancelled';
        }
        const spoken = nativeSpokenText(source);
        if (settings.provider === 'volcengine' && spoken.length > 10_000) throw new Error('Speech text limit exceeded');
        const chunks = settings.provider === 'volcengine' && spoken ? [spoken] : splitSpeechText(spoken);
        checkpoint = { id, text, chunks, index: 0, offset: 0, mediaOffset: 0, trackable: source === text };
      }
      const progress = checkpoint!;
      while (valid() && progress.index < progress.chunks.length) {
        set({ settings, status: 'loading', messageID: id });
        const segmentRevision = ++revision;
        const chunk = progress.chunks[progress.index];
        const end = progress.offset + normalizeSpeechText(chunk).length;
        const spoken = chunk.slice(progress.mediaOffset);
        const timed = settings.provider === 'volcengine' ? { timeline: createSpeechTimeline(spoken), source: progress.text,
          trackable: progress.trackable, progress, base: progress.mediaOffset, lastCueStart: -1 } : undefined;
        audible = { revision: segmentRevision, valid, timed, passage: !timed && progress.trackable ? { source: progress.text, start: progress.offset, end } : null };
        await call('segment', { revision: segmentRevision, text: spoken, source: source === 'auto-read' ? 'auto-read' : 'manual' });
        if (!valid()) return 'cancelled';
        clearPassage();
        progress.index++;
        progress.offset = end;
      }
      if (valid()) { checkpoint = undefined; set({ settings, status: 'idle' }); return 'completed'; }
      return 'cancelled';
    } catch (failure) {
      if (!valid()) return 'cancelled';
      clearPassage();
      if (!isSpeechCancellation(failure)) return fail();
      set({ settings, status: 'idle' });
      return 'cancelled';
    }
  }
  function syncTimedPassage(timed: NonNullable<NonNullable<typeof audible>['timed']>) {
    if (timed.position === undefined) return;
    const cue = timed.timeline.at(timed.position);
    // Align with WebView (pcm-stream.ts): keep the current highlight across brief pauses
    // between sentences and never let late subtitle frames move highlights backward.
    if (!cue || cue.start <= timed.lastCueStart) return;
    timed.lastCueStart = cue.start;
    timed.cue = cue;
    timed.progress.mediaOffset = timed.base + cue.start;
    if (timed.trackable) {
      const spoken = timed.progress.chunks[timed.progress.index];
      input.passage?.({ source: timed.source, start: normalizeSpeechText(spoken.slice(0, timed.base + cue.start)).length,
        end: normalizeSpeechText(spoken.slice(0, timed.base + cue.end)).length });
    }
  }
  function event(name: string, payload: unknown) {
    const value = payload as { owner?: unknown; revision?: unknown; subtitle?: unknown; subtitles?: unknown; position?: unknown } | null;
    if (!value || value.owner !== input.owner || disposed) return;
    if (name === 'speech.subtitle' && audible?.timed && value.revision === audible.revision && audible.valid()
        && (state.status === 'loading' || state.status === 'playing')) {
      const items = Array.isArray(value.subtitles) ? value.subtitles : value.subtitle !== undefined ? [value.subtitle] : [];
      for (const subtitle of items.slice(0, 1000)) {
        try { audible.timed.timeline.append(subtitle); } catch { /* A malformed cue does not stop audio. */ }
      }
      if (state.status === 'playing') syncTimedPassage(audible.timed);
    }
    if (name === 'speech.playing' && audible && value.revision === audible.revision && audible.valid() && state.status === 'loading') {
      if (audible.timed && Array.isArray(value.subtitles)) {
        for (const subtitle of value.subtitles.slice(0, 1000)) {
          try { audible.timed.timeline.append(subtitle); } catch { /* A malformed cue does not stop audio. */ }
        }
      }
      set({ ...state, status: 'playing' });
      input.passage?.(audible.passage);
    }
    if (name === 'speech.position' && audible?.timed && value.revision === audible.revision && audible.valid() && state.status === 'playing'
        && typeof value.position === 'number' && Number.isFinite(value.position) && value.position >= 0) {
      audible.timed.position = value.position;
      syncTimedPassage(audible.timed);
    }
    if (name === 'speech.invalidated') {
      notify('invalidate', 'lifecycle');
      clearPassage();
      awakeGeneration++; awakeRequested = false;
      generation++; preparation++; checkpoint = undefined; preparing = undefined;
      set({ status: 'unloaded' });
    }
  }
  return {
    state: () => state, prepare, play, stop, awake, event,
    subscribeIntent(listener: (intent: SpeechIntent) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    canResume: (id: string, text: string) => checkpoint?.id === id && checkpoint.text === text && checkpoint.index < checkpoint.chunks.length,
    async dispose() { if (disposed) return; notify('dispose', 'lifecycle'); disposed = true; clearPassage(); listeners.clear(); generation++; awakeGeneration++; awakeRequested = false; checkpoint = undefined; await call('release'); },
  };
}
