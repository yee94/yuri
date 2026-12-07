/**
 * Completion barrier: only a root session notifies, and only once its whole family is idle.
 * Unknown activity or ancestry is not an empty success; candidates are kept and retried.
 */
export interface FamilyGateDeps<T> {
  readonly loadActiveSessionIds: () => Iterable<string> | Promise<Iterable<string>>;
  /** `null` means a confirmed root. Throw when ancestry cannot be determined. */
  readonly loadParent: (id: string) => string | null | Promise<string | null>;
  readonly onReady: (payload: T, sessionId: string) => void | Promise<void>;
  readonly retryMs?: number;
}

export function createFamilyCompletionGate<T>(deps: FamilyGateDeps<T>) {
  const pending = new Map<string, { payload: T }>();
  const delivered = new Set<string>();
  const running = new Set<string>();
  let revision = 0;
  let disposed = false;
  let flight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rerun = false;

  const check = async () => {
    const version = revision;
    const current = () => !disposed && revision === version;
    const activeRoots = new Set<string>();
    for (const active of await deps.loadActiveSessionIds()) {
      let id: string | null = active;
      const seen = new Set<string>();
      while (id) {
        if (seen.has(id)) throw new Error('cyclic session ancestry');
        seen.add(id);
        activeRoots.add(id);
        id = await deps.loadParent(id);
      }
    }
    for (const [id, candidate] of pending) {
      if (!current()) return;
      const parent = await deps.loadParent(id);
      if (!current() || pending.get(id) !== candidate) continue;
      if (parent) {
        pending.delete(id);
        continue;
      }
      if (activeRoots.has(id)) continue;
      pending.delete(id);
      delivered.add(id);
      await deps.onReady(candidate.payload, id);
    }
  };

  const drain = (): Promise<void> => {
    if (disposed || !pending.size) return Promise.resolve();
    if (flight) {
      rerun = true;
      return flight;
    }
    flight = (async () => {
      do {
        rerun = false;
        try {
          await check();
        } catch {
          // retained for retry
        }
      } while (rerun && !disposed && pending.size);
    })().finally(() => {
      flight = null;
      if (disposed || timer || !pending.size) return;
      timer = setTimeout(() => {
        timer = undefined;
        void drain();
      }, deps.retryMs ?? 2000);
      timer.unref?.();
    });
    return flight;
  };

  return {
    flush: drain,
    observe(kind: 'running' | 'complete' | 'cancel' | 'changed', sessionId: string, payload?: T): Promise<void> {
      if (disposed) return Promise.resolve();
      revision += 1;
      if (kind === 'running') {
        if (!running.has(sessionId)) {
          delivered.delete(sessionId);
          pending.delete(sessionId);
        }
        running.add(sessionId);
      } else if (kind === 'cancel') {
        running.delete(sessionId);
        pending.delete(sessionId);
        delivered.add(sessionId);
      } else if (kind === 'complete') {
        running.delete(sessionId);
        if (!delivered.has(sessionId)) pending.set(sessionId, { payload: payload as T });
      }
      return drain();
    },
    dispose() {
      disposed = true;
      pending.clear();
      delivered.clear();
      running.clear();
      clearTimeout(timer);
    },
  };
}
