import { cleanup, computed, effect, signal, untracked } from 'nsh';
import {
  resolveOpencodeEffectivePermissions,
  type ResolvedOpencodePermissions,
} from '../ui/src/sync/permission-rules';
import { createQueryClient } from './kit';
import { record, text, unwrap, type Row, type RuntimeEvent } from './model';
import { query, type RemoteRuntimeTarget } from './runtime';
import { app, captureHostOperation, resolveActiveHostRuntime, type ActiveHostRuntime } from './state';

type PolicyStore = {
  scope: string;
  sessions: Record<string, boolean>;
  ready: boolean;
  supported: boolean;
  loadFailed: boolean;
};

type DirectoryRulesStore = {
  key: string;
  agentsRaw?: unknown;
  configRaw?: unknown;
  hasAgents: boolean;
  hasConfig: boolean;
};

type ActiveDirectoryObserver = {
  scope: string;
  directory: string;
  rt: ActiveHostRuntime | null;
  remote?: RemoteRuntimeTarget;
  count: number;
};

const POLICY_CACHE_MAX = 16;
const DIRECTORY_CACHE_MAX = 32;
const DIRECTORY_STALE_MS = 30_000;

const resolveRuntime = (): ActiveHostRuntime | null =>
  typeof resolveActiveHostRuntime === 'function' ? resolveActiveHostRuntime() : null;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const connectionScope = (
  connection: { id: string; url: string; authorizationID?: string | null } | null,
  remote?: RemoteRuntimeTarget,
) => {
  if (!connection) return '';
  return JSON.stringify(
    remote
      ? [connection.id, connection.url, connection.authorizationID ?? null, remote.hubId, remote.hostId, remote.instanceId]
      : [connection.id, connection.url, connection.authorizationID ?? null],
  );
};

const hostScope = (rt: ActiveHostRuntime | null, remote?: RemoteRuntimeTarget) =>
  connectionScope(rt ? rt.connection() : app.connection(), remote);

const captureFor = (rt: ActiveHostRuntime | null, remote?: RemoteRuntimeTarget) =>
  rt ? rt.captureHostOperation(remote) : captureHostOperation(remote);

const emptyPolicy = (scope: string): PolicyStore => ({
  scope,
  sessions: {},
  ready: false,
  supported: true,
  loadFailed: false,
});

const emptyDirectoryRules = (key: string): DirectoryRulesStore => ({
  key,
  hasAgents: false,
  hasConfig: false,
});

const policyStores = signal<Record<string, PolicyStore>>({});
const directoryStores = signal<Record<string, DirectoryRulesStore>>({});
const policyReads = createQueryClient({ maxEntries: POLICY_CACHE_MAX });
const directoryReads = createQueryClient({ maxEntries: DIRECTORY_CACHE_MAX });
const policyObservers = new Map<string, { rt: ActiveHostRuntime | null; remote?: RemoteRuntimeTarget; count: number }>();
const directoryObservers = new Map<string, ActiveDirectoryObserver>();

function setPolicyStore(scope: string, next: PolicyStore) {
  if (!scope) return;
  const current = policyStores();
  const entries = Object.entries(current);
  const pruned =
    entries.length >= POLICY_CACHE_MAX && !(scope in current)
      ? Object.fromEntries(entries.slice(1))
      : { ...current };
  pruned[scope] = next;
  policyStores.set(pruned);
}

function setDirectoryStore(key: string, next: DirectoryRulesStore) {
  if (!key) return;
  const current = directoryStores();
  const entries = Object.entries(current);
  const pruned =
    entries.length >= DIRECTORY_CACHE_MAX && !(key in current)
      ? Object.fromEntries(entries.slice(1))
      : { ...current };
  pruned[key] = next;
  directoryStores.set(pruned);
}

/**
 * Parse `/api/permission-auto-accept` or `yuri:permission-auto-accept.updated` payloads.
 * Returns `null` when the payload does not carry a valid `sessions` map (e.g. legacy hosts).
 */
export function parsePermissionAutoAcceptSessions(raw: unknown): Record<string, boolean> | null {
  const unwrapped = unwrap(raw);
  if (!isPlainObject(unwrapped) || !isPlainObject(unwrapped.sessions)) return null;
  const sessions: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(unwrapped.sessions)) {
    if (typeof value === 'boolean') sessions[key] = value;
  }
  return sessions;
}

