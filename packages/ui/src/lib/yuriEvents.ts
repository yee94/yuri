import { consumeRuntimeSse } from './runtime-sse';
import { subscribeRuntimeEndpointChanged } from './runtime-switch';
import { isAntigravitySessionId } from './antigravity/identity';

type ScheduledTaskRanEvent = {
  type: 'scheduled-task-ran';
  projectId: string;
  taskId: string;
  ranAt: number;
  status: 'running' | 'success' | 'error';
  sessionId?: string;
};

type EventStreamReadyEvent = { type: 'event-stream-ready' };
type WorktreeTopologyChangedEvent = {
  type: 'worktree-topology-changed';
  projectDirectory: string;
  directory: string;
  operation: 'added' | 'removed';
  occurredAt: number;
};
type WorktreeBootstrapStatusEvent = {
  type: 'worktree-bootstrap-status';
  directory: string;
  status: 'pending' | 'ready' | 'failed';
  error: string | null;
  updatedAt: number;
};
/** Session-index SQLite revision tip — clients GET /api/yuri/session-index. */
type SessionIndexChangedEvent = {
  type: 'session-index-changed';
  revision: number;
  cause?: 'change';
  sync?: { active: boolean; enriching: boolean };
  occurredAt: number;
};
/** Message-queue revision tip — clients GET /api/yuri/message-queue. */
type MessageQueueChangedEvent = {
  type: 'message-queue-changed';
  revision: number;
  occurredAt: number;
};
/** Assistants SQLite revision tip — clients GET the authoritative snapshot/history. */
type AssistantsChangedEvent = {
  type: 'assistants-changed';
  revision: number;
  occurredAt: number;
};
export type ContactTurnStartEvent = {
  type: 'contact-turn-start';
  assistantID: string;
  turnID: string;
  messageID: string;
  occurredAt: number;
};
export type ContactBubbleDeltaEvent = {
  type: 'contact-bubble-delta';
  assistantID: string;
  turnID: string;
  bubbleIndex: number;
  delta: string;
  done: boolean;
  occurredAt: number;
};
export type ContactTurnEndEvent = {
  type: 'contact-turn-end';
  assistantID: string;
  turnID: string;
  status: 'complete' | 'error';
  error?: string;
  occurredAt: number;
};
export type YuriEvent =
  | { type: 'global-event-stream-ready' }
  | { type: 'remote-host-status'; envelope: { type: 'yuri:host-status'; properties: unknown } }
  | { type: 'remote-host-event'; envelope: { type: 'yuri:host-event'; properties: unknown } }
  | { type: 'session-unread-changed'; revision: number; occurredAt: number }
  | { type: 'session-order-changed'; occurredAt: number }
  | { type: 'project-order-changed'; occurredAt: number }
  | { type: 'speech-settings-changed'; occurredAt: number }
  | { type: 'antigravity-session-changed'; sessionId: string }
  | ScheduledTaskRanEvent
  | EventStreamReadyEvent
  | WorktreeTopologyChangedEvent
  | WorktreeBootstrapStatusEvent
  | SessionIndexChangedEvent
  | MessageQueueChangedEvent
  | AssistantsChangedEvent
  | ContactTurnStartEvent
  | ContactBubbleDeltaEvent
  | ContactTurnEndEvent;
/** Domains that carry a monotonic server revision tip. */
type YuriRevisionEventType =
  | 'session-unread-changed'
  | 'session-index-changed'
  | 'message-queue-changed'
  | 'assistants-changed';
type Listener = (event: YuriEvent) => void;

type ConnectionAttempt = { controller: AbortController };

let attempt: ConnectionAttempt | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let runtimeChangeUnsubscribe: (() => void) | null = null;
let lifecycleUnsubscribe: (() => void) | null = null;
const listeners = new Set<Listener>();
/** In-memory latest tip per revision domain — closes GET→subscribe gaps. Not persisted. */
const latestRevisionByDomain = new Map<YuriRevisionEventType, number>();
const isRevisionEventType = (type: string): type is YuriRevisionEventType =>
  type === 'session-unread-changed' || type === 'session-index-changed' || type === 'message-queue-changed' || type === 'assistants-changed';
const clearRevisionWatermarks = () => {
  latestRevisionByDomain.clear();
};
/**
 * Latest revision tip observed for a domain on the current runtime endpoint.
 * Returns undefined when no tip has arrived since connect / runtime switch.
 */
export const getLatestYuriEventRevision = (type: YuriRevisionEventType): number | undefined =>
  latestRevisionByDomain.get(type);
const noteRevisionWatermark = (type: YuriRevisionEventType, revision: number) => {
  const previous = latestRevisionByDomain.get(type);
  if (previous === undefined || revision > previous) {
    latestRevisionByDomain.set(type, revision);
  }
};

