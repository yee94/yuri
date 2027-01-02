import { signal, untracked, type Signal } from 'nsh';
import { createBtwGenerate, createBtwOwner, type BtwOwner } from './chat-btw-model';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { bindRemoteRequest, bindRequest, type RemoteRuntimeTarget } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { isSwarmRemoteTarget, parseSwarmScopeGeneration } from './swarm-catalog-client';
import { app, resolveActiveHostRuntime } from './state';
import {
  desktopOpenContextTab,
  desktopScopedTabId,
  desktopState,
  registerDesktopLifecycleHooks,
  useDesktopWindowState,
} from './desktop-state';

export type DesktopBtwModelBadge = Readonly<{
  providerID?: string;
  modelID: string;
  label: string;
}>;

export type DesktopBtwEntry = {
  windowId: string;
  sessionId: string;
  directory: string;
  runtime: RuntimeScope;
  remote?: RemoteRuntimeTarget;
  request: ReturnType<typeof bindRequest>;
  owner: BtwOwner;
  revision: Signal<number>;
  hasTurns: Signal<boolean>;
  model: Signal<DesktopBtwModelBadge | undefined>;
  focusNonce: Signal<number>;
  alive: boolean;
};

const entriesByWindow = new Map<string, Map<string, DesktopBtwEntry>>();
const registryRevision = signal(0);

function resolveWindowId(explicit?: string): string {
  return explicit?.trim() || useDesktopWindowState().windowId;
}

export function desktopBtwTabId(sessionId: string, remote?: RemoteRuntimeTarget): string {
  const scope = isSwarmRemoteTarget(remote) ? `${remote?.scopeGeneration ?? ''}:` : '';
  return desktopScopedTabId(`btw:${scope}${sessionId.trim()}`, remote);
}

function btwRequest(runtime: RuntimeScope, sessionId: string, remote?: RemoteRuntimeTarget): ReturnType<typeof bindRequest> {
  if (!remote) return bindRequest(runtime);
  if (!isSwarmRemoteTarget(remote)) return bindRemoteRequest(runtime, remote);
  const request = bindRequest(runtime);
  const { accountScope, writerEpoch } = parseSwarmScopeGeneration(remote.scopeGeneration);
  return (_path, _method, body) => request('/api/yuri/swarm/catalog/session/generate', 'POST', {
    sid: sessionId, accountScope, writerEpoch, deviceId: remote.hostId, gatewayId: remote.instanceId,
    prompt: (body as { prompt: string }).prompt,
  });
}

function getWindowEntries(windowId: string): Map<string, DesktopBtwEntry> {
  let map = entriesByWindow.get(windowId);
  if (!map) {
    map = new Map();
    entriesByWindow.set(windowId, map);
  }
  return map;
}

function retireEntry(entry: DesktopBtwEntry): void {
  entry.alive = false;
  entry.owner.retire();
}

export function getOrCreateDesktopBtwEntry(options: {
  windowId: string;
  sessionId: string;
  directory: string;
  runtime: RuntimeScope;
  remote?: RemoteRuntimeTarget;
  model?: DesktopBtwModelBadge;
}): DesktopBtwEntry {
  const sessionId = options.sessionId.trim();
  const tabId = desktopBtwTabId(sessionId, options.remote);
  const map = getWindowEntries(options.windowId);
  const existing = map.get(tabId);
  if (existing?.alive && existing.directory === options.directory && sameRuntimeScope(existing.runtime, options.runtime)) {
    if (options.remote && existing.remote?.scopeGeneration !== options.remote.scopeGeneration) {
      // A reconnect to the same instance keeps the draft and history, never the old request.
      existing.remote = options.remote;
      existing.request = btwRequest(options.runtime, sessionId, options.remote);
      if (existing.owner.snapshot().turns.at(-1)?.status === 'pending') existing.owner.cancel();
    }
    if (options.model) existing.model.set(options.model);
    return existing;
  }
  if (existing) {
    retireEntry(existing);
    map.delete(tabId);
  }

  let serial = 0;
  const revision = signal(0);
  const hasTurns = signal(false);
  const model = signal<DesktopBtwModelBadge | undefined>(options.model);
  const focusNonce = signal(0);
  const scope = { runtime: options.runtime, sessionID: sessionId, directory: options.directory };
  const runtimeScope = resolveActiveHostRuntime()?.runtimeScope ?? app.runtimeScope;
  const current = () => created.alive && sameRuntimeScope(untracked(runtimeScope), options.runtime);
  const owner = createBtwOwner(
    scope,
    createBtwGenerate(scope, (path, method, body) => created.request(path, method, body)),
    current,
    () => {
      if (created.alive && !untracked(hasTurns) && created.owner.snapshot().turns.length) hasTurns.set(true);
      revision.set(++serial);
    },
  );
  const created: DesktopBtwEntry = {
    windowId: options.windowId,
    sessionId,
    directory: options.directory,
    runtime: options.runtime,
    remote: options.remote,
    request: btwRequest(options.runtime, sessionId, options.remote),
    owner,
    revision,
    hasTurns,
    model,
    focusNonce,
    alive: true,
  };
  map.set(tabId, created);
  registryRevision.set(untracked(registryRevision) + 1);
  return created;
}

