import type { ResourceStat } from './resources-model';

const signature = (s: ResourceStat) => `${s.size}:${s.mtimeMs}:${s.isBinary}`;

/** One file owner, one timeout, one serial stat/read lane. No runtime or signal imports. */
export function createResourceWatcher(input: {
  current: () => boolean; identity: () => string; available: () => boolean;
  stat: () => Promise<ResourceStat>; read: () => Promise<ResourceStat | undefined>; failed: (cause: unknown) => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined, flight: Promise<void> | undefined;
  let running = false, disposed = false, revision = 0, queued = false, baseline: ResourceStat | undefined;
  const valid = (at: number, id: string) => !disposed && at === revision && id === input.identity() && input.current();
  const clear = () => { clearTimeout(timer); timer = undefined; };
  const schedule = () => { clear(); if (running && !disposed && input.current()) timer = setTimeout(() => { timer = undefined; void run(false); }, 2_000); };
  const stop = (dispose: boolean) => { if (dispose) disposed = true; running = false; revision++; queued = false; clear(); };
  const read = async (at: number, id: string) => {
    const next = await input.read();
    // The read's pre-download stat is the baseline, not a later stat that might
    // describe bytes never displayed. A change during download is caught next tick.
    if (valid(at, id)) baseline = next;
  };
  function run(manual: boolean): Promise<void> {
    clear();
    if (disposed || !input.current()) return Promise.resolve();
    if (flight) { if (manual) queued = true; return flight; }
    if (!input.available()) { schedule(); return Promise.resolve(); }
    const at = revision, id = input.identity();
    return flight = (async () => {
      try {
        if (manual) await read(at, id);
        else { const next = await input.stat(); if (valid(at, id) && input.available() && (!baseline || signature(next) !== signature(baseline))) await read(at, id); }
      } catch (cause) { if (valid(at, id)) input.failed(cause); }
      finally { flight = undefined; const again = queued && !disposed && input.current(); queued = false; if (again) void run(true); else schedule(); }
    })();
  }
  return { refresh: () => run(true), start() { if (!disposed && !running) { running = true; schedule(); } }, pause: () => stop(false), reset() { baseline = undefined; }, dispose: () => stop(true) };
}