const MAX_RECONNECT_DELAY_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;

const clearHeartbeatTimer = () => {
  if (!heartbeatTimer) {
    return;
  }
  clearTimeout(heartbeatTimer);
  heartbeatTimer = null;
};

const scheduleReconnect = () => {
  if (reconnectTimer || listeners.size === 0) {
    return;
  }
  const delay = Math.min(1_000 * Math.pow(2, Math.min(reconnectAttempt, 5)), MAX_RECONNECT_DELAY_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectAttempt += 1;
    connect();
  }, delay);
};

const cleanupAttempt = () => {
  clearHeartbeatTimer();
  const currentAttempt = attempt;
  attempt = null;
  currentAttempt?.controller.abort();
};

const resetHeartbeatTimer = (expectedAttempt: ConnectionAttempt) => {
  clearHeartbeatTimer();
  if (listeners.size === 0 || attempt !== expectedAttempt) {
    return;
  }
  const timer = setTimeout(() => {
    if (attempt !== expectedAttempt || heartbeatTimer !== timer) return;
    heartbeatTimer = null;
    cleanupAttempt();
    scheduleReconnect();
  }, HEARTBEAT_TIMEOUT_MS);
  // Must retain the handle: the callback identity-checks heartbeatTimer === timer.
  // Without this assignment the timeout is a no-op and a hung body never reconnects.
  heartbeatTimer = timer;
};

const parseEnvelope = (raw: string): { type: string; properties: unknown } | null => {
  if (!raw || raw.trim().length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    const type = typeof parsed?.type === 'string' ? parsed.type : '';
    const properties = parsed?.properties;
    if (!type) {
      return null;
    }
    return { type, properties };
  } catch {
    return null;
  }
};

