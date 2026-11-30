import { cleanup, computed, effect, host, signal, untracked } from 'nsh';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { app, captureHostRequest } from './state';
import { record, runtimeEventFrom, text } from './model';
import { runtimeScopeFrom, sameRuntimeScope } from './runtime-scope';
import { createPageOperations } from './page-operations';
import { createChangesReader, type ChangesSource } from './chat-changes-model';
import { createChangesDraft } from './chat-changes-generation';

/** One reader per admitted page operation; display continuity is not read authority. */
export function createChangesOwner(source: ChangesSource, current: () => boolean) {
  const operations = createPageOperations(current);
  const draft = createChangesDraft();
  const revision = signal(0);
  let reader = createChangesReader(source, captureHostRequest(), () => false);
  const selectedReader = signal(reader);
  let retained: ReturnType<typeof reader.state>['snapshot'] = null;
  effect(() => {
    const lane = operations.operation();
    untracked(() => {
      retained = reader.state().gitRepository === false ? null : reader.state().snapshot ?? retained; reader.cancel();
      reader = createChangesReader(source, lane?.request ?? (() => Promise.reject(new Error('page_operation_stale'))), () => lane?.current() === true && current(), () => revision.set(revision() + 1));
      selectedReader.set(reader);
      revision.set(revision() + 1);
      if (lane?.current()) {
        void reader.refresh();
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
    kind: 'workspace', directory,
    ...(directory === requestedDirectory ? { path: source.path, staged: source.staged, targetLine: source.targetLine } : {}),
  }, current)]));
  const byEventDirectory = new Map(directories.map(directory => [normalizeDirectoryKey(directory), directory]));
  const pending = new Set<ReturnType<typeof createChangesOwner>['reader']>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = host.on('runtime.event', payload => {
    if (!current()) return;
    try { if (!sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), app.runtimeScope())) return; }
    catch { return; }
    const event = runtimeEventFrom(payload);
    if (!event || event.key !== 'global') return;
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
  });
  cleanup(() => { unsubscribe(); if (timer) clearTimeout(timer); pending.clear(); });
  return { directories, requestedDirectory, initialDirectory, owners };
}
