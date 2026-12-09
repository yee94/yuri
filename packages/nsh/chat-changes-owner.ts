import { cleanup, computed, effect, host, signal, untracked } from 'nsh';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { app, captureHostRequest } from './state';
import { record, runtimeEventFrom, text, type RuntimeEvent } from './model';
import { runtimeScopeFrom, sameRuntimeScope } from './runtime-scope';
import { createScopeLane } from './kit/scope';
import { createChangesReader, type ChangesSnapshot, type ChangesSource } from './chat-changes-model';
import { createChangesDraft } from './chat-changes-generation';
import { observeRemoteEvents, type RemoteRuntimeTarget } from './runtime';

const workspaceStatusFreshMs = 10_000, workspaceStatusLimit = 32;
// Like Web's project git store: the last authoritative status per Host authorization and
// directory outlives one chat page, so re-entry shows it at once and revalidates only when stale.
const workspaceStatuses = new Map<string, { snapshot: ChangesSnapshot; at: number }>();
const workspaceStatusKey = (directory: string, remote?: RemoteRuntimeTarget) => { const c = app.connection(); return c ? JSON.stringify([c.id, c.authorizationID ?? null, normalizeDirectoryKey(directory), remote ?? null]) : null; };
export const clearWorkspaceStatusCache = () => { workspaceStatuses.clear(); };
function rememberWorkspaceStatus(key: string | null, snapshot: ChangesSnapshot | null) {
  if (!key) return;
  workspaceStatuses.delete(key);
  // A confirmed non-Git directory drops the entry; it must not keep showing old changes.
  if (!snapshot) return;
  workspaceStatuses.set(key, { snapshot, at: Date.now() });
  for (const old of workspaceStatuses.keys()) { if (workspaceStatuses.size <= workspaceStatusLimit) break; workspaceStatuses.delete(old); }
}

export type ChangesOwnerOptions = {
  /** Reuse a still-fresh (<10s) workspace status snapshot when resuming under the exact same Host lease. */
  reuseFreshOnResume?: boolean;
};

/** One reader per admitted page operation; display continuity is not read authority. */
export function createChangesOwner(source: ChangesSource, current: () => boolean, options?: ChangesOwnerOptions) {
  const operations = createScopeLane({ active: current, remote: source.remote }), draft = createChangesDraft(), revision = signal(0);
  let reader = createChangesReader(source, captureHostRequest(), () => false);
  const selectedReader = signal(reader), statusKey = source.kind === 'workspace' ? workspaceStatusKey(source.directory, source.remote) : null;
  let retained: ReturnType<typeof reader.state>['snapshot'] = statusKey ? workspaceStatuses.get(statusKey)?.snapshot ?? null : null;
  let published = retained, publishedGit: boolean | null = null, opening = true, lastScopeSig: string | null = null;
  const publish = (next: ReturnType<typeof reader.state>) => {
    if (next.gitRepository === false && publishedGit !== false) { publishedGit = false; published = null; rememberWorkspaceStatus(statusKey, null); }
    else if (next.snapshot && next.snapshot !== published) { publishedGit = true; published = next.snapshot; rememberWorkspaceStatus(statusKey, next.snapshot); }
  };
  effect(() => {
    const lane = operations.lane();
    untracked(() => {
      retained = reader.state().gitRepository === false ? null : reader.state().snapshot ?? retained; reader.cancel();
      const next = createChangesReader(source, lane?.request ?? (() => Promise.reject(new Error('page_operation_stale'))), () => lane?.current() === true && current(), () => { if (reader === next) publish(next.state()); revision.set(revision() + 1); });
      reader = next; selectedReader.set(reader); revision.set(revision() + 1);
      if (lane?.current()) {
        // Opening — and opt-in same-lease warm resume — may reuse a fresh status;
        // explicit re-entry without opt-in or a replaced Host lease always re-reads.
        const scopeSig = lane.scope ? `${lane.scope.hostID}\0${lane.scope.lease}` : '';
        const sameLeaseResume = options?.reuseFreshOnResume === true && !opening && lastScopeSig !== null && scopeSig === lastScopeSig;
        const canReuseFresh = opening || sameLeaseResume;
        const cached = statusKey && canReuseFresh ? workspaceStatuses.get(statusKey) : undefined;
        const fresh = !source.path && !!cached && cached.snapshot === retained && Date.now() - cached.at < workspaceStatusFreshMs;
        opening = false;
        lastScopeSig = scopeSig;
        if (!fresh) void reader.refresh();
        if (source.path) void reader.select(source.path, source.kind === 'workspace' && source.staged === true);
      }
    });
  });
  const state = () => { operations.lane(); revision(); const next = reader.state(); return { ...next, snapshot: next.gitRepository === false ? null : next.snapshot ?? retained }; };
  return { get reader() { return selectedReader(); }, state, snapshot: computed(() => state().snapshot), draft };
}