/**
 * Mirrors Gateway `makePermissionAutoAccept.isAutoAccepting`:
 * nearest explicit boolean along the `sessionID -> parentID` chain wins; default is `true`.
 */
export function resolveSessionPermissionAutoAccept(
  sessions: Readonly<Record<string, boolean>>,
  sessionID: string,
  getParentID?: (id: string) => string | null | undefined,
): boolean {
  const seen = new Set<string>();
  let current: string | null = sessionID.trim() || null;
  while (current && !seen.has(current)) {
    if (Object.prototype.hasOwnProperty.call(sessions, current)) {
      return sessions[current] === true;
    }
    seen.add(current);
    const parent = getParentID?.(current);
    current = typeof parent === 'string' && parent.trim() ? parent.trim() : null;
  }
  return true;
}

function adoptPolicy(scope: string, sessions: Record<string, boolean>) {
  setPolicyStore(scope, {
    scope,
    sessions,
    ready: true,
    supported: true,
    loadFailed: false,
  });
}

function loadPolicy(force: boolean, rt: ActiveHostRuntime | null, remote?: RemoteRuntimeTarget): Promise<void> {
  const scope = hostScope(rt, remote);
  if (!scope) return Promise.resolve();
  return policyReads
    .fetch(
      [scope],
      async () => {
        const operation = captureFor(rt, remote);
        if (!operation.current()) throw new Error('permission_auto_accept_stale');
        try {
          const raw = await operation.request('/api/permission-auto-accept');
          if (scope !== hostScope(rt, remote)) throw new Error('permission_auto_accept_stale');
          const sessions = parsePermissionAutoAcceptSessions(raw);
          if (!sessions) {
            setPolicyStore(scope, {
              ...(policyStores()[scope] ?? emptyPolicy(scope)),
              ready: true,
              supported: false,
              loadFailed: false,
            });
            return true;
          }
          adoptPolicy(scope, sessions);
          return true;
        } catch (error) {
          if (scope !== hostScope(rt, remote) || !operation.current()) {
            throw new Error('permission_auto_accept_stale');
          }
          const status = record(error).status;
          const unsupported = status === 404 || status === 501;
          const prev = policyStores()[scope] ?? emptyPolicy(scope);
          setPolicyStore(scope, {
            ...prev,
            ready: unsupported ? true : prev.ready,
            supported: unsupported ? false : prev.supported,
            loadFailed: !unsupported,
          });
          if (!unsupported) throw error;
          return true;
        }
      },
      { force, staleTime: Number.POSITIVE_INFINITY },
    )
    .then(
      () => {},
      () => {},
    );
}

function directoryKey(scope: string, directory: string) {
  return JSON.stringify([scope, directory.trim()]);
}

function loadDirectoryRules(
  force: boolean,
  directory: string,
  rt: ActiveHostRuntime | null,
  remote?: RemoteRuntimeTarget,
): Promise<void> {
  const scope = hostScope(rt, remote);
  const trimmedDir = directory.trim();
  if (!scope || !trimmedDir) return Promise.resolve();
  const key = directoryKey(scope, trimmedDir);
  return directoryReads
    .fetch(
      [key],
      async () => {
        const operation = captureFor(rt, remote);
        if (!operation.current()) throw new Error('permission_rules_stale');
        const suffix = query(trimmedDir);
        const [agentsRes, configRes] = await Promise.allSettled([
          operation.request(`/api/agent?${suffix}`),
          operation.request(`/api/config?${suffix}`),
        ]);
        if (scope !== hostScope(rt, remote) || !operation.current()) {
          throw new Error('permission_rules_stale');
        }
        const prev = directoryStores()[key] ?? emptyDirectoryRules(key);
        const nextAgents = agentsRes.status === 'fulfilled' ? agentsRes.value : prev.agentsRaw;
        const nextConfig = configRes.status === 'fulfilled' ? configRes.value : prev.configRaw;
        const hasAgents = agentsRes.status === 'fulfilled' || prev.hasAgents;
        const hasConfig = configRes.status === 'fulfilled' || prev.hasConfig;
        if (!hasAgents && !hasConfig) {
          throw new Error('permission_rules_unavailable');
        }
        setDirectoryStore(key, {
          key,
          agentsRaw: nextAgents,
          configRaw: nextConfig,
          hasAgents,
          hasConfig,
        });
        return true;
      },
      { force, staleTime: DIRECTORY_STALE_MS },
    )
    .then(
      () => {},
      () => {},
    );
}

