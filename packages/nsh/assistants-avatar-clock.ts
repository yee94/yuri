import { createNativeAssistantFrames } from './assistants-avatar-frame';

export type NativeAvatarFrame = { uri: string; settled: boolean };
type Frames = ReturnType<typeof createNativeAssistantFrames>;
type Clock = { now: () => number; schedule: (work: () => void, delay: number) => unknown; cancel: (handle: unknown) => void };
export type NativeAvatarLease = { release: () => void; working: (value: boolean) => void; pause: (value: boolean) => void };

/** One timer for the native JS runtime; one reference player/model/URI per Host + Bot + recipe.
 * Subscribers only write their own Image source. No page/store publication occurs.
 */
export function createNativeAvatarClock(options: { clock?: Clock; frames?: (seed: string) => Frames } = {}) {
  const clock: Clock = options.clock ?? { now: () => performance.now(), schedule: (w, d) => setTimeout(w, d), cancel: h => clearTimeout(h as ReturnType<typeof setTimeout>) };
  const makeFrames = options.frames ?? createNativeAssistantFrames;
  type Listener = { paint: (frame: NativeAvatarFrame) => void; working: boolean; paused: boolean };
  type Entry = { source: Frames; listeners: Set<Listener>; uri: string; previous: number; resting: boolean; settleDeadline: number };
  const entries = new Map<string, Entry>();
  let timer: unknown, scheduled = false;
  const canSample = (e: Entry) => [...e.listeners].some(l => !l.paused);
  const stopIfIdle = () => { if (scheduled && ![...entries.values()].some(canSample)) { clock.cancel(timer); scheduled = false; } };
  const schedule = () => { if (!scheduled && [...entries.values()].some(canSample)) { scheduled = true; timer = clock.schedule(tick, 1000 / 30); } };
  function tick() {
    scheduled = false;
    const now = clock.now();
    for (const [key, entry] of [...entries]) {
      if (entries.get(key) !== entry || !canSample(entry)) continue;
      entry.uri = entry.source.sample(Math.min(0.1, Math.max(0, (now - entry.previous) / 1000)));
      entry.previous = now;
      const settled = entry.resting && (entry.source.settled() || now >= entry.settleDeadline);
      if (settled) entry.uri = entry.source.still();
      for (const l of [...entry.listeners]) if (entry.listeners.has(l) && (!l.paused || settled)) l.paint({ uri: entry.uri, settled });
      if (settled && entries.get(key) === entry) entries.delete(key);
    }
    schedule();
  }
  function subscribe(scope: string, identity: string, seed: string, paint: Listener['paint']): NativeAvatarLease {
    const key = JSON.stringify([scope, identity, seed]);
    let entry = entries.get(key);
    if (!entry) {
      const source = makeFrames(seed);
      entries.set(key, entry = { source, listeners: new Set(), uri: source.sample(0), previous: clock.now(), resting: false, settleDeadline: 0 });
    }
    const source = entry, listener: Listener = { paint, working: true, paused: false };
    if (!canSample(source)) source.previous = clock.now();
    source.listeners.add(listener);
    if (source.resting) { source.resting = false; source.source.setResting(false); }
    paint({ uri: source.uri, settled: false });
    schedule();
    let released = false;
    const reconcile = () => {
      const resting = ![...source.listeners].some(l => l.working);
      if (resting !== source.resting) { source.resting = resting; source.source.setResting(resting); source.settleDeadline = clock.now() + 1500; }
    };
    return {
      working(v) { if (!released && listener.working !== v && entries.get(key) === source) { listener.working = v; reconcile(); } },
      pause(v) {
        if (released || listener.paused === v || entries.get(key) !== source) return;
        if (!v && !canSample(source)) source.previous = clock.now();
        listener.paused = v;
        if (v) stopIfIdle(); else schedule();
      },
      release() {
        if (released) return;
        released = true; source.listeners.delete(listener);
        if (entries.get(key) !== source) return;
        if (!source.listeners.size) entries.delete(key); else reconcile();
        stopIfIdle();
      },
    };
  }
  return { subscribe };
}

export const nativeAssistantAvatarClock = createNativeAvatarClock();