export function workspaceChangesDirectories(directory: string, members?: readonly string[]) {
  const directories = [...new Set(members?.map(normalizeDirectoryKey).filter(Boolean))];
  return directories.length > 1 ? directories : [directory];
}

export function createWorkspaceChangesOwners(source: Extract<ChangesSource, { kind: 'workspace' }>, current: () => boolean, options?: ChangesOwnerOptions) {
  const directories = workspaceChangesDirectories(source.directory, source.workspaceDirectories);
  const requestedDirectory = directories.find(d => normalizeDirectoryKey(d) === normalizeDirectoryKey(source.directory)), initialDirectory = requestedDirectory ?? directories[0];
  const owners = new Map(directories.map(directory => [directory, createChangesOwner({ kind: 'workspace', directory, ...(source.remote ? { remote: source.remote } : {}), ...(directory === requestedDirectory ? { path: source.path, staged: source.staged, targetLine: source.targetLine } : {}) }, current, options)]));
  const byEventDirectory = new Map(directories.map(d => [normalizeDirectoryKey(d), d])), pending = new Set<ReturnType<typeof createChangesOwner>['reader']>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refreshFromEvent = (event: RuntimeEvent) => {
    const type = event.type === 'yuri:session-work' ? text(event.body.type) : event.type, multi = directories.length > 1;
    const terminal = multi && /^session\.(execution\.(succeeded|failed|interrupted)|idle)$/.test(type);
    const topology = multi && (type === 'yuri:worktree-topology-changed' || type.startsWith('worktree.'));
    const reconnect = type === 'reconnected' || (multi && type === 'yuri:session-work-ready');
    if (!terminal && !topology && !reconnect && !/^(vcs\.|yuri:git-|yuri:workspace-)/.test(type)) return;
    const eventDir = normalizeDirectoryKey(topology ? text(event.body.projectDirectory) || event.directory : event.directory), dir = byEventDirectory.get(eventDir);
    if (eventDir && !dir && !(terminal && eventDir === normalizeDirectoryKey(source.directory))) return;
    for (const target of !dir || terminal || topology ? directories : [dir]) { const r = owners.get(target)!.reader; if (r.current()) pending.add(r); }
    if (!timer && pending.size) timer = setTimeout(() => { timer = undefined; for (const r of pending) void r.refresh(); pending.clear(); }, 120);
  };
  const unsubscribe = source.remote ? () => {} : host.on('runtime.event', payload => {
    if (!current()) return;
    try { if (!sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), app.runtimeScope())) return; } catch { return; }
    const event = runtimeEventFrom(payload);
    if (event?.key === 'global') refreshFromEvent(event);
  });
  if (source.remote) effect(() => {
    const scope = app.runtimeScope();
    if (!scope || !current()) return;
    cleanup(observeRemoteEvents(scope, source.remote!, {
      onEvent: e => refreshFromEvent({ key: 'global', body: e.payload, type: text(e.payload.type), directory: e.directory ?? '' }),
      onConnected: () => { for (const { reader } of owners.values()) if (reader.current()) void reader.refresh(); },
    }));
  });
  cleanup(() => { unsubscribe(); if (timer) clearTimeout(timer); pending.clear(); });
  return { directories, requestedDirectory, initialDirectory, owners };
}