export const parseYuriEventEnvelope = (envelope: { type: string; properties: unknown }): YuriEvent | null => {
  if (envelope.type === 'yuri:global-event-stream-ready') {
    return envelope.properties === undefined || envelope.properties === null || (typeof envelope.properties === 'object' && !Array.isArray(envelope.properties))
      ? { type: 'global-event-stream-ready' }
      : null;
  }
  if (envelope.type === 'yuri:event-stream-ready') {
    return envelope.properties === undefined || envelope.properties === null || (typeof envelope.properties === 'object' && !Array.isArray(envelope.properties))
      ? { type: 'event-stream-ready' }
      : null;
  }

  if (envelope.type === 'yuri:heartbeat') {
    return null;
  }

  const parsed = envelope.properties && typeof envelope.properties === 'object' && !Array.isArray(envelope.properties)
    ? envelope.properties as Record<string, unknown>
    : null;

  if (envelope.type === 'yuri:host-status' || envelope.type === 'yuri:host-event') {
    if (typeof parsed?.hubId !== 'string' || !parsed.hubId || typeof parsed.hostId !== 'string' || !parsed.hostId) return null;
    return envelope.type === 'yuri:host-status'
      ? { type: 'remote-host-status', envelope: { type: envelope.type, properties: parsed } }
      : { type: 'remote-host-event', envelope: { type: envelope.type, properties: parsed } };
  }

  if (envelope.type === 'yuri:worktree-topology-changed') {
    const projectDirectory = typeof parsed?.projectDirectory === 'string' ? parsed.projectDirectory.trim() : '';
    const directory = typeof parsed?.directory === 'string' ? parsed.directory.trim() : '';
    const operation = parsed?.operation;
    const occurredAt = parsed?.occurredAt;
    if (!projectDirectory || !directory || (operation !== 'added' && operation !== 'removed') || typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'worktree-topology-changed', projectDirectory, directory, operation, occurredAt };
  }

  if (envelope.type === 'yuri:worktree-bootstrap-status') {
    const directory = typeof parsed?.directory === 'string' ? parsed.directory.trim() : '';
    const status = parsed?.status;
    const updatedAt = parsed?.updatedAt;
    const error = typeof parsed?.error === 'string' && parsed.error.trim().length > 0 ? parsed.error.trim() : null;
    if (!directory || (status !== 'pending' && status !== 'ready' && status !== 'failed')) return null;
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
    return { type: 'worktree-bootstrap-status', directory, status, error, updatedAt };
  }

  if (envelope.type === 'yuri:session-index-changed') {
    const revision = parsed?.revision;
    const occurredAt = parsed?.occurredAt;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    const syncRaw = parsed?.sync && typeof parsed.sync === 'object' && !Array.isArray(parsed.sync)
      ? parsed.sync as Record<string, unknown>
      : null;
    return {
      type: 'session-index-changed',
      revision,
      occurredAt,
      ...(parsed?.cause === 'change' ? { cause: 'change' as const } : {}),
      ...(syncRaw
        ? {
            sync: {
              active: syncRaw.active === true,
              enriching: syncRaw.enriching === true,
            },
          }
        : {}),
    };
  }

  if (envelope.type === 'yuri:antigravity-session-changed') {
    const sessionId = parsed?.sessionId;
    return typeof sessionId === 'string' && isAntigravitySessionId(sessionId)
      ? { type: 'antigravity-session-changed', sessionId }
      : null;
  }

  if (envelope.type === 'yuri:message-queue-changed') {
    const revision = parsed?.revision;
    const occurredAt = parsed?.occurredAt;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'message-queue-changed', revision, occurredAt };
  }

  if (envelope.type === 'yuri:session-unread-changed') {
    const revision = parsed?.revision;
    const occurredAt = parsed?.occurredAt;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'session-unread-changed', revision, occurredAt };
  }

  if (envelope.type === 'yuri:speech-settings-changed') {
    const occurredAt = parsed?.occurredAt;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'speech-settings-changed', occurredAt };
  }

  if (envelope.type === 'yuri:session-order-changed') {
    const occurredAt = parsed?.occurredAt;
    if (typeof occurredAt !== 'number') return null;
    return { type: 'session-order-changed', occurredAt };
  }

  if (envelope.type === 'yuri:project-order-changed') {
    const occurredAt = parsed?.occurredAt;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'project-order-changed', occurredAt };
  }

  if (envelope.type === 'yuri:assistants-changed') {
    const revision = parsed?.revision;
    const occurredAt = parsed?.occurredAt;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'assistants-changed', revision, occurredAt };
  }

  if (envelope.type === 'yuri:contact-turn-start') {
    const assistantID = typeof parsed?.assistantID === 'string' ? parsed.assistantID.trim() : '';
    const turnID = typeof parsed?.turnID === 'string' ? parsed.turnID.trim() : '';
    const messageID = typeof parsed?.messageID === 'string' ? parsed.messageID.trim() : '';
    const occurredAt = parsed?.occurredAt;
    if (!assistantID || !turnID || !messageID || turnID !== messageID) return null;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'contact-turn-start', assistantID, turnID, messageID, occurredAt };
  }

  if (envelope.type === 'yuri:contact-bubble-delta') {
    const assistantID = typeof parsed?.assistantID === 'string' ? parsed.assistantID.trim() : '';
    const turnID = typeof parsed?.turnID === 'string' ? parsed.turnID.trim() : '';
    const bubbleIndex = parsed?.bubbleIndex;
    const delta = parsed?.delta;
    const done = parsed?.done;
    const occurredAt = parsed?.occurredAt;
    if (!assistantID || !turnID) return null;
    if (typeof bubbleIndex !== 'number' || !Number.isSafeInteger(bubbleIndex) || bubbleIndex < 0) return null;
    if (typeof delta !== 'string' || typeof done !== 'boolean') return null;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    return { type: 'contact-bubble-delta', assistantID, turnID, bubbleIndex, delta, done, occurredAt };
  }

  if (envelope.type === 'yuri:contact-turn-end') {
    const assistantID = typeof parsed?.assistantID === 'string' ? parsed.assistantID.trim() : '';
    const turnID = typeof parsed?.turnID === 'string' ? parsed.turnID.trim() : '';
    const status = parsed?.status;
    const occurredAt = parsed?.occurredAt;
    if (!assistantID || !turnID || (status !== 'complete' && status !== 'error')) return null;
    if (typeof occurredAt !== 'number' || !Number.isFinite(occurredAt)) return null;
    const error = typeof parsed?.error === 'string' && parsed.error.trim() ? parsed.error.trim() : undefined;
    return { type: 'contact-turn-end', assistantID, turnID, status, ...(error ? { error } : {}), occurredAt };
  }

  if (envelope.type !== 'yuri:scheduled-task-ran') {
    return null;
  }

  const projectId = typeof parsed?.projectId === 'string' ? parsed.projectId : '';
  const taskId = typeof parsed?.taskId === 'string' ? parsed.taskId : '';
  const ranAt = typeof parsed?.ranAt === 'number' ? parsed.ranAt : Date.now();
  const rawStatus = parsed?.status;
  const status = rawStatus === 'running' || rawStatus === 'error' ? rawStatus : 'success';
  if (!projectId || !taskId) {
    return null;
  }

  const nextEvent: ScheduledTaskRanEvent = {
    type: 'scheduled-task-ran',
    projectId,
    taskId,
    ranAt,
    status,
    ...(typeof parsed?.sessionId === 'string' && parsed.sessionId.length > 0 ? { sessionId: parsed.sessionId } : {}),
  };
  return nextEvent;
};