function retainPolicy(rt: ActiveHostRuntime | null, remote?: RemoteRuntimeTarget) {
  const scope = hostScope(rt, remote);
  if (scope) {
    const existing = policyObservers.get(scope);
    if (existing) {
      existing.count += 1;
      existing.rt = rt;
      existing.remote = remote;
    } else {
      policyObservers.set(scope, { rt, remote, count: 1 });
    }
    void loadPolicy(false, rt, remote);
  }
  let released = false;
  return () => {
    if (released || !scope) return;
    released = true;
    const existing = policyObservers.get(scope);
    if (!existing) return;
    if (existing.count <= 1) policyObservers.delete(scope);
    else existing.count -= 1;
  };
}

function retainDirectoryRules(directory: string, rt: ActiveHostRuntime | null, remote?: RemoteRuntimeTarget) {
  const scope = hostScope(rt, remote);
  const trimmedDir = directory.trim();
  const key = scope && trimmedDir ? directoryKey(scope, trimmedDir) : '';
  if (key) {
    const existing = directoryObservers.get(key);
    if (existing) {
      existing.count += 1;
      existing.rt = rt;
      existing.remote = remote;
    } else {
      directoryObservers.set(key, { scope, directory: trimmedDir, rt, remote, count: 1 });
    }
    void loadDirectoryRules(false, trimmedDir, rt, remote);
  }
  let released = false;
  return () => {
    if (released || !key) return;
    released = true;
    const existing = directoryObservers.get(key);
    if (!existing) return;
    if (existing.count <= 1) directoryObservers.delete(key);
    else existing.count -= 1;
  };
}

function refreshDirectoriesForScope(scope: string, directory?: string) {
  const normalizedDir = directory?.trim();
  for (const [key, observer] of directoryObservers.entries()) {
    if (observer.scope !== scope) continue;
    if (normalizedDir && observer.directory !== normalizedDir) continue;
    directoryReads.invalidateQueries([key]);
    void loadDirectoryRules(true, observer.directory, observer.rt, observer.remote);
  }
}

/**
 * Root event fan-out (wired alongside `onQuestionDelegateEvent` in mobile `application.tsx`
 * and desktop `desktop-host-pool.ts`).
 */
export function onPermissionAutoAcceptEvent(event: RuntimeEvent) {
  const rt = resolveRuntime();
  const scope = hostScope(rt);
  if (!scope) return;

  if (event.type === 'yuri:permission-auto-accept.updated') {
    const sessions = parsePermissionAutoAcceptSessions(event.body);
    if (sessions) {
      adoptPolicy(scope, sessions);
      return;
    }
    policyReads.invalidateQueries([scope]);
    const obs = policyObservers.get(scope);
    if (obs) void loadPolicy(true, obs.rt, obs.remote);
    return;
  }

  if (event.type === 'yuri:event-stream-ready' || event.type === 'reconnected') {
    policyReads.invalidateQueries([scope]);
    const obs = policyObservers.get(scope);
    if (obs) void loadPolicy(true, obs.rt, obs.remote);
    refreshDirectoriesForScope(scope);
    return;
  }

  if (event.type === 'agent.updated' || event.type === 'server.instance.disposed') {
    refreshDirectoriesForScope(scope, event.directory || undefined);
  }
}

export type SessionPermissionAutoAcceptController = {
  /** True only when the Host supports permission auto-accept AND OpenCode v2 resolved rules can still trigger `ask`. */
  visible: () => boolean;
  /** Current effective session auto-accept state (including parent-session inheritance). */
  enabled: () => boolean;
  /** True while a toggle PUT is in flight. */
  busy: () => boolean;
  /** Resolved OpenCode v2 permission evaluation for diagnostics/tests. */
  evaluation: () => ResolvedOpencodePermissions;
  /** Toggle session auto-accept via `PUT /api/permission-auto-accept/sessions/:id`. Returns true on success. */
  toggle: () => Promise<boolean>;
};

