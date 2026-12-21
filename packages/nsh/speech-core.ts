import { sanitizeForTTS } from '../ui/src/lib/voice/summarize';
import { splitSpeechText } from '../ui/src/lib/voice/speech-segments';
import { createSpeechTimeline, type SpeechCue } from '../ui/src/lib/voice/speech-timeline';

export type SpeechSettings = { visible: boolean; provider: string; mode: string; rate?: number };
export type SpeechStatus = 'unloaded' | 'loading-settings' | 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error';
export type SpeechState = {
  status: SpeechStatus;
  messageID?: string;
  settings?: SpeechSettings;
  failed?: boolean;
  cancelled?: boolean;
  position?: number;
  buffered?: number;
  duration?: number | null;
  rate?: number;
  nodeIndex?: number;
  nodeCount?: number;
  failedNodes?: number;
  retrying?: boolean;
};
export type SpeechPlaybackResult = 'completed' | 'cancelled' | 'unavailable' | 'failed';
export type SpeechOperationSource = 'manual' | 'auto-read' | 'lifecycle';
export type SpeechIntent = { kind: 'play' | 'stop' | 'invalidate' | 'dispose'; source: SpeechOperationSource };
export type SpeechPassage = { source: string; start: number; end: number };
export type SpeechPlayMeta = { title?: string; subtitle?: string; rate?: number };
type Checkpoint = { id: string; text: string; chunks: string[]; index: number; offset: number; mediaOffset: number; trackable: boolean };
const speechStalled = new Error('Speech playback stalled');
const speechStallInterval = 45_000;
const mediaStallInterval = 75_000;
const speechRetryLimit = 2;

export const TTS_SPEED_PRESETS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export function clampSpeechRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.min(2, Math.max(0.5, Math.round(rate * 100) / 100));
}

export function nextSpeechRate(current: number): number {
  const presets = [1, 1.25, 1.5, 1.75, 2, 0.75];
  const idx = presets.findIndex(v => Math.abs(v - current) < 0.01);
  return idx >= 0 ? presets[(idx + 1) % presets.length] : 1.25;
}

export function formatSpeechRate(rate: number): string {
  const clamped = clampSpeechRate(rate);
  if (Math.abs(clamped - Math.round(clamped)) < 0.001) return `${Math.round(clamped)}x`;
  return `${Number(clamped.toFixed(2))}x`;
}

export function formatMediaTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

const hasSpeakableSpeech = (value: string) => /[\p{L}\p{N}]/u.test(value);

