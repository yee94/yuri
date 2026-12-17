import { sameReferenceScope, type MixedReferenceRow, type ReferenceCandidate, type ReferenceScope } from './composer-references';
import { resolveComposerAutocompleteTrigger } from '../ui/src/lib/composer-autocomplete/trigger';

export type ReferenceKeyboardOwner = { scope: ReferenceScope; query: string };
export type ReferenceKeyboardContext = ReferenceKeyboardOwner & { text: string; start: number; end: number; editing: boolean; owner?: object };
export type ReferenceKeyboardState = { rows: readonly MixedReferenceRow[]; index: number; id?: string };
const sameOwner = (a: ReferenceKeyboardOwner, b: ReferenceKeyboardOwner) => sameReferenceScope(a.scope, b.scope) && a.query === b.query;

/** One mounted composer. No timers, catalog enumeration, subscriptions or native focus ownership. */
export const createReferenceKeyboard = (options: {
  read: () => ReferenceKeyboardContext | null; publish: (state: ReferenceKeyboardState) => void;
  choose: (candidate: ReferenceCandidate, context: ReferenceKeyboardContext) => boolean | void; dismiss: () => void;
  requireDirectory?: boolean;
}) => createAutocompleteKeyboard<MixedReferenceRow>({
  ...options, choose: (row, ctx) => options.choose(row.candidate, ctx), id: row => row.presentation.id, scope: row => row.candidate.scope,
  validate: next => { const t = resolveComposerAutocompleteTrigger({ text: next.text, cursor: next.end }); return t?.kind === 'mention' && t.tokenStart === next.start && t.query === next.query; },
});

/** Shared range/scope admission and key navigation; each domain retains its own rows and delivery. */
export function createAutocompleteKeyboard<T>(options: {
  read: () => ReferenceKeyboardContext | null; publish: (state: { rows: readonly T[]; index: number; id?: string }) => void;
  choose: (row: T, context: ReferenceKeyboardContext, submit: boolean) => boolean | void; dismiss: () => void;
  id: (row: T) => string; scope: (row: T) => ReferenceScope | undefined; validate: (context: ReferenceKeyboardContext) => boolean;
  requireDirectory?: boolean;
}) {
  const requireDirectory = options.requireDirectory !== false;
  const empty = () => ({ rows: [] as readonly T[], index: 0, id: undefined as string | undefined });
  let context: ReferenceKeyboardContext | null = null, state = empty(), preferredID: string | undefined;
  const emit = (next: typeof state) => { state = next; options.publish(state); };
  function sync() {
    const next = options.read();
    const valid = next && next.scope.host && next.scope.draft && (!requireDirectory || next.scope.directory) && Number.isInteger(next.start) && Number.isInteger(next.end) && next.start >= 0 && next.end >= next.start && next.end <= next.text.length && options.validate(next);
    if (!valid || !context || !sameOwner(context, next) || context.owner !== next.owner) { preferredID = undefined; if (state.rows.length || state.id) emit(empty()); }
    return context = valid ? { ...next, scope: { ...next.scope } } : null;
  }
  function rows(owner: ReferenceKeyboardOwner, values: readonly T[], pending = false) {
    const current = sync();
    if (!current || !sameOwner(current, owner)) return;
    const safe = values.filter(r => { const s = options.scope(r); return !!s && sameReferenceScope(s, current.scope); });
    if (!safe.length && pending) { emit(empty()); return; }
    const index = Math.max(0, safe.findIndex(r => options.id(r) === preferredID));
    preferredID = safe[index] ? options.id(safe[index]) : undefined;
    emit({ rows: safe, index, id: preferredID });
  }
  function choose(id: string, submit = true) {
    // Read authoritative text/range/scope again at admission, not at pointer-down or async publish.
    const before = context, current = sync();
    if (!before || !current || !sameOwner(before, current) || before.owner !== current.owner || before.text !== current.text || before.start !== current.start || before.end !== current.end) return false;
    const row = state.rows.find(r => options.id(r) === id), scope = row && options.scope(row);
    if (!row || !scope || !sameReferenceScope(scope, current.scope) || options.choose(row, current, submit) === false) return false;
    sync(); return true;
  }
  function key(k: string) {
    const current = sync();
    if (!current?.editing || !['up', 'down', 'enter', 'tab', 'escape'].includes(k)) return false;
    if (k === 'escape') { options.dismiss(); sync(); return true; }
    if (k === 'enter' || k === 'tab') { if (state.id) choose(state.id, k === 'enter'); return true; }
    if (state.rows.length) { const index = (state.index + (k === 'down' ? 1 : -1) + state.rows.length) % state.rows.length; emit({ ...state, index, id: preferredID = options.id(state.rows[index]) }); }
    return true;
  }
  return { sync, rows, choose, key, state: () => state, clear() { context = null; preferredID = undefined; emit(empty()); } };
}