/** True when the target (or current window's active chat) supports opening a BTW side conversation. */
export function desktopCanOpenBtw(target?: ChatTarget | null): boolean {
  const resolved = target !== undefined ? target : desktopState.activeChat();
  return Boolean(
    resolved &&
      resolved.kind === 'session' &&
      resolved.id.trim() &&
      app.runtimeScope(),
  );
}

/** Syncs the active session's model badge into an open desktop BTW entry when available. */
export function desktopSyncBtwModel(
  target: ChatTarget,
  model: DesktopBtwModelBadge | undefined,
  windowId?: string,
): void {
  const entry = entriesByWindow.get(resolveWindowId(windowId))?.get(desktopBtwTabId(target.id, target.remote));
  if (entry && entry.alive) entry.model.set(model);
}

/**
 * Opens or focuses the desktop Workbench BTW tab for a session, optionally staging a
 * selected quote or submitting an initial `/btw <question>` prompt.
 */
export function desktopOpenBtw(options: {
  target: ChatTarget;
  quote?: string;
  question?: string;
  model?: DesktopBtwModelBadge;
  windowId?: string;
}): boolean {
  const { id, directory, remote, kind } = options.target;
  const sessionId = id.trim();
  const runtime = untracked(app.runtimeScope);
  if (kind !== 'session' || !sessionId || !runtime) return false;
  const windowId = resolveWindowId(options.windowId);
  const entry = getOrCreateDesktopBtwEntry({
    windowId,
    sessionId,
    directory,
    remote,
    runtime,
    model: options.model,
  });

  let ok = false;
  if (options.quote?.trim()) {
    ok = entry.owner.addQuote(options.quote);
  } else if (options.question?.trim()) {
    ok = entry.owner.acceptIntent(options.question);
  } else {
    ok = entry.owner.open();
  }
  if (!ok) return false;

  entry.focusNonce.set(untracked(entry.focusNonce) + 1);
  desktopOpenContextTab({
    id: desktopBtwTabId(sessionId, remote),
    kind: 'btw',
    title: t('chat.btw.title'),
    sessionId,
    directory,
    remote,
  });
  return true;
}

/** Keep submitted conversations available for the sidebar until host reset or window disposal. */
function desktopCloseBtwForTab(tabId: string, windowId?: string): void {
  const id = resolveWindowId(windowId);
  const map = entriesByWindow.get(id);
  const entry = map?.get(tabId);
  if (!entry) return;
  if (untracked(entry.hasTurns)) {
    if (entry.owner.snapshot().turns.at(-1)?.status === 'pending') entry.owner.cancel();
    return;
  }
  map!.delete(tabId);
  retireEntry(entry);
  registryRevision.set(untracked(registryRevision) + 1);
}

/** Clears every BTW conversation in the given window (e.g. host switch or panel teardown). */
export function desktopResetBtwState(windowId?: string): void {
  const id = resolveWindowId(windowId);
  const map = entriesByWindow.get(id);
  if (!map || map.size === 0) return;
  for (const entry of map.values()) retireEntry(entry);
  map.clear();
  registryRevision.set(untracked(registryRevision) + 1);
}

function desktopDisposeBtwWindow(windowId: string): void {
  const id = windowId.trim();
  if (!id) return;
  const map = entriesByWindow.get(id);
  if (map) {
    for (const entry of map.values()) retireEntry(entry);
    map.clear();
    entriesByWindow.delete(id);
    registryRevision.set(untracked(registryRevision) + 1);
  }
}

/** Reads an active desktop BTW entry for tests and Workbench panel rendering. */
export function getDesktopBtwEntry(sessionId: string, windowId?: string, remote?: RemoteRuntimeTarget): DesktopBtwEntry | null {
  registryRevision();
  const entry = entriesByWindow.get(resolveWindowId(windowId))?.get(desktopBtwTabId(sessionId, remote));
  return entry && entry.alive ? entry : null;
}

registerDesktopLifecycleHooks({
  onContextTabClose: (windowId, tabId) => desktopCloseBtwForTab(tabId, windowId),
  onHostReset: windowId => desktopResetBtwState(windowId),
  onWindowDispose: windowId => desktopDisposeBtwWindow(windowId),
});
