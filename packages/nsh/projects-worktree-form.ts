import { cleanup, effect, signal, Storage, untracked } from 'nsh';
import { normalizeBranchName, slugifyWorktreeName } from '../ui/src/lib/worktrees/worktreeNames';
import { resolveWorktreeSourceBranchPreference, resolveWorktreeSourceBranchToPersist } from '../ui/src/lib/worktrees/worktreeSourceBranchPreference';
import { generateBranchSlug } from '../ui/src/lib/git/branchNameGenerator';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { record, text } from './model';
import { query } from './runtime';
import { t } from './i18n';
import type { PageOperation } from './page-operations';

type FieldErrors = { branch: string; folder: string; request: string };
const emptyErrors = (): FieldErrors => ({ branch: '', folder: '', request: '' });
const worktreePayload = (i: { mode: 'new' | 'existing'; branch: string; folder: string; startRef?: string }) => ({
  mode: i.mode, worktreeName: slugifyWorktreeName(i.folder),
  ...(i.mode === 'new' ? { branchName: normalizeBranchName(i.branch), ...(i.startRef?.trim() ? { startRef: i.startRef.trim() } : {}) } : { existingBranch: normalizeBranchName(i.branch) }),
});

export function uniqueWorktreeName(taken: ReadonlySet<string>, generate = generateBranchSlug) {
  for (let i = 0; i < 10; i++) { const v = generate(); if (!taken.has(v)) return v; }
  const base = generate(); let n = 1; while (taken.has(`${base}-${n}`)) n++; return `${base}-${n}`;
}
export async function requestWorktree(op: Pick<PageOperation, 'current' | 'request'>, directory: string, input: { branch: string; folder: string; mode: 'new' | 'existing'; startRef?: string }) {
  const body = worktreePayload(input), val = record(await op.request(`/api/git/worktrees/validate?${query(directory)}`, 'POST', body));
  if (!op.current()) return;
  if (val.ok !== true) throw new Error((Array.isArray(val.errors) ? val.errors : []).map(r => text(record(r).message)).filter(Boolean).join('\n') || t('session.newWorktree.error.createWorktreeFailed'));
  const path = text(record(await op.request(`/api/git/worktrees?${query(directory)}`, 'POST', body)).path);
  if (!path) throw new Error(t('session.newWorktree.error.createWorktreeFailed'));
  return path;
}
export async function archiveWorktreeSessions(op: Pick<PageOperation, 'current' | 'request'>, directory: string) {
  const scope = normalizeDirectoryKey(directory), sessions = new Set<string>(), cursors = new Set<string>(); let cursor: string | null = null;
  do {
    if (!op.current()) return false;
    const page = record(await op.request(`/api/session?${query(directory)}&limit=50&order=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
    if (!Array.isArray(page.data)) throw new Error('Invalid worktree session inventory');
    for (const input of page.data) {
      const r = record(input), path = text(record(r.location).directory) || text(r.directory), sid = text(r.id);
      if (!path || !sid) throw new Error('Invalid worktree session identity');
      if (normalizeDirectoryKey(path) === scope && !(Number(record(r.time).archived) > 0)) sessions.add(sid);
    }
    cursor = text(record(page.cursor).next) || null;
    if (cursor && cursors.has(cursor)) throw new Error('Worktree session cursor did not advance');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  const archivedAt = Date.now();
  for (const session of sessions) {
    if (!op.current()) return false;
    const archived = record(record(await op.request(`/api/yuri/sessions/${encodeURIComponent(session)}/archive`, 'PUT', { directory, archivedAt })).session);
    const receipt = record(archived.time).archived;
    if (archived.id !== session || typeof receipt !== 'number' || !Number.isFinite(receipt) || receipt <= 0) throw new Error('Worktree session archive was not confirmed');
  }
  return op.current();
}

/** One open form owns defaults, device preference and bounded, stale-fenced validation. */
export function createWorktreeForm(options: { directory: string; hostKey: string; active: () => boolean; current: () => boolean; capture: () => Pick<PageOperation, 'current' | 'request'>; worktrees: () => Array<{ name: string; branch: string }> | undefined }) {
  const initial = generateBranchSlug(), branch = signal(initial), folder = signal(initial), source = signal(''), existingBranch = signal(''), existingFolder = signal(''), mode = signal<'new' | 'existing'>('new');
  const branches = signal<string[]>([]), currentBranch = signal(''), ready = signal(false), contextError = signal(''), contextLoading = signal(false);
  const errors = signal(emptyErrors()), touched = signal(false), validating = signal(false), submitting = signal(false), confirmedPath = signal(''), retry = signal(0);
  let alive = true, rev = 0, ctxRev = 0, srcRev = 0, namesEdited = false, live = false, valFlight = false, queued: (() => void) | undefined;
  const memoryKey = `worktree-source-v1:${options.hostKey}`, selectedBranch = () => mode() === 'new' ? branch() : existingBranch(), selectedFolder = () => mode() === 'new' ? folder() : existingFolder();
  const active = () => alive && options.active() && options.current(), msg = (f: unknown) => f instanceof Error ? f.message : String(f);

  const reset = () => { rev++; srcRev++; namesEdited = false; const next = generateBranchSlug(); ready.set(false); contextError.set(''); branch.set(next); folder.set(next); source.set(''); existingBranch.set(''); existingFolder.set(''); mode.set('new'); touched.set(false); errors.set(emptyErrors()); confirmedPath.set(''); };
  async function prepare() {
    if (!active() || contextLoading()) return;
    const op = options.capture(), serial = ++ctxRev, srcAtStart = srcRev, valid = () => active() && op.current() && ctxRev === serial;
    contextError.set(''); contextLoading.set(true);
    try {
      const [cat, root, saved] = await Promise.all([op.request(`/api/git/branches?${query(options.directory)}`), op.request(`/api/git/primary-root?${query(options.directory)}`), Storage.getItem(memoryKey)]);
      if (!valid()) return;
      const all = record(cat).all, rootPath = text(record(root).root);
      if (!Array.isArray(all) || !all.every(v => typeof v === 'string') || !rootPath) throw new Error('Invalid worktree branch context');
      const status = record(await op.request(`/api/git/status?${query(rootPath)}`));
      if (typeof status.current !== 'string' && status.current !== null) throw new Error('Invalid root branch status');
      if (!valid()) return;
      branches.set(all); currentBranch.set(text(status.current));
      const pref = resolveWorktreeSourceBranchPreference({ branches: all, rootBranch: text(status.current) || null, savedSourceBranch: saved });
      if (pref.shouldClearSavedSourceBranch) await Storage.removeItem(memoryKey);
      if (!valid()) return;
      if (srcAtStart === srcRev && !source()) source.set(pref.sourceBranch);
      ready.set(true);
    } catch (f) { if (valid()) contextError.set(msg(f)); } finally { if (valid()) contextLoading.set(false); }
  }
  effect(() => { const on = active(); untracked(() => { if (!on) { live = false; ctxRev++; rev++; queued = undefined; contextLoading.set(false); validating.set(false); submitting.set(false); } else if (!live) { live = true; void prepare(); } }); });
  effect(() => { const cat = options.worktrees(), all = branches(); if (active() && cat) untracked(() => { if (namesEdited) return; const taken = new Set([...cat.flatMap(r => [r.name, r.branch]), ...all]); if (taken.has(branch()) || taken.has(folder())) { const next = uniqueWorktreeName(taken); branch.set(next); folder.set(next); } }); });
  effect(() => {
    const on = active(), checked = touched(), loaded = ready(), busy = submitting(), created = confirmedPath();
    const snap = { mode: mode(), branch: selectedBranch(), folder: selectedFolder(), startRef: source() }; retry();
    const serial = ++rev; untracked(() => { queued = undefined; validating.set(false); if (!created && !busy) errors.set(emptyErrors()); });
    if (!on || !checked || !loaded || busy || created) return;
    untracked(() => validating.set(true));
    const op = options.capture(), valid = () => active() && op.current() && rev === serial;
    const run = async () => {
      if (!valid()) return; if (valFlight) { queued = () => { void run(); }; return; }
      const result = emptyErrors();
      if (!normalizeBranchName(snap.branch)) result.branch = t('session.newWorktree.error.branchNameRequired');
      if (!slugifyWorktreeName(snap.folder)) result.folder = t('session.newWorktree.error.worktreeDirectoryRequired');
      if (result.branch || result.folder) { errors.set(result); validating.set(false); return; }
      valFlight = true; validating.set(true);
      try {
        const res = record(await op.request(`/api/git/worktrees/validate?${query(options.directory)}`, 'POST', worktreePayload(snap)));
        if (typeof res.ok !== 'boolean' || (res.ok === false && !Array.isArray(res.errors))) throw new Error('Invalid worktree validation');
        if (res.ok === false) {
          for (const item of res.errors as unknown[]) { const e = record(item), c = text(e.code), d = text(e.message); if (c === 'worktree_exists') result.folder ||= d; else if (c.startsWith('branch_')) result.branch ||= d; else result.request ||= d; }
          if (!result.folder && !result.branch && !result.request) result.request = t('session.newWorktree.error.createWorktreeFailed');
        }
        if (valid()) errors.set(result);
      } catch (f) { if (valid()) errors.set({ ...result, request: msg(f) }); }
      finally { valFlight = false; if (valid()) validating.set(false); const next = queued; queued = undefined; next?.(); }
    };
    const timer = setTimeout(() => { void run(); }, 300);
    cleanup(() => { clearTimeout(timer); if (rev === serial) rev++; queued = undefined; });
  });
  async function submit(create: () => Promise<string | undefined>) {
    if (!active() || !ready() || submitting()) return;
    const remembered = resolveWorktreeSourceBranchToPersist({ mode: mode() === 'new' ? 'new-branch' : 'existing-branch', sourceBranch: source(), selectedBranch: existingBranch(), linkedPr: false });
    const op = options.capture(); rev++; queued = undefined; submitting.set(true); validating.set(false);
    try { const path = confirmedPath() || await create(); if (!path || !active() || !op.current()) return; confirmedPath.set(path); if (remembered) await Storage.setItem(memoryKey, remembered); if (active() && op.current()) return path; }
    catch (f) { if (active() && op.current()) errors.set({ ...emptyErrors(), request: msg(f) }); } finally { if (active() && op.current()) submitting.set(false); }
  }
  cleanup(() => { alive = false; rev++; ctxRev++; queued = undefined; });
  return {
    branch, folder, source, existingBranch, existingFolder, mode, branches, currentBranch, ready, contextError, contextLoading, errors, touched, validating, submitting, confirmedPath, selectedBranch, selectedFolder, reset, prepare, submit,
    retryValidation: () => retry.set(retry() + 1), editBranch: (v: string) => { namesEdited = true; branch.set(v); folder.set(slugifyWorktreeName(v)); touched.set(true); },
    editFolder: (v: string) => { namesEdited = true; (mode() === 'new' ? folder : existingFolder).set(v); touched.set(true); }, selectSource: (v: string) => { srcRev++; source.set(v); touched.set(true); },
    selectExisting: (v: string) => { existingBranch.set(v); existingFolder.set(slugifyWorktreeName(v.replace(/^remotes\//, ''))); touched.set(true); },
  };
}
