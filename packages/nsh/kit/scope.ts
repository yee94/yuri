import { cleanup, effect, lifecycle, signal, untracked, type Accessor } from 'nsh';
import * as stateModule from '../state';
import type { ActiveHostRuntime } from '../state';
import { createSettingsTransaction, type SettingsRequest } from '../settings-protocol';
import type { RemoteRuntimeTarget, RuntimeScope } from '../runtime-scope';
import type { Row } from '../model';

export type ScopeLaneRequest = SettingsRequest;
export type ScopeLaneTransaction = (path: string, method: string, body?: unknown) => Promise<Row>;
export type ScopeLane = Readonly<{
  scope: RuntimeScope | null;
  generation: number;
  remote?: RemoteRuntimeTarget;
  signal: AbortSignal;
  current: () => boolean;
  request: ScopeLaneRequest;
  transaction: ScopeLaneTransaction;
}>;
export type ScopeLaneController = Readonly<{
  lane: Accessor<ScopeLane | null>;
  current: () => boolean;
  displayCurrent: () => boolean;
  active: () => boolean;
  identityKey: string;
  capture: () => ScopeLane;
  onRetire: (listener: (previous: ScopeLane | null) => void) => () => void;
  onLane: (listener: (next: ScopeLane | null) => void) => () => void;
}>;
export type ScopeLaneOptions = { active?: () => boolean; remote?: RemoteRuntimeTarget; requireLifecycleActive?: boolean };

function makeAbortController(): { signal: AbortSignal; abort: () => void } {
  if (typeof AbortController !== 'undefined') { const c = new AbortController(); return { signal: c.signal, abort: () => c.abort() }; }
  let aborted = false;
  const listeners = new Set<() => void>();
  const fake = {
    get aborted() { return aborted; },
    reason: undefined as unknown,
    onabort: null as (() => void) | null,
    addEventListener(_t: string, fn: () => void) { listeners.add(fn); },
    removeEventListener(_t: string, fn: () => void) { listeners.delete(fn); },
    dispatchEvent: () => true,
    throwIfAborted() { if (aborted) throw new Error('AbortError'); },
  } as unknown as AbortSignal;
  return { signal: fake, abort() { if (aborted) return; aborted = true; (fake.onabort as (() => void) | null)?.(); listeners.forEach(fn => fn()); listeners.clear(); } };
}

export function isLifecycleActive(): boolean {
  return typeof lifecycle === 'function' ? lifecycle() === 'active' : true;
}

/** Reactive alive + user active + app lifecycle active gate with automatic cleanup. */
export function createActive(active: () => boolean = () => true, requireLifecycle = true): Accessor<boolean> {
  const alive = signal(true);
  cleanup(() => alive.set(false));
  return () => alive() && active() && (!requireLifecycle || isLifecycleActive());
}

function fenceRequest(send: ScopeLaneRequest, valid: () => boolean, err: string): ScopeLaneRequest {
  return async (path, method, body) => {
    if (!valid()) throw new Error(err);
    const result = await send(path, method, body);
    if (!valid()) throw new Error(err);
    return result;
  };
}

function tryResolveActiveHostRuntime(): ActiveHostRuntime | null {
  try {
    const fn = (stateModule as { resolveActiveHostRuntime?: () => ActiveHostRuntime | null }).resolveActiveHostRuntime;
    return typeof fn === 'function' ? fn() : null;
  } catch {
    return null;
  }
}

