import os from 'node:os';
import { Effect } from 'effect';
import { readBody } from '../../auth/http.ts';
import {
  isTerminalState,
  validateAndSanitizeLocalPush,
  validateCommandRequest,
  type LocalTaskSource,
  type LocalTasksBridge,
  type Task,
  type TasksEventBus,
} from './types.ts';

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'private, no-store' } });

export interface LocalTasksHostOptions {
  readonly eventBus?: TasksEventBus;
  readonly localSources?: readonly LocalTaskSource[];
  readonly deviceName?: string;
  readonly now?: () => number;
  readonly notifyDebounceMs?: number;
}

export interface LocalTasksHost {
  readonly bridge: LocalTasksBridge;
  registerSource(source: LocalTaskSource): () => void;
  onWorkspaceChanged(activeInstanceId: string | null): void;
  handle(request: Request): Promise<Response>;
  close(): void;
}

function mergePushedTasks(
  previous: ReadonlyMap<string, Task>,
  incoming: readonly Task[],
): { readonly next: Map<string, Task>; readonly changed: boolean } {
  const next = new Map<string, Task>();
  for (const candidate of incoming) {
    const existing = previous.get(candidate.id);
    if (existing) {
      // Protect terminal state & revision monotonicity against stale client pushes
      if (candidate.revision < existing.revision) {
        next.set(existing.id, existing);
        continue;
      }
      if (isTerminalState(existing.state) && !isTerminalState(candidate.state) && candidate.revision <= existing.revision) {
        next.set(existing.id, existing);
        continue;
      }
    }
    next.set(candidate.id, candidate);
  }

  let changed = next.size !== previous.size;
  if (!changed) {
    for (const [id, task] of next) {
      const prev = previous.get(id);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(task)) {
        changed = true;
        break;
      }
    }
  }
  return { next, changed };
}

/**
 * Local-only task host that always stays runnable (including before Swarm sign-in,
 * after sign-out, or when workspace initialization fails) and provides the bridge
 * into an active Swarm workspace without leaking pre-join local tasks into Folio.
 */