export function createSessionPermissionAutoAccept(options: {
  sessionID: () => string;
  directory: () => string;
  active: () => boolean;
  agentID: () => string | undefined;
  sessionRow?: () => Row | null | undefined;
  remote?: RemoteRuntimeTarget;
}): SessionPermissionAutoAcceptController {
  const rt = resolveRuntime();
  const busy = signal(false);

  const scope = computed(() => hostScope(rt, options.remote));
  const policy = computed(() => {
    const currentScope = scope();
    return currentScope ? (policyStores()[currentScope] ?? emptyPolicy(currentScope)) : emptyPolicy('');
  });

  // 1. Observe Host policy state only while active on a real session.
  effect(() => {
    const sid = options.sessionID().trim();
    const isActive = options.active();
    const currentScope = scope();
    if (!sid || !isActive || !currentScope) return;
    const release = untracked(() => retainPolicy(rt, options.remote));
    cleanup(release);
  });

  // 2. Only fetch OpenCode v2 `/api/agent` + `/api/config` once the Host confirms support for permission auto-accept.
  effect(() => {
    const sid = options.sessionID().trim();
    const dir = options.directory().trim();
    const isActive = options.active();
    const currentPolicy = policy();
    const currentScope = scope();
    if (!sid || !dir || !isActive || !currentScope || !currentPolicy.ready || !currentPolicy.supported) return;
    const release = untracked(() => retainDirectoryRules(dir, rt, options.remote));
    cleanup(release);
  });

  const directoryRules = computed(() => {
    const currentScope = scope();
    const dir = options.directory().trim();
    if (!currentScope || !dir) return emptyDirectoryRules('');
    const key = directoryKey(currentScope, dir);
    return directoryStores()[key] ?? emptyDirectoryRules(key);
  });

  const evaluation = computed<ResolvedOpencodePermissions>(() => {
    const rules = directoryRules();
    const row = options.sessionRow?.();
    const sessionPermissions = row ? (row.permissions ?? row.permission) : undefined;
    return resolveOpencodeEffectivePermissions({
      configRaw: rules.hasConfig ? rules.configRaw : undefined,
      agentsRaw: rules.hasAgents ? rules.agentsRaw : undefined,
      agentID: options.agentID(),
      sessionPermissions,
    });
  });

  const visible = computed(() => {
    if (!options.sessionID().trim()) return false;
    const currentPolicy = policy();
    if (!currentPolicy.ready || !currentPolicy.supported) return false;
    const evalResult = evaluation();
    return evalResult.known && !evalResult.allAllowed;
  });

  const lookupParentID = (id: string): string | null | undefined => {
    const row = options.sessionRow?.();
    if (row && (text(row.id) === id || id === options.sessionID().trim())) {
      const parent = text(row.parentID);
      if (parent) return parent;
    }
    const sessionsList = rt ? rt.sessions() : app.sessions();
    const matched = sessionsList.find(item => item.id === id);
    return matched?.parentID ?? null;
  };

  const enabled = computed(() => {
    const sid = options.sessionID().trim();
    if (!sid) return true;
    return resolveSessionPermissionAutoAccept(policy().sessions, sid, lookupParentID);
  });

  async function toggle(): Promise<boolean> {
    const sid = untracked(options.sessionID).trim();
    const dir = untracked(options.directory).trim();
    const currentScope = untracked(scope);
    if (!sid || !currentScope || untracked(busy)) return false;
    const operation = captureFor(rt, options.remote);
    if (!operation.current()) return false;

    const nextEnabled = !untracked(enabled);
    busy.set(true);
    try {
      const response = await operation.request(
        `/api/permission-auto-accept/sessions/${encodeURIComponent(sid)}`,
        'PUT',
        { enabled: nextEnabled, ...(dir ? { directory: dir } : {}) },
      );
      if (currentScope !== hostScope(rt, options.remote)) return false;
      const sessions = parsePermissionAutoAcceptSessions(response);
      if (sessions) {
        adoptPolicy(currentScope, sessions);
      } else {
        const prev = untracked(policy);
        adoptPolicy(currentScope, { ...prev.sessions, [sid]: nextEnabled });
      }
      return true;
    } catch {
      return false;
    } finally {
      busy.set(false);
    }
  }

  return {
    visible,
    enabled,
    busy,
    evaluation,
    toggle,
  };
}

export function resetPermissionAutoAcceptStateForTests() {
  policyStores.set({});
  directoryStores.set({});
  policyReads.clear();
  directoryReads.clear();
  policyObservers.clear();
  directoryObservers.clear();
}
