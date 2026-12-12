import { cleanup, untracked } from 'nsh';
import { createActive } from './kit/scope';
import { createRuntimeEvent, createTimeout } from './kit/primitives';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';

export const GUI_PLUGIN_LIVE_EVENTS = [
  'yuri:plugins-changed',
  'plugin.updated',
  'config.updated',
] as const;

type GuiPluginChangeListener = (scope: RuntimeScope) => void;

const localChangeListeners = new Set<GuiPluginChangeListener>();

/** Notify mounted NSH GUI plugin hosts and catalogs that plugins changed for this Host lease. */
export function notifyGuiPluginsChanged(rawScope: RuntimeScope | null | undefined): void {
  const scope = runtimeScopeFrom(rawScope);
  if (!scope) return;
  for (const listener of [...localChangeListeners]) {
    try {
      listener(scope);
    } catch {
      /* One failing listener must not block sibling GUI plugin hosts. */
    }
  }
}

export function subscribeGuiPluginsChanged(listener: GuiPluginChangeListener): () => void {
  localChangeListeners.add(listener);
  return () => {
    localChangeListeners.delete(listener);
  };
}

/**
 * Scope-fenced, debounced subscriber that coalesces Gateway SSE `yuri:plugins-changed`
 * events and local NSH plugin-settings mutations into one refresh per Host lease burst.
 */
export function observeGuiPluginLiveRefresh(options: {
  scope: () => RuntimeScope | null;
  active?: () => boolean;
  debounceMs?: number;
  onRefresh: (scope: RuntimeScope) => void;
}): void {
  const isActive = createActive(options.active, false);
  const debounceMs = options.debounceMs ?? 120;
  const timer = createTimeout();
  let pendingScope: RuntimeScope | null = null;

  const flush = () => {
    timer.clear();
    const target = pendingScope;
    pendingScope = null;
    if (!target || !isActive()) return;
    const current = untracked(options.scope);
    if (!sameRuntimeScope(target, current)) return;
    options.onRefresh(target);
  };

  const schedule = (candidate: RuntimeScope | null) => {
    if (!candidate || !isActive()) return;
    const current = untracked(options.scope);
    if (!sameRuntimeScope(candidate, current)) return;
    pendingScope = candidate;
    if (debounceMs <= 0) {
      flush();
      return;
    }
    if (!untracked(timer.active)) {
      timer.schedule(flush, debounceMs);
    }
  };

  createRuntimeEvent(
    {
      events: GUI_PLUGIN_LIVE_EVENTS,
      key: 'global',
      debounceMs: 0,
      active: isActive,
    },
    () => {
      schedule(untracked(options.scope));
    },
  );

  cleanup(
    subscribeGuiPluginsChanged(changedScope => {
      schedule(changedScope);
    }),
  );

  cleanup(() => {
    pendingScope = null;
    timer.clear();
  });
}
