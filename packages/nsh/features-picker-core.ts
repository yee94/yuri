import { pickerPreferences, preferenceUpdate, type ModelRef } from './chat-models-helpers';
import { record, type Row } from './model';

/** Draft selection is local. Only the existing global favorite/recent preferences are written. */
export function createFeaturePicker(options: {
  current: () => boolean; changed: () => void; select: (value: ModelRef) => void; close: () => void;
  request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
}) {
  let preferences: Row = {}, loaded = false, busy = false, error = '', serial = 0;
  let pending: { patch: Row; close: boolean } | undefined, retryable: (() => Promise<void>) | undefined;
  const errMsg = (f: unknown) => String(f instanceof Error ? f.message : f);
  const parseSettings = (value: unknown) => {
    const parsed = pickerPreferences(value);
    if (!parsed || parsed.failed === true || parsed.partial === true || parsed.complete === false) throw new Error('invalid-model-preferences');
    return parsed;
  };
  async function load() {
    if (!options.current() || busy || pending || retryable) return;
    const ticket = ++serial; busy = true; error = ''; options.changed();
    try {
      const next = parseSettings(await options.request('/api/config/settings'));
      if (options.current() && ticket === serial) { preferences = next; loaded = true; }
    } catch (f) { if (options.current() && ticket === serial) error = errMsg(f); }
    finally { if (ticket === serial) { busy = false; options.changed(); } }
  }
  async function persist(action: 'favorite' | 'recent', value: ModelRef, close: boolean) {
    if (!options.current() || busy || pending || retryable || !loaded) return;
    retryable = () => persist(action, value, close); busy = true; error = ''; options.changed();
    try {
      const latest = parseSettings(await options.request('/api/config/settings'));
      if (!options.current()) return;
      const patch = preferenceUpdate(latest, action, value);
      pending = { patch, close };
      const res = record(await options.request('/api/config/settings', 'PUT', patch));
      if (!options.current()) return;
      if (res.ok === false || res.success === false || res.failed === true) throw new Error('model-preference-not-confirmed');
      preferences = { ...latest, ...patch }; pending = undefined; retryable = undefined;
      if (close) options.close();
    } catch (f) {
      if (options.current()) {
        const st = record(f).status;
        if (typeof st === 'number' && st >= 400 && st < 500 && st !== 408) pending = undefined;
        error = errMsg(f);
      }
    } finally { busy = false; options.changed(); }
  }
  async function retry() {
    if (!options.current() || busy) return;
    if (!pending) { if (retryable) { const work = retryable; retryable = undefined; await work(); } else await load(); return; }
    busy = true; error = ''; options.changed();
    try {
      const latest = parseSettings(await options.request('/api/config/settings'));
      if (!options.current()) return;
      if (!Object.entries(pending.patch).every(([k, v]) => JSON.stringify(latest[k]) === JSON.stringify(v))) throw new Error('model-preference-not-confirmed');
      const close = pending.close; preferences = latest; pending = undefined; retryable = undefined;
      if (close) options.close();
    } catch (f) { if (options.current()) error = errMsg(f); }
    finally { busy = false; options.changed(); }
  }
  return {
    load, retry, preferences: () => preferences, loaded: () => loaded, busy: () => busy, pending: () => !!pending || !!retryable, error: () => error,
    favorite: (value: ModelRef) => persist('favorite', value, false),
    choose: async (value: ModelRef) => { if (!options.current() || busy || pending || retryable || !loaded) return; options.select(value); await persist('recent', value, true); },
    clear() { if (options.current() && !busy && !pending && !retryable) { options.select({ providerID: '', modelID: '', variant: '' }); options.close(); } },
  };
}