export const dispatchYuriEventEnvelope = (envelope: { type: string; properties: unknown }) => {
  const nextEvent = parseYuriEventEnvelope(envelope);
  if (!nextEvent) return;
  if (nextEvent.type === 'event-stream-ready') reconnectAttempt = 0;
  // Record tip before notifying so a waiter that subscribes mid-dispatch still
  // sees the watermark via getLatestYuriEventRevision.
  if (isRevisionEventType(nextEvent.type) && 'revision' in nextEvent) {
    noteRevisionWatermark(nextEvent.type, nextEvent.revision);
  }
  for (const listener of listeners) {
    try {
      listener(nextEvent);
    } catch {
      // One consumer cannot disrupt the shared event transport.
    }
  }
};

const connect = () => {
  if (typeof window === 'undefined' || listeners.size === 0) {
    return;
  }
  if (attempt) return;

  const nextAttempt: ConnectionAttempt = { controller: new AbortController() };
  attempt = nextAttempt;
  void consumeRuntimeSse('/api/yuri/events', {
    signal: nextAttempt.controller.signal,
    onOpen: () => {
      if (attempt !== nextAttempt) return;
      resetHeartbeatTimer(nextAttempt);
    },
    onActivity: () => {
      if (attempt !== nextAttempt) return;
      resetHeartbeatTimer(nextAttempt);
    },
    onMessage: (data) => {
      if (attempt !== nextAttempt) return;
      const envelope = parseEnvelope(data);
      if (envelope) dispatchYuriEventEnvelope(envelope);
    },
  }).then(
    () => {
      if (attempt !== nextAttempt) return;
      attempt = null;
      clearHeartbeatTimer();
      scheduleReconnect();
    },
    () => {
      if (attempt !== nextAttempt) return;
      attempt = null;
      clearHeartbeatTimer();
      if (!nextAttempt.controller.signal.aborted) scheduleReconnect();
    },
  );
};

const ensureRuntimeChangeSubscription = () => {
  if (runtimeChangeUnsubscribe || typeof window === 'undefined') return;
  runtimeChangeUnsubscribe = subscribeRuntimeEndpointChanged(() => {
    // Drop watermarks before reconnect so A→B→A / LAN↔relay never inherit tips.
    clearRevisionWatermarks();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    cleanupAttempt();
    reconnectAttempt = 0;
    connect();
  });
};

const cleanupRuntimeChangeSubscription = () => {
  runtimeChangeUnsubscribe?.();
  runtimeChangeUnsubscribe = null;
};

const ensureLifecycleSubscription = () => {
  if (lifecycleUnsubscribe || typeof window === 'undefined') return;
  const target = window;
  const doc = typeof document === 'undefined' ? undefined : document;
  let wasHidden = doc?.visibilityState === 'hidden';
  let disposed = false;
  let queued = false;
  const recover = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed || listeners.size === 0) return;
      // Heartbeats prove transport liveness, not delivery of domain events
      // while suspended. A new server-ready edge triggers authoritative GETs.
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      cleanupAttempt();
      connect();
    });
  };
  const onVisibility = () => {
    if (doc?.visibilityState === 'hidden') {
      wasHidden = true;
    } else if (doc?.visibilityState === 'visible' && wasHidden) {
      wasHidden = false;
      recover();
    }
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) recover();
  };
  const onOnline = () => {
    if (!attempt || reconnectTimer) recover();
  };
  doc?.addEventListener('visibilitychange', onVisibility);
  target.addEventListener('pageshow', onPageShow);
  target.addEventListener('yuri:system-resume', recover);
  target.addEventListener('online', onOnline);
  lifecycleUnsubscribe = () => {
    disposed = true;
    doc?.removeEventListener('visibilitychange', onVisibility);
    target.removeEventListener('pageshow', onPageShow);
    target.removeEventListener('yuri:system-resume', recover);
    target.removeEventListener('online', onOnline);
    lifecycleUnsubscribe = null;
  };
};

export const subscribeYuriEvents = (listener: Listener): (() => void) => {
  listeners.add(listener);
  ensureRuntimeChangeSubscription();
  ensureLifecycleSubscription();
  connect();

  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      // No event can be observed while the shared stream is stopped. Clearing
      // here also covers a runtime switch that occurs before the next listener
      // re-installs the endpoint-change subscription.
      clearRevisionWatermarks();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      reconnectAttempt = 0;
      cleanupAttempt();
      cleanupRuntimeChangeSubscription();
      lifecycleUnsubscribe?.();
    }
  };
};
