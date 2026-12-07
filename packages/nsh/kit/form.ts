import { batch, computed, signal, untracked, type Accessor } from 'nsh';
import { showNativeConfirm } from '../confirm-dialog';
import { createStore } from './store';

export type CreateFormOptions<T extends Record<string, unknown>> = {
  locked?: () => boolean;
  current?: () => boolean;
  validate?: (values: T) => Partial<Record<keyof T, string>> | string | null | undefined;
  discardDialog?: () => Parameters<typeof showNativeConfirm>[0];
  discardActionId?: string;
};

/** Fine-grained Solid-style form draft controller with dirty tracking, validation, and discard confirm. */
export function createForm<T extends Record<string, unknown>>(initial: T, options: CreateFormOptions<T> = {}) {
  const [values, setValues] = createStore<T>(initial);
  const [meta, setMeta] = createStore<{ baseline: string; changed: Partial<T>; errors: Partial<Record<keyof T, string>>; error: string; confirming: boolean }>({
    baseline: JSON.stringify(initial), changed: {}, errors: {}, error: '', confirming: false,
  });
  const committed = signal(false);
  const isLocked = () => committed() || options.locked?.() === true;

  const dirty = computed(() => {
    if (committed()) return false;
    const snap: Record<string, unknown> = {};
    for (const key of Object.keys(initial) as Array<keyof T>) snap[key as string] = values[key]();
    return JSON.stringify(snap) !== meta.baseline();
  });

  function setField<K extends keyof T>(key: K, next: T[K] | ((prev: T[K]) => T[K])) {
    if (isLocked()) return;
    const prev = untracked(values[key]), resolved = typeof next === 'function' ? (next as (p: T[K]) => T[K])(prev) : next;
    if (Object.is(prev, resolved)) return;
    batch(() => {
      setValues(key, resolved);
      const errs = untracked(meta.errors), nextErrs = errs[key] ? (() => { const c = { ...errs }; delete c[key]; return c; })() : errs;
      setMeta({ changed: { ...untracked(meta.changed), [key]: resolved }, errors: nextErrs, ...(untracked(meta.error) ? { error: '' } : {}) });
    });
  }

  function patch(partial: Partial<T>) {
    if (isLocked()) return;
    batch(() => { setValues(partial); setMeta('changed', { ...untracked(meta.changed), ...partial }); });
  }

  const syncBaseline = (next?: Partial<T>, clearCommitted = false) => batch(() => {
    if (clearCommitted) { setValues.reset(next); committed.set(false); } else if (next) setValues(next);
    setMeta({ baseline: JSON.stringify(setValues.peek()), changed: {}, errors: {}, error: '' });
  });

  function validate(): boolean {
    const result = options.validate?.(setValues.peek());
    if (!result) { setMeta({ errors: {}, error: '' }); return true; }
    if (typeof result === 'string') { setMeta('error', result); return false; }
    const entries = Object.entries(result).filter(([, msg]) => !!msg);
    if (!entries.length) { setMeta({ errors: {}, error: '' }); return true; }
    setMeta({ errors: result, error: String(entries[0]![1]) });
    return false;
  }

  async function confirmDiscard(onDiscard: () => void): Promise<boolean> {
    if (meta.confirming()) return false;
    if (!dirty() || !options.discardDialog) { if (!options.current || options.current()) onDiscard(); return true; }
    setMeta('confirming', true);
    try {
      const answer = await showNativeConfirm(options.discardDialog());
      if ((options.current && !options.current()) || answer.action !== (options.discardActionId ?? 'discard')) return false;
      onDiscard();
      return true;
    } finally { setMeta('confirming', false); }
  }

  return {
    values, setField, patch, hydrate: (next: Partial<T>) => syncBaseline(next), acceptBaseline: (p?: Partial<T>) => syncBaseline(p),
    reset: (next?: Partial<T>) => syncBaseline(next, true), peek: setValues.peek, dirty,
    changed: meta.changed, errors: meta.errors, error: meta.error, committed, confirming: meta.confirming, locked: isLocked, validate, confirmDiscard,
  };
}
