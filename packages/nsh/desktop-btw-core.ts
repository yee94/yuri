import { signal, untracked, type Signal } from 'nsh';
import { createBtwGenerate, createBtwOwner, type BtwOwner } from './chat-btw-model';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { bindRequest } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app } from './state';
import {
  desktopOpenContextTab,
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
  owner: BtwOwner;
  revision: Signal<number>;
  model: Signal<DesktopBtwModelBadge | undefined>;
  focusNonce: Signal<number>;
  alive: boolean;
};

const entriesByWindow = new Map<string, Map<string, DesktopBtwEntry>>();
const registryRevision = signal(0);

function resolveWindowId(explicit?: string): string {
  return explicit?.trim() || useDesktopWindowState().windowId;
}

export function desktopBtwTabId(sessionId: string): string {
  return `btw:${sessionId.trim()}`;
}

function sessionIdFromDesktopBtwTabId(tabId: string): string | null {
  if (!tabId.startsWith('btw:')) return null;
  const sessionId = tabId.slice(4).trim();
  return sessionId || null;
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
  model?: DesktopBtwModelBadge;
}): DesktopBtwEntry {
  const sessionId = options.sessionId.trim();
  const map = getWindowEntries(options.windowId);
  const existing = map.get(sessionId);
  if (existing && existing.alive && sameRuntimeScope(existing.runtime, options.runtime)) {
    if (options.model) existing.model.set(options.model);
    return existing;
  }
  if (existing) {
    retireEntry(existing);
    map.delete(sessionId);
  }

  let serial = 0;
  const revision = signal(0);
  const model = signal<DesktopBtwModelBadge | undefined>(options.model);
  const focusNonce = signal(0);
  const scope = { runtime: options.runtime, sessionID: sessionId, directory: options.directory };
  let entryRef: DesktopBtwEntry | null = null;
  const current = () =>
    Boolean(entryRef?.alive) && sameRuntimeScope(untracked(app.runtimeScope), options.runtime);
  const owner = createBtwOwner(
    scope,
    createBtwGenerate(scope, bindRequest(options.runtime)),
    current,
    () => revision.set(++serial),
  );
  const created: DesktopBtwEntry = {
    windowId: options.windowId,
    sessionId,
    directory: options.directory,
    runtime: options.runtime,
    owner,
    revision,
    model,
    focusNonce,
    alive: true,
  };
  entryRef = created;
  map.set(sessionId, created);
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
      !resolved.remote &&
      app.runtimeScope(),
  );
}

/** Syncs the active session's model badge into an open desktop BTW entry when available. */
export function desktopSyncBtwModel(
  sessionId: string,
  model: DesktopBtwModelBadge | undefined,
  windowId?: string,
): void {
  const entry = entriesByWindow.get(resolveWindowId(windowId))?.get(sessionId.trim());
  if (entry && entry.alive) entry.model.set(model);
}

/**
 * Opens or focuses the desktop Workbench BTW tab for a session, optionally staging a
 * selected quote or submitting an initial `/btw <question>` prompt.
 */
export function desktopOpenBtw(options: {
  sessionId: string;
  directory: string;
  quote?: string;
  question?: string;
  model?: DesktopBtwModelBadge;
  windowId?: string;
}): boolean {
  const sessionId = options.sessionId.trim();
  const runtime = untracked(app.runtimeScope);
  if (!sessionId || !runtime) return false;
  const windowId = resolveWindowId(options.windowId);
  const entry = getOrCreateDesktopBtwEntry({
    windowId,
    sessionId,
    directory: options.directory,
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
    id: desktopBtwTabId(sessionId),
    kind: 'btw',
    title: t('chat.btw.title'),
    sessionId,
    directory: options.directory,
  });
  return true;
}

/** Closes and clears the BTW side conversation when its context tab is closed. */
function desktopCloseBtwForTab(tabId: string, windowId?: string): void {
  const sessionId = sessionIdFromDesktopBtwTabId(tabId);
  if (!sessionId) return;
  const id = resolveWindowId(windowId);
  const map = entriesByWindow.get(id);
  const entry = map?.get(sessionId);
  if (!entry) return;
  map!.delete(sessionId);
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
export function getDesktopBtwEntry(sessionId: string, windowId?: string): DesktopBtwEntry | null {
  registryRevision();
  const entry = entriesByWindow.get(resolveWindowId(windowId))?.get(sessionId.trim());
  return entry && entry.alive ? entry : null;
}

registerDesktopLifecycleHooks({
  onContextTabClose: (windowId, tabId) => desktopCloseBtwForTab(tabId, windowId),
  onHostReset: windowId => desktopResetBtwState(windowId),
  onWindowDispose: windowId => desktopDisposeBtwWindow(windowId),
});
