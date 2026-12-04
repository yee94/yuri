import { cleanup, computed, effect, host, signal, untracked } from 'nsh';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { app, captureHostRequest } from './state';
import { record, runtimeEventFrom, text } from './model';
import { runtimeScopeFrom, sameRuntimeScope } from './runtime-scope';
import { createPageOperations } from './page-operations';
import { createChangesReader, type ChangesSnapshot, type ChangesSource } from './chat-changes-model';
import { createChangesDraft } from './chat-changes-generation';
import { observeRemoteEvents, type RemoteRuntimeTarget } from './runtime';

type WorkspaceStatus = { snapshot: ChangesSnapshot; at: number };
const workspaceStatusFreshMs = 10_000, workspaceStatusLimit = 32;
// Like Web's project git store: the last authoritative status per Host authorization and
// directory outlives one chat page, so re-entry shows it at once and revalidates only when stale.
const workspaceStatuses = new Map<string, WorkspaceStatus>();
function workspaceStatusKey(directory: string, remote?: RemoteRuntimeTarget) {
  const connection = app.connection();
  return connection ? JSON.stringify([connection.id, connection.authorizationID ?? null, normalizeDirectoryKey(directory), remote ?? null]) : null;
}
export function clearWorkspaceStatusCache() { workspaceStatuses.clear(); }
function rememberWorkspaceStatus(key: string | null, snapshot: ChangesSnapshot | null) {
  if (!key) return;
  workspaceStatuses.delete(key);
  // A confirmed non-Git directory drops the entry; it must not keep showing old changes.
  if (!snapshot) return;
  workspaceStatuses.set(key, { snapshot, at: Date.now() });
  for (const old of workspaceStatuses.keys()) { if (workspaceStatuses.size <= workspaceStatusLimit) break; workspaceStatuses.delete(old); }
}

/** One reader per admitted page operation; display continuity is not read authority. */
export function createChangesOwner(source: ChangesSource, current: () => boolean) {
  const operations = createPageOperations(current, source.remote);
  const draft = createChangesDraft();
  const revision = signal(0);
  let reader = createChangesReader(source, captureHostRequest(), () => false);
  const selectedReader = signal(reader);
  const statusKey = source.kind === 'workspace' ? workspaceStatusKey(source.directory, source.remote) : null;
  let retained: ReturnType<typeof reader.state>['snapshot'] = statusKey ? workspaceStatuses.get(statusKey)?.snapshot ?? null : null;
  let published = retained, publishedGit: boolean | null = null, opening = true;
  const publish = (next: ReturnType<typeof reader.state>) => {
    if (next.gitRepository === false && publishedGit !== false) { publishedGit = false; published = null; rememberWorkspaceStatus(statusKey, null); }
    else if (next.snapshot && next.snapshot !== published) { publishedGit = true; published = next.snapshot; rememberWorkspaceStatus(statusKey, next.snapshot); }
  };
  effect(() => {
    const lane = operations.operation();
    untracked(() => {
      retained = reader.state().gitRepository === false ? null : reader.state().snapshot ?? retained; reader.cancel();
      const next = createChangesReader(source, lane?.request ?? (() => Promise.reject(new Error('page_operation_stale'))), () => lane?.current() === true && current(), () => {
        if (reader === next) publish(next.state());
        revision.set(revision() + 1);
      });
      reader = next;
      selectedReader.set(reader);
      revision.set(revision() + 1);
      if (lane?.current()) {
        // Only the opening lane may reuse a fresh status; a replaced lease or reconnect re-reads.
        const cached = statusKey && opening ? workspaceStatuses.get(statusKey) : undefined;
        const fresh = !source.path && !!cached && cached.snapshot === retained && Date.now() - cached.at < workspaceStatusFreshMs;
        opening = false;
        if (!fresh) void reader.refresh();
        if (source.path) void reader.select(source.path, source.kind === 'workspace' && source.staged === true);
      }
    });
  });
  const state = () => { operations.operation(); revision(); const next = reader.state(); return { ...next, snapshot: next.gitRepository === false ? null : next.snapshot ?? retained }; };
  const snapshot = computed(() => state().snapshot);
  return { get reader() { return selectedReader(); }, state, snapshot, draft };
}

export function workspaceChangesDirectories(directory: string, members?: readonly string[]) {
  const directories = [...new Set(members?.map(normalizeDirectoryKey).filter(Boolean))];
  return directories.length > 1 ? directories : [directory];
}

export function createWorkspaceChangesOwners(source: Extract<ChangesSource, { kind: 'workspace' }>, current: () => boolean) {
  const directories = workspaceChangesDirectories(source.directory, source.workspaceDirectories);
  const requestedDirectory = directories.find(directory => normalizeDirectoryKey(directory) === normalizeDirectoryKey(source.directory));
  const initialDirectory = requestedDirectory ?? directories[0];
  const owners = new Map(directories.map(directory => [directory, createChangesOwner({
    kind: 'workspace', directory, ...(source.remote ? { remote: source.remote } : {}),
    ...(directory === requestedDirectory ? { path: source.path, staged: source.staged, targetLine: source.targetLine } : {}),
  }, current)]));
  const byEventDirectory = new Map(directories.map(directory => [normalizeDirectoryKey(directory), directory]));
  const pending = new Set<ReturnType<typeof createChangesOwner>['reader']>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function refreshFromEvent(event: NonNullable<ReturnType<typeof runtimeEventFrom>>) {
    const type = event.type === 'yuri:session-work' ? text(event.body.type) : event.type;
    const multi = directories.length > 1;
    const terminal = multi && /^session\.(execution\.(succeeded|failed|interrupted)|idle)$/.test(type);
    const topology = multi && (type === 'yuri:worktree-topology-changed' || type.startsWith('worktree.'));
    const reconnect = type === 'reconnected' || multi && type === 'yuri:session-work-ready';
    if (!terminal && !topology && !reconnect && !/^(vcs\.|yuri:git-|yuri:workspace-)/.test(type)) return;
    const eventDirectory = normalizeDirectoryKey(topology ? text(event.body.projectDirectory) || event.directory : event.directory);
    const directory = byEventDirectory.get(eventDirectory);
    if (eventDirectory && !directory && !(terminal && eventDirectory === normalizeDirectoryKey(source.directory))) return;
    const targets = !directory || terminal || topology ? directories : [directory];
    for (const target of targets) {
      const reader = owners.get(target)!.reader;
      if (reader.current()) pending.add(reader);
    }
    if (!timer && pending.size) timer = setTimeout(() => {
      timer = undefined;
      for (const reader of pending) void reader.refresh();
      pending.clear();
    }, 120);
  }
  const unsubscribe = source.remote ? () => {} : host.on('runtime.event', payload => {
    if (!current()) return;
    try { if (!sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), app.runtimeScope())) return; }
    catch { return; }
    const event = runtimeEventFrom(payload);
    if (event?.key === 'global') refreshFromEvent(event);
  });
  if (source.remote) effect(() => {
    const scope = app.runtimeScope();
    if (!scope || !current()) return;
    const stop = observeRemoteEvents(scope, source.remote!, {
      onEvent(event) { refreshFromEvent({ key: 'global', body: event.payload, type: text(event.payload.type), directory: event.directory ?? '' }); },
      onConnected() { for (const { reader } of owners.values()) if (reader.current()) void reader.refresh(); },
    });
    cleanup(stop);
  });
  cleanup(() => { unsubscribe(); if (timer) clearTimeout(timer); pending.clear(); });
  return { directories, requestedDirectory, initialDirectory, owners };
}
