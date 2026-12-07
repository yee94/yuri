import type { Message } from './model';
import type { SpeechIntent, SpeechOperationSource, SpeechPlaybackResult, SpeechState } from './speech-core';

const NATIVE_AUTO_READ_KEY = 'yuri.auto-read';
type PreferenceState = { preferred: boolean; ready: boolean; error: 'preference-read' | 'preference-write' | null };
/** One device preference, shared by mounted Chats; no audio ownership here. */
export function createNativeAutoReadPreference(storage: { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> }) {
  let state: PreferenceState = { preferred: false, ready: false, error: null };
  const listeners = new Set<() => void>(), publish = (next: PreferenceState) => { state = next; listeners.forEach(fn => fn()); };
  const load = async () => { try { publish({ preferred: await storage.getItem(NATIVE_AUTO_READ_KEY) === 'true', ready: true, error: null }); } catch { publish({ ...state, ready: false, error: 'preference-read' }); } };
  let lane: Promise<unknown> = load();
  return {
    state: () => state, ready: lane,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    retry: () => (lane = lane.then(load)),
    set: (preferred: boolean) => (lane = lane.then(async () => {
      try { await storage.setItem(NATIVE_AUTO_READ_KEY, String(preferred)); publish({ preferred, ready: true, error: null }); }
      catch { publish({ ...state, error: 'preference-write' }); }
    })),
  };
}
export type NativeAutoReadPreference = ReturnType<typeof createNativeAutoReadPreference>;
export type NativeAutoReadSnapshot = { /** Include Host generation, directory, target kind/id and history reset generation. */ scope: string; sessionID: string; active: boolean; foreground: boolean; resolved: boolean; recognizing: boolean; messages: readonly Pick<Message, 'id' | 'role' | 'time'>[] };
export type NativeAutoReadReply = { scope: string; sessionID: string; messageID: string; created: number; text: string };
export type NativeAutoReadState = { preferred: boolean; available: boolean; running: boolean; playingMessageID: string | null; error: PreferenceState['error'] | 'playback' | null };
type Speech = { state: () => SpeechState; play: (id: string, text: string, restart?: boolean, source?: SpeechOperationSource) => Promise<SpeechPlaybackResult>; stop: (source?: SpeechOperationSource) => Promise<void>; subscribeIntent: (listener: (intent: SpeechIntent) => void) => () => void };