/** Split spoken text into ordered semantic nodes (~250–380 chars) for native streaming + N+1 prefetch + failure isolation. */
export function splitSpeechMediaNodes(text: string, maxChars = 360, minChars = 120): string[] {
  const nodes: string[] = [];
  let rest = text.trim();
  const pushNode = (value: string) => {
    const part = value.trim();
    if (part && hasSpeakableSpeech(part)) nodes.push(part);
  };
  while (rest) {
    if (nodes.length >= 199) {
      pushNode(rest.slice(0, 4000));
      break;
    }
    const paragraphEnd = rest.indexOf('\n\n');
    if (paragraphEnd > 0 && paragraphEnd <= maxChars) {
      pushNode(rest.slice(0, paragraphEnd));
      rest = rest.slice(paragraphEnd + 2).trimStart();
      continue;
    }
    if (rest.length <= maxChars) {
      pushNode(rest);
      break;
    }
    const head = rest.slice(0, maxChars);
    const sentenceBoundaries = [...head.matchAll(/[。！？.!?；;\n](?:[”’"')\]]*)\s*/gu)];
    let boundary = sentenceBoundaries.reverse().find(m => m.index! >= minChars);
    if (!boundary) {
      const softBoundaries = [...head.matchAll(/[，,、：:]\s*|\s+/gu)];
      boundary = softBoundaries.reverse().find(m => m.index! >= minChars);
    }
    let end = boundary ? boundary.index! + boundary[0].length : maxChars;
    if (/[\uD800-\uDBFF]/u.test(rest[end - 1])) end -= 1;
    pushNode(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  return nodes;
}

export const normalizeSpeechText = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, '').replace(/./gu, c => c.toLowerCase());
export const nativeSpokenText = (markdown: string) => sanitizeForTTS(markdown
  .replace(/^[ \t]*~~~[^\n]*\n[\s\S]*?^[ \t]*~~~[ \t]*$/gm, '')
  .replace(/(?<!!)\[([^\]\n]+)\]\((?:\\.|[^()\\]|\([^()]*\))*\)/g, '$1')
  .replace(/&(?:amp|nbsp|lt|gt|quot|apos);/g, ' ')
  .replace(/&#(x[\da-f]{1,6}|\d{1,7});/gi, (_, v: string) => { const p = v[0].toLowerCase() === 'x' ? Number.parseInt(v.slice(1), 16) : Number(v); return p > 0 && p <= 0x10ffff && (p < 0xd800 || p > 0xdfff) ? String.fromCodePoint(p) : ' '; })
  .replace(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, ''), true);

const providers = ['browser', 'local', 'say', 'openai', 'openai-compatible', 'volcengine'];
export function speechSettings(value: unknown): SpeechSettings {
  const v = value as Partial<SpeechSettings> | null;
  if (!v || typeof v.visible !== 'boolean' || !providers.includes(v.provider!) || !['final', 'sanitized', 'raw', 'summarized'].includes(v.mode!)) throw new Error('Invalid speech settings');
  const rate = typeof v.rate === 'number' && Number.isFinite(v.rate) && v.rate >= 0.5 && v.rate <= 2 ? v.rate : undefined;
  return rate !== undefined ? { visible: v.visible, provider: v.provider!, mode: v.mode!, rate } : { visible: v.visible, provider: v.provider!, mode: v.mode! };
}
export async function retrySpeechSettingsRead<T>(read: () => Promise<T>, current: () => boolean): Promise<T> {
  try { return await read(); } catch (failure) {
    if (!current()) throw failure;
    await new Promise<void>(r => setTimeout(r, 400));
    if (!current()) throw failure;
    return read();
  }
}
/**
 * A prepare another owner took over, a Host retirement cancelled or the background ended: the native
 * bridge reports it as `cancelled` (Android `SpeechFailure`, iOS `SpeechFailure.cancelled`). It is a
 * lost race, not a voice failure the user can act on, so presentation must not claim one.
 */
const speechFailureMessage = (failure: unknown) => typeof failure === 'string' ? failure : (failure as { message?: unknown } | null)?.message;
export const isSpeechCancellation = (failure: unknown) => speechFailureMessage(failure) === 'cancelled';
function permanentSpeechFailure(failure: unknown) {
  const message = speechFailureMessage(failure);
  return typeof message === 'string' && /^(?:speech_)?(?:unavailable|invalid)$|unsupported|speech_not_configured|speech_text_too_long|not configured|api[ _-]key|unauthorized|forbidden|autoplay|\b(?:tts_)?http[ _]4(?!08|29)\d\d\b/i.test(message);
}

/** One page owner, no per-row IO. A checkpoint resumes at the interrupted segment. */
export function createSpeechController(input: {
  owner: string; current: () => boolean; call: (name: string, data: Record<string, unknown>) => Promise<unknown>;
  changed: (state: SpeechState) => void; playbackFailed?: (source: SpeechOperationSource, failure?: unknown) => void;
  passage?: (value: SpeechPassage | null) => void; summarize?: (text: string) => Promise<string | null>;
  mediaMode?: boolean;
}) {
  type Timed = { timeline: ReturnType<typeof createSpeechTimeline>; source: string; trackable: boolean; progress: Checkpoint; base: number; cue?: SpeechCue; lastCueStart: number; position?: number; allowSeekBack?: boolean };
  let state: SpeechState = { status: 'unloaded' }, disposed = false, generation = 0, revision = 0, preparation = 0;
  let preparing: Promise<void> | undefined, checkpoint: Checkpoint | undefined, awakeRevision = 0, awakeGeneration = 0, awakeRequested = false;
  let currentRate = 1;
  let audible: { revision: number; valid: () => boolean; cancel: () => void; passage: SpeechPassage | null; timed?: Timed; media?: boolean } | undefined;
  const listeners = new Set<(intent: SpeechIntent) => void>();
  const notify = (kind: SpeechIntent['kind'], source: SpeechOperationSource) => listeners.forEach(fn => fn({ kind, source }));
  const current = () => !disposed && input.current(), set = (next: SpeechState) => { state = next; if (!disposed) input.changed(next); };
  const call = (name: string, extra: Record<string, unknown> = {}) => input.call(`speech.${name}`, { owner: input.owner, ...extra });
  const clearPassage = () => { const previous = audible; audible = undefined; previous?.cancel(); input.passage?.(null); };
  const appendSubtitles = (timed: Timed, items: unknown[]) => { for (const sub of items.slice(0, 1000)) { try { timed.timeline.append(sub); } catch { /* A malformed cue does not stop audio. */ } } };

  async function playSegment(text: string, source: SpeechOperationSource, valid: () => boolean, passage: SpeechPassage | null, timed?: Timed) {
    const next = ++revision;
    // Keep the WebView's text-scaled watchdog, allowing for the minimum configured speech rate.
    const duration = Math.max(speechStallInterval, text.length * 1000);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      audible = { revision: next, valid, passage, timed, cancel: () => reject(new Error('cancelled')) };
      const deadline = Date.now() + duration;
      let lastPosition: number | undefined;
      const check = () => {
        const position = timed?.position;
        const stalled = position === undefined ? Date.now() >= deadline : lastPosition !== undefined && position <= lastPosition;
        if (stalled) {
          reject(speechStalled);
          return;
        }
        lastPosition = position;
        watchdog = setTimeout(check, speechStallInterval);
      };
      watchdog = setTimeout(check, timed ? speechStallInterval : duration);
    });
    try {
      await Promise.race([interrupted, call('segment', { revision: next, text, source: source === 'auto-read' ? 'auto-read' : 'manual' })]);
    } finally {
      clearTimeout(watchdog);
    }
  }

  async function playMediaNodes(
    id: string,
    nodes: string[],
    source: SpeechOperationSource,
    valid: () => boolean,
    timed: Timed,
    meta?: SpeechPlayMeta,
  ) {
    const next = ++revision;
    const rate = clampSpeechRate(meta?.rate ?? currentRate);
    currentRate = rate;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      audible = { revision: next, valid, passage: null, timed, media: true, cancel: () => reject(new Error('cancelled')) };
      let lastPosition: number | undefined;
      let lastBuffered: number | undefined;
      const check = () => {
        if (state.status === 'paused') {
          lastPosition = state.position;
          lastBuffered = state.buffered;
          watchdog = setTimeout(check, mediaStallInterval);
          return;
        }
        const pos = state.position;
        const buf = state.buffered;
        const progressed =
          (pos !== undefined && (lastPosition === undefined || pos > lastPosition)) ||
          (buf !== undefined && (lastBuffered === undefined || buf > lastBuffered));
        if (!progressed && lastPosition !== undefined) {
          reject(speechStalled);
          return;
        }
        lastPosition = pos ?? 0;
        lastBuffered = buf ?? 0;
        watchdog = setTimeout(check, mediaStallInterval);
      };
      watchdog = setTimeout(check, mediaStallInterval);
    });
    const payload: Record<string, unknown> = {
      revision: next,
      nodes,
      rate,
      source: source === 'auto-read' ? 'auto-read' : 'manual',
      messageID: id,
      ...(meta?.title ? { title: meta.title } : {}),
      ...(meta?.subtitle ? { subtitle: meta.subtitle } : {}),
    };
    try {
      await Promise.race([interrupted, call('play', payload)]);
    } finally {
      clearTimeout(watchdog);
    }
  }

  async function prepare() {
    if (!current() || state.settings) return;
    if (preparing) return preparing;
    const ticket = ++preparation; set({ status: 'loading-settings' });
    return (preparing = (async () => {
      try {
        const settings = speechSettings(await call('prepare'));
        if (settings.rate !== undefined) currentRate = settings.rate;
        if (current() && ticket === preparation) set(input.mediaMode ? { status: 'idle', settings, rate: currentRate } : { status: 'idle', settings });
      }
      catch (failure) { if (current() && ticket === preparation) set({ status: 'error', failed: true, ...(isSpeechCancellation(failure) ? { cancelled: true } : {}) }); }
      finally { if (ticket === preparation) preparing = undefined; }
    })());
  }
  async function halt(onFailure?: () => void) {
    generation++; clearPassage(); const next = ++revision;
    set(input.mediaMode
      ? { status: state.settings ? 'idle' : 'unloaded', settings: state.settings, rate: currentRate, failed: false }
      : { ...state, status: state.settings ? 'idle' : 'unloaded', failed: false });
    try { await call('stop', { revision: next }); } catch (failure) {
      if (current() && next === revision && !isSpeechCancellation(failure)) { set({ ...state, status: 'error', failed: true }); onFailure?.(); }
      throw failure;
    }
  }
  const stop = async (source: SpeechOperationSource = 'manual') => { notify('stop', source); await halt(() => input.playbackFailed?.(source)); };

  async function pause(): Promise<void> {
    if (!current() || !audible?.media) return;
    if (!['playing', 'buffering', 'loading'].includes(state.status)) return;
    set({ ...state, status: 'paused' });
    await call('pause', { revision: audible.revision });
  }

  async function resume(): Promise<void> {
    if (!current() || !audible?.media) return;
    if (state.status !== 'paused') return;
    set({ ...state, status: 'playing' });
    await call('resume', { revision: audible.revision });
  }

  async function togglePlayPause(): Promise<void> {
    if (state.status === 'paused') await resume();
    else if (['playing', 'buffering', 'loading'].includes(state.status)) await pause();
  }

  async function seek(position: number): Promise<void> {
    if (!current() || !audible?.media || !Number.isFinite(position)) return;
    const target = Math.max(0, position);
    if (audible.timed) {
      audible.timed.allowSeekBack = true;
      audible.timed.lastCueStart = -1;
    }
    set({ ...state, position: target });
    await call('seek', { revision: audible.revision, position: target });
  }

  async function seekBy(delta: number): Promise<void> {
    if (!current() || !audible?.media || !Number.isFinite(delta)) return;
    const currentPos = state.position ?? 0;
    const maxPos = state.duration ?? state.buffered ?? currentPos;
    const target = Math.max(0, Math.min(maxPos > 0 ? maxPos : Math.max(0, currentPos + delta), currentPos + delta));
    if (audible.timed) {
      audible.timed.allowSeekBack = true;
      audible.timed.lastCueStart = -1;
    }
    set({ ...state, position: target });
    await call('seek', { revision: audible.revision, delta });
  }

  async function setRate(rate: number): Promise<number> {
    const clamped = clampSpeechRate(rate);
    currentRate = clamped;
    set({ ...state, rate: clamped });
    if (current() && audible?.media) {
      await call('setRate', { revision: audible.revision, rate: clamped });
    }
    return clamped;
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
    const r = await call('awake', { revision: ++awakeRevision, enabled }) as { supported?: unknown; enabled?: unknown } | null;
    if (disposed || ticket !== awakeGeneration) return false;
    if (!r || typeof r.supported !== 'boolean' || typeof r.enabled !== 'boolean' || (r.enabled && (!enabled || !r.supported)) || (enabled && r.supported && !r.enabled)) throw new Error('Invalid speech awake response');
    return r.enabled;
  }
  async function play(id: string, text: string, restart = false, source: SpeechOperationSource = 'manual', targetCurrent = () => true, meta?: SpeechPlayMeta): Promise<SpeechPlaybackResult> {
    if (!current() || !targetCurrent()) return 'cancelled';
    notify('play', source);
    const request = generation + 1, ownsRequest = () => current() && request === generation, valid = () => ownsRequest() && targetCurrent();
    const fail = (failure?: unknown) => { set({ settings: state.settings, status: 'error', messageID: id, rate: currentRate, failed: true }); input.playbackFailed?.(source, failure); return 'failed' as const; };
    const resumesStoppedCheckpoint = !restart && checkpoint?.id === id && checkpoint.text === text && ['idle', 'error'].includes(state.status);
    try {
      if (resumesStoppedCheckpoint) {
        // Manual stop and a failed segment have already ended the native stream.
        // A second stop round-trip makes resume slower than starting the message again.
        generation++;
        clearPassage();
      } else {
        await halt();
      }
    } catch (failure) { return valid() && !isSpeechCancellation(failure) ? fail(failure) : 'cancelled'; }
    if (!valid()) return 'cancelled';
    await prepare(); const settings = state.settings;
    if (!valid()) return 'cancelled';
    if (!settings) return state.cancelled ? 'cancelled' : state.failed ? fail() : 'unavailable';
    if (!settings.visible && source !== 'auto-read') return 'unavailable';
    const cancel = () => {
      if (ownsRequest()) { clearPassage(); set({ settings, status: 'idle', rate: currentRate }); }
      return 'cancelled' as const;
    };
    set({ settings, status: 'loading', messageID: id, position: 0, buffered: 0, duration: null, rate: meta?.rate ?? currentRate, nodeIndex: 0, nodeCount: 1, failedNodes: 0, retrying: false });
    try {
      if (input.mediaMode) {
        let spokenSource = text;
        if (settings.mode === 'summarized' && text.length >= 600) {
          // Same explicit fallback as Web: model failure uses the cleaned original.
          try { spokenSource = await input.summarize?.(text) || text; } catch { spokenSource = text; }
          if (!valid()) return cancel();
        }
        const spoken = nativeSpokenText(spokenSource);
        if (!spoken) return cancel();
        const nodes = splitSpeechMediaNodes(spoken);
        if (!nodes.length) return cancel();
        const fullSpoken = nodes.join('\n');
        checkpoint = { id, text, chunks: [fullSpoken], index: 0, offset: 0, mediaOffset: 0, trackable: spokenSource === text };
        const timed: Timed = { timeline: createSpeechTimeline(fullSpoken), source: text, trackable: spokenSource === text, progress: checkpoint, base: 0, lastCueStart: -1, allowSeekBack: true };
        set({ settings, status: 'loading', messageID: id, position: 0, buffered: 0, duration: null, rate: meta?.rate ?? currentRate, nodeIndex: 0, nodeCount: nodes.length, failedNodes: 0, retrying: false });
        await playMediaNodes(id, nodes, source, valid, timed, meta);
        if (valid()) { checkpoint = undefined; clearPassage(); set({ settings, status: 'idle', rate: currentRate }); return 'completed'; }
        return cancel();
      }
      if (restart || checkpoint?.id !== id || checkpoint.text !== text) {
        let spokenSource = text;
        if (settings.mode === 'summarized' && text.length >= 600) {
          // Same explicit fallback as Web: model failure uses the cleaned original.
          try { spokenSource = await input.summarize?.(text) || text; } catch { spokenSource = text; }
          if (!valid()) return cancel();
        }
        const spoken = nativeSpokenText(spokenSource);
        if (settings.provider === 'volcengine' && spoken.length > 10_000) throw new Error('Speech text limit exceeded');
        const chunks = (settings.provider === 'volcengine' && spoken ? [spoken] : splitSpeechText(spoken)).filter(hasSpeakableSpeech);
        checkpoint = { id, text, chunks, index: 0, offset: 0, mediaOffset: 0, trackable: spokenSource === text };
      }
      const progress = checkpoint!;
      for (let attempt = 0; valid() && progress.index < progress.chunks.length;) {
        set({ settings, status: 'loading', messageID: id });
        if (!valid()) return cancel();
        const chunk = progress.chunks[progress.index], end = progress.offset + normalizeSpeechText(chunk).length, spoken = chunk.slice(progress.mediaOffset);
        const timed: Timed | undefined = settings.provider === 'volcengine' ? { timeline: createSpeechTimeline(spoken), source: progress.text, trackable: progress.trackable, progress, base: progress.mediaOffset, lastCueStart: -1 } : undefined;
        const passage = !timed && progress.trackable ? { source: progress.text, start: progress.offset, end } : null;
        try {
          await playSegment(spoken, source, valid, passage, timed);
        } catch (failure) {
          if (!ownsRequest()) return 'cancelled';
          clearPassage();
          if (failure === speechStalled) await call('stop', { revision: ++revision });
          if (!valid()) return cancel();
          if (isSpeechCancellation(failure) || permanentSpeechFailure(failure) || attempt >= speechRetryLimit) throw failure;
          set({ settings, status: 'loading', messageID: id });
          await new Promise<void>(resolve => setTimeout(resolve, 600 * ++attempt));
          continue;
        }
        if (!valid()) return cancel();
        clearPassage(); progress.index++; progress.offset = end; progress.mediaOffset = 0; attempt = 0;
      }
      if (valid()) { checkpoint = undefined; set({ settings, status: 'idle' }); return 'completed'; }
      return cancel();
    } catch (failure) {
      if (!valid() || isSpeechCancellation(failure)) return cancel();
      clearPassage();
      return fail(failure);
    }
  }
  function syncTimedPassage(timed: Timed) {
    if (timed.position === undefined) return;
    const cue = timed.timeline.at(timed.position);
    // Align with WebView (pcm-stream.ts): keep the current highlight across brief pauses
    // between sentences and never let late subtitle frames move highlights backward.
    if (!cue || (!timed.allowSeekBack && cue.start <= timed.lastCueStart)) return;
    if (cue.start === timed.lastCueStart) return;
    timed.lastCueStart = cue.start; timed.cue = cue; timed.progress.mediaOffset = timed.base + cue.start;
    if (timed.trackable) {
      const spoken = timed.progress.chunks[timed.progress.index];
      input.passage?.({ source: timed.source, start: normalizeSpeechText(spoken.slice(0, timed.base + cue.start)).length, end: normalizeSpeechText(spoken.slice(0, timed.base + cue.end)).length });
    }
  }
  function event(name: string, payload: unknown) {
    const v = payload as {
      owner?: unknown; revision?: unknown; subtitle?: unknown; subtitles?: unknown; position?: unknown;
      status?: unknown; buffered?: unknown; duration?: unknown; rate?: unknown; nodeIndex?: unknown;
      nodeCount?: unknown; failedNodes?: unknown; retrying?: unknown;
    } | null;
    if (!v || v.owner !== input.owner || disposed) return;
    const match = !!audible && v.revision === audible.revision && audible.valid();
    if (name === 'speech.state' && match) {
      const status = typeof v.status === 'string' && ['loading', 'playing', 'paused', 'buffering', 'idle', 'error'].includes(v.status)
        ? (v.status as SpeechStatus)
        : state.status;
      const position = typeof v.position === 'number' && Number.isFinite(v.position) && v.position >= 0 ? v.position : state.position;
      const buffered = typeof v.buffered === 'number' && Number.isFinite(v.buffered) && v.buffered >= 0 ? v.buffered : state.buffered;
      const duration = v.duration === null ? null : typeof v.duration === 'number' && Number.isFinite(v.duration) && v.duration >= 0 ? v.duration : state.duration;
      const rate = typeof v.rate === 'number' && Number.isFinite(v.rate) && v.rate >= 0.5 && v.rate <= 2 ? v.rate : state.rate ?? currentRate;
      currentRate = rate;
      const nodeIndex = typeof v.nodeIndex === 'number' && Number.isInteger(v.nodeIndex) && v.nodeIndex >= 0 ? v.nodeIndex : state.nodeIndex;
      const nodeCount = typeof v.nodeCount === 'number' && Number.isInteger(v.nodeCount) && v.nodeCount >= 0 ? v.nodeCount : state.nodeCount;
      const failedNodes = typeof v.failedNodes === 'number' && Number.isInteger(v.failedNodes) && v.failedNodes >= 0 ? v.failedNodes : state.failedNodes;
      const retrying = typeof v.retrying === 'boolean' ? v.retrying : state.retrying;
      set({ ...state, status, position, buffered, duration, rate, nodeIndex, nodeCount, failedNodes, retrying });
      if (audible!.timed && position !== undefined && (status === 'playing' || status === 'paused')) {
        audible!.timed.position = position;
        syncTimedPassage(audible!.timed);
      }
    } else if (name === 'speech.subtitle' && match && audible!.timed && ['loading', 'playing', 'paused', 'buffering'].includes(state.status)) {
      appendSubtitles(audible!.timed, Array.isArray(v.subtitles) ? v.subtitles : v.subtitle !== undefined ? [v.subtitle] : []);
      if (state.status === 'playing') syncTimedPassage(audible!.timed);
    } else if (name === 'speech.playing' && match && (state.status === 'loading' || state.status === 'buffering')) {
      if (audible!.timed && Array.isArray(v.subtitles)) appendSubtitles(audible!.timed, v.subtitles);
      set({ ...state, status: 'playing' }); input.passage?.(audible!.passage);
    } else if (name === 'speech.position' && match && audible!.timed && state.status === 'playing' && typeof v.position === 'number' && Number.isFinite(v.position) && v.position >= 0) {
      audible!.timed.position = v.position;
      if (audible!.media) set({ ...state, position: v.position });
      syncTimedPassage(audible!.timed);
    } else if (name === 'speech.invalidated') {
      notify('invalidate', 'lifecycle'); clearPassage(); awakeGeneration++; awakeRequested = false; generation++; preparation++; checkpoint = undefined; preparing = undefined; set(input.mediaMode ? { status: 'unloaded', rate: currentRate } : { status: 'unloaded' });
    }
  }
  return {
    state: () => state, prepare, play, pause, resume, togglePlayPause, seek, seekBy, setRate, stop, awake, event,
    subscribeIntent: (listener: (intent: SpeechIntent) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    canResume: (id: string, text: string) => !input.mediaMode && checkpoint?.id === id && checkpoint.text === text && checkpoint.index < checkpoint.chunks.length,
    async dispose() { if (disposed) return; notify('dispose', 'lifecycle'); disposed = true; clearPassage(); listeners.clear(); generation++; awakeGeneration++; awakeRequested = false; checkpoint = undefined; await call('release'); },
  };
}
