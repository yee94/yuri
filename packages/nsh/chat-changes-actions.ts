import { changeGroups, changesSnapshot, nextChangesAuthorityRevision, type ChangesReader } from './chat-changes-model';
import { record } from './model';

type Call = (path: string, method?: string, body?: unknown) => Promise<unknown>;
type ActionState = { pending: boolean; error: string; failedPaths: string[]; success: boolean; committed: boolean; unknown: boolean };
type WriteJournal = { pending: boolean; unknown: boolean; revision?: number; ready?: boolean; restore?: Promise<void>; beforeWrite?: () => Promise<void>; completed?: () => Promise<void>; listeners?: Set<() => void> };
type JournalStorage = { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void>; removeItem: (key: string) => Promise<void> };

const journals = new Map<string, WriteJournal>();
const publishJournal = (j: WriteJournal) => { j.listeners?.forEach(fn => { try { fn(); } catch { /* One retired view cannot block other scope observers. */ } }); };
// Evicting a settled journal must not make a retained reader's older status fresh again.
let retiredRevision = 0;

/** Keep uncertain outcomes across Sheet remounts and Host reconnects. Never evict an unresolved write. */
export function changesWriteJournal(hostID: string, directory: string, storage?: JournalStorage): WriteJournal {
  const key = JSON.stringify([hostID, directory]);
  let journal = journals.get(key);
  if (journal) return journal;
  if (journals.size >= 150) {
    const inactive = [...journals].find(([, e]) => !e.unknown && !e.pending && e.ready !== false && !e.listeners?.size);
    if (inactive) { retiredRevision = Math.max(retiredRevision, inactive[1].revision ?? 0); journals.delete(inactive[0]); }
  }
  // Fail closed if the bounded scope catalog is exhausted.
  journal = { pending: false, unknown: !hostID || journals.size >= 150, revision: retiredRevision };
  if (hostID && journals.size < 150) journals.set(key, journal);
  if (storage && !journal.unknown) {
    const entry = journal, storageKey = `changes-write-v1:${key}`;
    entry.ready = false;
    entry.restore = storage.getItem(storageKey).then(v => { if (v !== null) entry.unknown = true; }, () => { entry.unknown = true; }).then(() => { entry.ready = true; publishJournal(entry); });
    entry.beforeWrite = () => storage.setItem(storageKey, 'pending');
    entry.completed = () => storage.removeItem(storageKey);
  }
  return journal;
}