/** Only committed body callbacks admit replies; transcript snapshots establish a floor, never enqueue. */
export function createNativeAutoReadController(input: { speech: Speech; preference: NativeAutoReadPreference; changed: (state: NativeAutoReadState) => void }) {
  let snapshot: NativeAutoReadSnapshot | undefined, running = false, disposed = false, floor = 0, generation = 0;
  let playingMessageID: string | null = null, error: NativeAutoReadState['error'] = null, recognitionGuard = false, halted = false, toggleLane = Promise.resolve(true);
  let seen = new Set<string>(), observed = new Set<string>(), pending: NativeAutoReadReply[] = [];

  const available = () => !!snapshot?.active && snapshot.resolved && !!snapshot.sessionID;
  const state = (): NativeAutoReadState => ({ preferred: input.preference.state().preferred, available: available(), running, playingMessageID, error: input.preference.state().error ?? error });
  const publish = () => { if (!disposed) input.changed(state()); };
  const clearPlayback = () => { generation++; running = false; pending = []; playingMessageID = null; };
  const matchesReply = (r: Pick<NativeAutoReadReply, 'scope' | 'sessionID' | 'messageID'>) => !disposed && running && !!r.messageID && r.scope === snapshot?.scope && r.sessionID === snapshot.sessionID;

  function arm() {
    const pref = input.preference.state();
    if (halted || recognitionGuard || !snapshot || !available() || !snapshot.foreground || snapshot.recognizing || !pref.ready || !pref.preferred || pref.error) return;
    floor = 0; seen = new Set(); observed = new Set();
    for (const m of snapshot.messages) { floor = Math.max(floor, m.time?.created ?? 0); if (m.role !== 'assistant' || m.time?.completed != null) seen.add(m.id); }
    generation++; running = true;
  }
  async function cancel() {
    clearPlayback(); publish(); const ticket = generation;
    try { await input.speech.stop('auto-read'); return true; }
    catch { if (!disposed && ticket === generation) { halted = true; error = 'playback'; publish(); } return false; }
  }
  async function drain() {
    if (!running || playingMessageID || !snapshot?.foreground || snapshot.recognizing) return;
    const reply = pending.shift(); if (!reply) return;
    const ticket = generation; playingMessageID = reply.messageID; publish();
    let result: SpeechPlaybackResult;
    try { result = await input.speech.play(reply.messageID, reply.text, true, 'auto-read'); } catch { result = 'failed'; }
    if (disposed || ticket !== generation) return;
    playingMessageID = null;
    if (result !== 'completed') { running = false; halted = true; pending = []; if (result === 'failed' || result === 'unavailable') error = 'playback'; publish(); return; }
    publish(); void drain();
  }

  let lastPreferred = input.preference.state().preferred;
  const unsubscribe = input.preference.subscribe(() => {
    const preferred = input.preference.state().preferred, changed = preferred !== lastPreferred; lastPreferred = preferred;
    if (!preferred) { if (running || playingMessageID) void cancel(); else publish(); return; }
    if (changed) { halted = false; error = null; }
    if (!running) arm();
    publish();
  });
  const unsubscribeSpeech = input.speech.subscribeIntent(intent => {
    if (intent.source === 'auto-read') return;
    const automatic = !!playingMessageID || pending.length > 0;
    clearPlayback();
    if (intent.source === 'manual' || intent.kind === 'dispose') halted = true;
    publish();
    // The user's active-message stop has the same persistent disable semantics as Web.
    if (intent.source === 'manual' && automatic) void input.preference.set(false);
  });

  return {
    state,
    update(next: NativeAutoReadSnapshot) {
      if (disposed) return;
      const newScope = !snapshot || snapshot.scope !== next.scope || snapshot.active !== next.active || snapshot.resolved !== next.resolved;
      const reset = newScope || snapshot!.foreground !== next.foreground || snapshot!.recognizing !== next.recognizing;
      snapshot = next;
      if (newScope) { halted = false; error = null; }
      if (reset) { if (running || playingMessageID) void cancel(); arm(); publish(); }
    },
    toggle: () => (toggleLane = toggleLane.then(async () => {
      const pref = input.preference.state();
      if (disposed || (!pref.preferred && (!available() || !pref.ready))) return true;
      const stopped = !pref.preferred || await cancel();
      if (disposed) return true;
      await input.preference.set(!pref.preferred);
      return disposed || (stopped && input.preference.state().error !== 'preference-write');
    })),
    /** Call before Speech.available/start, not only after recording becomes true. */
    async beginRecognition() { if (disposed) throw new Error('Automatic speech owner is disposed'); recognitionGuard = true; if (!await cancel()) throw new Error('Unable to stop speech before recognition'); },
    endRecognition() { if (disposed || !recognitionGuard) return; recognitionGuard = false; arm(); publish(); },
    streaming(reply: Pick<NativeAutoReadReply, 'scope' | 'sessionID' | 'messageID'>) { if (matchesReply(reply)) observed.add(reply.messageID); },
    rendered(reply: NativeAutoReadReply) { if (matchesReply(reply) && reply.text.trim() && !seen.has(reply.messageID) && (reply.created >= floor || observed.has(reply.messageID))) { seen.add(reply.messageID); pending.push(reply); void drain(); } },
    async dispose() { if (disposed) return; disposed = true; unsubscribe(); unsubscribeSpeech(); await cancel(); seen.clear(); observed.clear(); snapshot = undefined; },
  };
}