export function createLocalTasksHost(options: LocalTasksHostOptions = {}): LocalTasksHost {
  const now = options.now ?? Date.now;
  const debounceMs = options.notifyDebounceMs ?? 0;
  const deviceName = options.deviceName ?? (os.hostname() || undefined);

  const sources = new Set<LocalTaskSource>(options.localSources ?? []);
  const sourceUnsubs = new Map<LocalTaskSource, () => void>();
  const externalSourceListeners = new Set<() => void>();
  const changeListeners = new Set<() => void>();

  // Strictly separated: tasks pushed before joining Swarm remain private to local owner!
  let privateLocalPushed = new Map<string, Task>();
  let workspacePushed = new Map<string, Task>();
  let activeWorkspaceInstanceId: string | null = null;

  // Bounded command dedup for local-only mode
  const localCommandReceipts = new Map<
    string,
    { readonly taskId: string; readonly action: string; readonly accepted: boolean; readonly revision: number }
  >();
  let revisionCounter = 0;
  let notifyTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const publishTipNow = (reason?: string) => {
    if (closed) return;
    revisionCounter += 1;
    if (options.eventBus) {
      const event = {
        type: 'yuri:tasks-changed',
        properties: { revision: revisionCounter, occurredAt: now(), ...(reason ? { reason } : {}) },
        persist: false,
      };
      try {
        if (typeof options.eventBus.publishSync === 'function') {
          options.eventBus.publishSync(event);
        } else if (typeof options.eventBus.publish === 'function') {
          const result = options.eventBus.publish(event);
          if (result && typeof result === 'object' && Effect.isEffect(result)) {
            void Effect.runPromise(result).catch(() => {});
          } else if (result && typeof (result as Promise<unknown>).catch === 'function') {
            void (result as Promise<unknown>).catch(() => {});
          }
        }
      } catch {
        // Best-effort event notification
      }
    }
    for (const listener of changeListeners) {
      try {
        listener();
      } catch {
        // isolate individual listener failure
      }
    }
  };

  const notifyChanged = (reason?: string) => {
    if (closed) return;
    if (debounceMs <= 0) {
      publishTipNow(reason);
      return;
    }
    if (notifyTimer !== null) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      publishTipNow(reason);
    }, debounceMs);
    notifyTimer.unref?.();
  };

  const onSourceChange = () => {
    notifyChanged('source');
    for (const listener of externalSourceListeners) {
      try {
        listener();
      } catch {
        // isolate
      }
    }
  };

  const attachSource = (source: LocalTaskSource) => {
    if (sourceUnsubs.has(source)) return;
    if (source.subscribe) {
      try {
        sourceUnsubs.set(source, source.subscribe(onSourceChange));
      } catch {
        // ignore subscription error
      }
    }
  };

  for (const s of sources) attachSource(s);

  const registerSource = (source: LocalTaskSource) => {
    sources.add(source);
    attachSource(source);
    onSourceChange();
    return () => {
      sources.delete(source);
      const unsub = sourceUnsubs.get(source);
      if (unsub) {
        sourceUnsubs.delete(source);
        try {
          unsub();
        } catch {
          // ignore
        }
      }
    };
  };

  const bridge: LocalTasksBridge = {
    getPrivateLocalTasks: () => [...privateLocalPushed.values()],
    getWorkspacePushedTasks: () => [...workspacePushed.values()],
    replaceWorkspacePushedTasks(tasks, { sourceInstance, deviceName: boundName }) {
      // The desktop republishes its snapshot on sign-in. Continuing a private transfer
      // must not promote that transfer to a shared one, even on its final tick.
      const privateIds = new Set(privateLocalPushed.keys());
      const privateNext = mergePushedTasks(privateLocalPushed, tasks.filter(t => privateIds.has(t.id))
        .map(t => ({ ...t, sourceInstance: 'local' })));
      privateLocalPushed = privateNext.next;
      const bound = tasks.filter(t => !privateIds.has(t.id)).map((t) => ({
        ...t,
        sourceInstance,
        ...(boundName ? { deviceName: boundName } : {}),
      }));
      const merged = mergePushedTasks(workspacePushed, bound);
      workspacePushed = merged.next;
      if (merged.changed || privateNext.changed) notifyChanged('local_push');
      return { changed: merged.changed, count: workspacePushed.size };
    },
    getLocalSources: () => [...sources],
    subscribeSources(listener) {
      externalSourceListeners.add(listener);
      return () => {
        externalSourceListeners.delete(listener);
      };
    },
    subscribeChanged(listener) {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
    notifyChanged,
    getDeviceName: () => deviceName,
  };

  async function collectLocalOnlyTasks(signal: AbortSignal): Promise<{ tasks: Task[]; partial: boolean; selfInstanceId: string }> {
    let partial = false;
    const byId = new Map<string, Task>();
    for (const source of sources) {
      try {
        const list = await source.list({ sourceInstance: 'local', deviceName, signal });
        for (const task of list) {
          byId.set(task.id, { ...task, sourceInstance: 'local' });
        }
      } catch {
        partial = true;
      }
    }
    for (const task of privateLocalPushed.values()) {
      byId.set(task.id, task);
    }
    const tasks = [...byId.values()].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
    return { tasks, partial, selfInstanceId: 'local' };
  }

  async function handle(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;

    if (pathname === '/api/yuri/swarm/tasks' && request.method === 'GET') {
      const result = await collectLocalOnlyTasks(request.signal);
      return json(result);
    }

    if (pathname === '/api/yuri/swarm/tasks/local' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = await readBody(request);
      } catch {
        return json({ code: 'invalid_json', accepted: false }, 400);
      }
      const parsed = validateAndSanitizeLocalPush(body, {
        allowedSourceInstances: new Set(['local']),
        boundSourceInstance: 'local',
        boundDeviceName: deviceName,
        now,
      });
      if (!parsed.ok) {
        return json({ code: parsed.code, error: parsed.message, accepted: false }, parsed.status);
      }
      const merged = mergePushedTasks(privateLocalPushed, parsed.tasks);
      privateLocalPushed = merged.next;
      if (merged.changed) notifyChanged('local_push');
      return json({ accepted: true, count: privateLocalPushed.size, sourceInstance: 'local' });
    }

    if (pathname === '/api/yuri/swarm/tasks/command' && request.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = await readBody(request);
      } catch {
        return json({ code: 'invalid_json', accepted: false }, 400);
      }
      const parsed = validateCommandRequest(body);
      if (!parsed.ok) {
        return json({ code: parsed.code, error: parsed.message, accepted: false }, 400);
      }
      const { id, sourceInstance, revision, action, commandId } = parsed.command;
      if (sourceInstance !== 'local') {
        return json({ accepted: false, reason: 'source_offline' });
      }
      const existingReceipt = localCommandReceipts.get(commandId);
      if (existingReceipt) {
        if (existingReceipt.taskId !== id || existingReceipt.action !== action) {
          return json({ accepted: false, code: 'command_id_conflict' }, 409);
        }
        return json({ accepted: existingReceipt.accepted, revision: existingReceipt.revision });
      }

      const current = await collectLocalOnlyTasks(request.signal);
      const target = current.tasks.find((t) => t.id === id);
      if (!target) return json({ accepted: false, reason: 'not_found' });
      if (target.revision !== revision) {
        return json({ accepted: false, revision: target.revision, reason: 'stale_revision' });
      }
      if (!target.actions.includes(action)) {
        return json({ accepted: false, revision: target.revision, reason: 'action_not_allowed' });
      }

      let accepted = false;
      for (const source of sources) {
        if (!source.command) continue;
        try {
          const ok = await source.command({ id, action, commandId, signal: request.signal });
          if (ok) {
            accepted = true;
            break;
          }
        } catch {
          // continue checking
        }
      }

      if (localCommandReceipts.size >= 500) {
        const firstKey = localCommandReceipts.keys().next().value;
        if (firstKey !== undefined) localCommandReceipts.delete(firstKey);
      }
      localCommandReceipts.set(commandId, { taskId: id, action, accepted, revision: target.revision });
      if (accepted) notifyChanged('command');
      return json({ accepted, revision: target.revision });
    }

    return json({ code: 'not_found' }, 404);
  }

  return {
    bridge,
    registerSource,
    onWorkspaceChanged(nextInstanceId) {
      if (nextInstanceId === activeWorkspaceInstanceId) return;
      for (const [id, task] of workspacePushed) privateLocalPushed.set(id, { ...task, sourceInstance: 'local' });
      localCommandReceipts.clear();
      activeWorkspaceInstanceId = nextInstanceId;
      // Clear workspace-scoped pushed tasks on space/account switch; pre-join local tasks stay private!
      workspacePushed = new Map();
      notifyChanged('workspace_changed');
    },
    handle,
    close() {
      closed = true;
      if (notifyTimer !== null) {
        clearTimeout(notifyTimer);
        notifyTimer = null;
      }
      for (const unsub of sourceUnsubs.values()) {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      sourceUnsubs.clear();
      externalSourceListeners.clear();
      changeListeners.clear();
    },
  };
}