/** Explicit user actions only. No background retries of possibly completed writes. */
export function createChangesActions(reader: ChangesReader, call: Call, current: () => boolean = reader.current, notify: () => void = () => {}, journal: WriteJournal = { pending: false, unknown: false }) {
  (journal.listeners ??= new Set()).add(notify);
  let state: ActionState = { pending: false, error: '', failedPaths: [], success: false, committed: false, unknown: journal.unknown }, serial = 0;
  const update = (value: Partial<ActionState>) => { state = { ...state, ...value }; notify(); };
  const route = (name: string) => `/api/git/${name}?directory=${encodeURIComponent(reader.source.directory)}`;
  const needsRefresh = () => reader.state().statusAuthorityRevision <= (journal.revision ?? 0);
  const ready = () => current() && reader.source.kind === 'workspace' && !!reader.source.directory.trim() && journal.ready !== false && !journal.pending && !journal.unknown && !needsRefresh() && !state.pending && !reader.state().loading && !reader.state().error && reader.state().snapshot !== null;
  const write = async (name: string, body: unknown, valid: () => boolean) => {
    // Persist BEFORE dispatch. A restart with this marker can only restore read-only uncertainty.
    try { await journal.beforeWrite?.(); } catch (cause) { journal.unknown = true; throw cause; }
    let dispatched = false;
    try {
      if (!valid()) throw Object.assign(new Error('page_operation_stale'), { status: 400 });
      dispatched = true;
      const result = await call(route(name), 'POST', body), res = record(result);
      if (res.success === false) throw Object.assign(new Error(String(res.error || 'Git operation failed')), { status: 400 });
      if (res.success !== true) throw new Error('Invalid Git operation response');
      return result;
    } catch (cause) {
      const status = Number(record(cause).status);
      if (!Number.isInteger(status) || status >= 500) journal.unknown = true;
      throw cause;
    } finally {
      // Every existing reader must adopt a status GET dispatched after this write settled.
      if (dispatched) journal.revision = nextChangesAuthorityRevision();
      if (!journal.unknown) { try { await journal.completed?.(); } catch (cause) { journal.unknown = true; throw cause; } }
    }
  };
  async function run(work: (valid: () => boolean) => Promise<void>) {
    if (!ready()) return false;
    const attempt = ++serial, valid = () => current() && attempt === serial;
    journal.pending = true; publishJournal(journal);
    update({ pending: true, error: '', failedPaths: [], success: false, committed: false });
    try { await work(valid); if (!valid()) return false; update({ success: true }); return true; }
    catch (cause) { if (valid()) update({ error: cause instanceof Error ? cause.message : String(cause) }); return false; }
    finally { if (valid()) await reader.refresh(); journal.pending = false; publishJournal(journal); if (valid()) update({ pending: false, unknown: journal.unknown }); }
  }
  const allowed = (paths: string[], staged?: boolean) => {
    const present = new Set(changeGroups(reader.state().snapshot).filter(g => staged === undefined || g.staged === staged).flatMap(g => g.files.map(f => f.path)));
    return paths.length > 0 && paths.every(p => present.has(p));
  };
  async function syncWork(valid: () => boolean) {
    const value = await call(route('remotes'));
    if (!valid()) return;
    if (!Array.isArray(value)) throw new Error('Invalid Git remotes');
    const remotes = value.map(record).filter(r => typeof r.name === 'string' && r.name), tracking = reader.state().snapshot?.tracking;
    const remote = remotes.find(r => typeof tracking === 'string' && tracking.startsWith(`${r.name}/`)) ?? remotes[0];
    if (!remote) throw new Error('mobile.changes.noRemote');
    await write('fetch', { remote: remote.name }, valid);
    if (!valid()) return;
    const fetched = changesSnapshot(await call(route('status')));
    if (!valid()) return;
    if ((fetched.behind ?? 0) > 0) {
      if (fetched.files.length > 0) throw new Error('gitView.toast.commitOrStashBeforeSync');
      const prefix = `${remote.name}/`;
      await write('pull', { remote: remote.name, ...(fetched.tracking?.startsWith(prefix) ? { branch: fetched.tracking.slice(prefix.length) } : {}), rebase: true }, valid);
    }
    if (valid() && (changesSnapshot(await call(route('status'))).ahead ?? 0) > 0) await write('push', {}, valid);
  }
  return {
    state: () => ({ ...state, unknown: journal.unknown, needsRefresh: needsRefresh(), pending: state.pending || journal.pending || journal.ready === false }),
    move: (paths: string[], staged: boolean) => !ready() || !allowed(paths, staged) ? Promise.resolve(false) : run(async valid => { await write(staged ? 'unstage' : 'stage', { paths: [...new Set(paths)] }, valid); }),
    revert: (paths: string[], confirmed: boolean) => !confirmed || !ready() || !allowed(paths) ? Promise.resolve(false) : run(async valid => {
      const failed: string[] = [], errors: string[] = [];
      // Bound write fanout and stop dispatching when the owner/Host goes away.
      for (const path of new Set(paths)) {
        if (!valid()) return;
        try { await write('revert', { path }, valid); } catch (cause) { if (journal.unknown) throw cause; failed.push(path); errors.push(`${path}: ${cause instanceof Error ? cause.message : String(cause)}`); }
      }
      if (valid() && failed.length) { update({ failedPaths: failed }); throw new Error(errors.join('\n')); }
    }),
    commit(message: string, pushAfter = false) {
      const files = ready() && message.trim() ? changeGroups(reader.state().snapshot).find(g => g.staged)?.files.map(f => f.path) ?? [] : [];
      return !files.length ? Promise.resolve(false) : run(async valid => {
        // Preserve partially staged working changes: do not let commit add them.
        await write('commit', { message: message.trim(), files, stageFiles: [] }, valid);
        if (valid()) update({ committed: true });
        if (valid() && pushAfter) await syncWork(valid);
      });
    },
    sync: () => run(syncWork),
    cancel: () => { serial++; journal.listeners?.delete(notify); update({ pending: false }); },
  };
}