/** Unified Host/Lease authority lane for NSH views and controllers. */
export function createScopeLane(options: ScopeLaneOptions = {}): ScopeLaneController {
  const activeCheck = options.active ?? (() => true), requireLifecycle = options.requireLifecycleActive !== false;
  const boundRuntime = tryResolveActiveHostRuntime();
  const readConnection = () => (boundRuntime ? boundRuntime.connection() : stateModule.app.connection());
  const readScope = () => (boundRuntime ? boundRuntime.runtimeScope() : stateModule.app.runtimeScope());
  const readEpoch = () => (boundRuntime ? boundRuntime.epoch() : stateModule.epoch());
  const captureOp = (remote?: RemoteRuntimeTarget) =>
    boundRuntime ? boundRuntime.captureHostOperation(remote) : stateModule.captureHostOperation(remote);

  const mounted = readConnection();
  const identity = mounted ? { id: mounted.id, url: mounted.url, authorizationID: mounted.authorizationID ?? null } : null;
  const identityKey = JSON.stringify([identity, options.remote ?? null]);
  const lane = signal<ScopeLane | null>(null);
  const retireListeners = new Set<(prev: ScopeLane | null) => void>(), laneListeners = new Set<(next: ScopeLane | null) => void>();
  let alive = true, retired = false, activeAbort: (() => void) | null = null;

  function displayCurrent(): boolean {
    const next = readConnection();
    if (next?.id !== identity?.id || next?.url !== identity?.url || (next?.authorizationID ?? null) !== (identity?.authorizationID ?? null)) retired = true;
    return alive && !retired;
  }

  function retire(): void {
    const previous = lane(), abort = activeAbort;
    activeAbort = null;
    if (!previous) { abort?.(); return; }
    lane.set(null); abort?.();
    retireListeners.forEach(fn => fn(previous));
    laneListeners.forEach(fn => fn(null));
  }

  effect(() => {
    readConnection(); readScope(); readEpoch();
    if (requireLifecycle) isLifecycleActive();
    const displayed = displayCurrent(), visible = activeCheck(), candidate = captureOp(options.remote), admitted = candidate.current();
    untracked(() => {
      if (!displayed || !visible || (requireLifecycle && !isLifecycleActive()) || !admitted) { retire(); return; }
      const previous = lane();
      if (previous?.current() && previous.remote?.scopeGeneration === options.remote?.scopeGeneration && previous.generation === candidate.generation && previous.scope?.hostID === candidate.scope?.hostID && previous.scope?.lease === candidate.scope?.lease) return;
      retire();
      const abortController = makeAbortController();
      activeAbort = abortController.abort;
      const isCurrent = () => displayCurrent() && lane() === assigned && candidate.current() && activeCheck() && (!requireLifecycle || isLifecycleActive());
      const request: ScopeLaneRequest = async (path, method, body) => {
        if (!isCurrent()) throw new Error('page_operation_stale');
        const result = await candidate.request(path, method, body);
        if (!isCurrent()) throw new Error('page_operation_stale');
        return result;
      };
      const assigned: ScopeLane = Object.freeze({
        scope: candidate.scope, generation: candidate.generation, ...(options.remote ? { remote: options.remote } : {}),
        signal: abortController.signal, current: isCurrent, request, transaction: createSettingsTransaction(request, isCurrent),
      });
      lane.set(assigned);
      laneListeners.forEach(fn => fn(assigned));
    });
  });

  cleanup(() => { alive = false; retire(); retireListeners.clear(); laneListeners.clear(); });

  return {
    lane,
    current: () => lane()?.current() === true,
    displayCurrent,
    active: () => alive && displayCurrent() && activeCheck() && (!requireLifecycle || isLifecycleActive()),
    identityKey,
    capture() { const c = lane(); if (!c?.current()) throw new Error('page_operation_stale'); return c; },
    onRetire: fn => { retireListeners.add(fn); return () => retireListeners.delete(fn); },
    onLane: fn => { laneListeners.add(fn); return () => laneListeners.delete(fn); },
  };
}

export type MinimalLane = Readonly<{ request: ScopeLaneRequest; current: () => boolean; signal?: AbortSignal }>;

/** Lightweight non-UI lane holder for headless models/tests. */
export function createLaneOwner(initial?: MinimalLane | null) {
  let assigned: (MinimalLane & Readonly<{ signal: AbortSignal }>) | null = null, abortActive: (() => void) | null = null;
  function replace(next: MinimalLane | null) {
    assigned = null; abortActive?.(); abortActive = null;
    if (!next) return null;
    const ac = makeAbortController(); abortActive = ac.abort;
    const valid = () => assigned === wrapped && next.current() && !ac.signal.aborted;
    const wrapped = Object.freeze({ request: fenceRequest(next.request, valid, 'Runtime changed'), current: valid, signal: next.signal ?? ac.signal });
    return (assigned = wrapped);
  }
  if (initial) replace(initial);
  return { capture: () => (assigned?.current() ? assigned : null), replace, dispose: () => { replace(null); } };
}
