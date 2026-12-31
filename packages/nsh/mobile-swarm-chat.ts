import { batch, cleanup, computed, effect, lifecycle, signal, untracked } from 'nsh';
import {
  clampAttachmentsToLimit,
  discardLocalAttachments,
  extractPickedAttachmentBatch,
  localAttachmentURI,
  pickedAttachmentsFrom,
  sameAttachmentValue,
} from './attachments';
import { createGoalController, type GoalCommandResult } from './chat-goal-model';
import { createTasksProjection, type NativeTask } from './chat-tasks-model';
import { openDraft } from './drafts';
import {
  applySessionContent,
  eventBusy,
  id as generateId,
  messageFrom,
  record,
  text,
  type Attachment,
  type ChatTarget,
  type FormAnswer,
  type Message,
  type Row,
  type RuntimeEvent,
  type Submission,
} from './model';
import type { createPageOperations, PageOperation } from './page-operations';
import { native } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { emptySessionWork } from './session-work';
import {
  epoch,
  getNativeSwarmTransport,
  getSwarmServiceRouter,
  swarmCatalogState,
  swarmStatus,
  type createChat,
  type SendOptions,
} from './state';
import {
  parseSwarmScopeGeneration,
  parseSwarmSessionWatchFrame,
  resolveSwarmSessionSid,
  SWARM_REMOTE_HUB_ID,
  type SwarmSessionLiveState,
} from './swarm-catalog-client';
import type { SwarmSessionStreamHandle } from './swarm-service-router';
import type { NativeCompactReceipt } from './transcript-actions-compaction';
import type { NativeRevert } from './transcript-actions-core';
import {
  ensureMobileSwarmServiceWatch,
  openMobileSwarmSessionPage,
  reconcileMobileSwarmSessionReceipt,
  sendMobileSwarmSessionCommand,
  type MobileSwarmRuntimeDeps,
  type MobileSwarmRuntimeOverrides,
  type MobileSwarmWriterTarget,
} from './mobile-swarm-client';
import type { SwarmIdentity } from './swarm-types';
import {
  formatMobileSwarmIdentityKey,
  isMobileSwarmConnected,
  isMobileSwarmRevokedOrSignedOut,
  mobileSwarmAuthorizedAccountKey,
  resolveMobileSwarmIdentity,
} from './mobile-swarm-home';

export type MobileChatController = ReturnType<typeof createChat>;
export type MobileSwarmChatDependencies = Parameters<typeof createChat>[1] & {
  runtime?: MobileSwarmRuntimeOverrides;
};

type MessageCommit = { kind: 'snapshot'; error?: string } | { kind: 'patch'; messages: readonly Message[] };

const EMPTY_STREAMING_IDS: ReadonlySet<string> = new Set();
const EMPTY_TASKS: readonly NativeTask[] = Object.freeze([]);
const EMPTY_ATTACHMENTS: Attachment[] = [];
const EMPTY_REFERENCES: readonly never[] = Object.freeze([]);

/**
 * Builds a draft storage host partition strictly scoped to the FULL verified Swarm identity
 * (`issuerId`, `accountId`, `networkId`, `appId`, `deviceId`, `instanceId`) plus target writer.
 * Guarantees zero cross-issuer, same-account-name, or same-sid/writer draft leakage.
 */
export function mobileSwarmDraftHost(
  identity: SwarmIdentity | null,
  writerTarget: MobileSwarmWriterTarget,
): string {
  const identityPart = identity ? formatMobileSwarmIdentityKey(identity) : `unauthenticated:${generateId()}`;
  return `${SWARM_REMOTE_HUB_ID}:${identityPart}:${encodeURIComponent(writerTarget.deviceId)}:${encodeURIComponent(writerTarget.instanceId)}`;
}

/**
 * Builds a history action storage key strictly scoped to the full verified Swarm identity,
 * writer target, and session ID.
 */
export function mobileSwarmHistoryActionKey(
  identity: SwarmIdentity | null,
  writerTarget: MobileSwarmWriterTarget,
  sid: string,
): string {
  return `mobile-swarm:${mobileSwarmDraftHost(identity, writerTarget)}:${encodeURIComponent(sid)}`;
}

function resolveMobileDeps(overrides?: MobileSwarmRuntimeOverrides): MobileSwarmRuntimeDeps {
  const nativeTransport = typeof getNativeSwarmTransport === 'function' ? getNativeSwarmTransport() : null;
  const router =
    overrides?.router !== undefined
      ? overrides.router
      : typeof getSwarmServiceRouter === 'function'
        ? getSwarmServiceRouter()
        : null;
  const transport = overrides?.transport !== undefined ? overrides.transport : (nativeTransport?.transport ?? null);
  const startWatch = overrides?.startWatch ?? nativeTransport?.startWatch;
  const status =
    overrides?.status ??
    (typeof swarmStatus === 'function'
      ? swarmStatus()
      : { available: false, connected: false, devices: [], reason: 'unavailable', vpnFree: true });
  return { router, transport, startWatch, status };
}

function mergeChronologicalMessages(base: readonly Message[], incoming: readonly Message[], prepend = false): Message[] {
  if (incoming.length === 0) return [...base];
  const byId = new Map<string, Message>();
  const order: string[] = [];
  const pushList = (items: readonly Message[]) => {
    for (const msg of items) {
      if (!byId.has(msg.id)) order.push(msg.id);
      byId.set(msg.id, msg);
    }
  };
  if (prepend) {
    pushList(incoming);
    pushList(base);
  } else {
    pushList(base);
    pushList(incoming);
  }
  return order.map(id => byId.get(id)!);
}

/**
 * Page-operation lifecycle adapter for mobile Swarm chats.
 * Works both with and without a legacy Host `app.connection()`, and explicitly blocks
 * accidental legacy OpenCode/Hub REST `/api/*` requests from hitting Swarm sessions.
 */
export function createMobileSwarmPageOperations(
  active: () => boolean = () => true,
  runtimeOverrides?: MobileSwarmRuntimeOverrides,
): ReturnType<typeof createPageOperations> {
  const operation = signal<PageOperation | null>(null);
  const listeners = new Set<(previous: PageOperation | null) => void>();
  let alive = true;
  let retired = false;
  const initialAccountKey = mobileSwarmAuthorizedAccountKey(resolveMobileDeps(runtimeOverrides).status);

  function displayCurrent() {
    const st = resolveMobileDeps(runtimeOverrides).status;
    if (isMobileSwarmRevokedOrSignedOut(st)) {
      retired = true;
      return false;
    }
    const nextAccountKey = mobileSwarmAuthorizedAccountKey(st);
    if (initialAccountKey !== null && nextAccountKey !== initialAccountKey) {
      retired = true;
    }
    return alive && !retired;
  }

  function retire() {
    const previous = untracked(operation);
    if (!previous) return;
    operation.set(null);
    listeners.forEach(listener => listener(previous));
  }

  effect(() => {
    const deps = resolveMobileDeps(runtimeOverrides);
    const visible = active();
    const life = typeof lifecycle === 'function' ? lifecycle() : 'active';
    const connected = isMobileSwarmConnected(deps.status) && Boolean(deps.router);
    const displayed = displayCurrent();
    const activeIdentityKey = mobileSwarmAuthorizedAccountKey(deps.status);
    const scopeHostID = activeIdentityKey
      ? `${SWARM_REMOTE_HUB_ID}:${activeIdentityKey}`
      : SWARM_REMOTE_HUB_ID;
    const scopeLease = `swarm-epoch-${deps.status.membershipEpoch ?? 1}`;

    untracked(() => {
      if (!displayed || !visible || life !== 'active' || !connected) {
        retire();
        return;
      }
      const existing = operation();
      if (existing && existing.scope?.hostID === scopeHostID && existing.scope?.lease === scopeLease && existing.current()) {
        return;
      }
      retire();
      const scope: RuntimeScope = Object.freeze({ hostID: scopeHostID, lease: scopeLease });
      const current = () =>
        displayCurrent() &&
        operation() === assigned &&
        active() &&
        (typeof lifecycle !== 'function' || lifecycle() === 'active') &&
        isMobileSwarmConnected(resolveMobileDeps(runtimeOverrides).status);
      const assigned: PageOperation = Object.freeze({
        scope,
        generation: typeof epoch === 'function' ? epoch() : 1,
        current,
        request: async () => {
          throw new Error('swarm_legacy_http_unsupported');
        },
      });
      operation.set(assigned);
    });
  });

  cleanup(() => {
    alive = false;
    retire();
    listeners.clear();
  });

  return {
    displayCurrent,
    operation,
    current: () => operation()?.current() === true,
    capture() {
      const captured = operation();
      if (!captured?.current()) throw new Error('page_operation_stale');
      return captured;
    },
    onRetire(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Single-source Y3 Mobile Swarm session controller for `packages/nsh/chat-page.tsx`.
 * Implements the exact same `ReturnType<typeof createChat>` contract as `createChat` and UL's
 * `createSwarmDesktopChat`, using `SwarmServiceRouter` + `SwarmRouterTransport` for single-hop
 * writer `/open`, `/watch`, `/command`, and `/receipt` without requiring a legacy Host connection.
 */
export function createMobileSwarmChat(
  target: ChatTarget,
  dependencies: MobileSwarmChatDependencies = {},
): MobileChatController {
  const sid = resolveSwarmSessionSid(target) ?? target.id;
  const writerTarget: MobileSwarmWriterTarget = {
    deviceId: target.remote?.hostId ?? '',
    instanceId: target.remote?.instanceId ?? '',
  };
  const initialScopeMeta = parseSwarmScopeGeneration(target.remote?.scopeGeneration);

  const currentDeps = () => resolveMobileDeps(dependencies?.runtime);
  const initialIdentity = resolveMobileSwarmIdentity(currentDeps().status);
  const initialChatAccountKey = initialIdentity ? formatMobileSwarmIdentityKey(initialIdentity) : null;
  const draftHost = mobileSwarmDraftHost(initialIdentity, writerTarget);
  const historyActionStorageKey = mobileSwarmHistoryActionKey(initialIdentity, writerTarget, sid);

  const retiredSig = signal(!initialIdentity);

  const durable = openDraft(draftHost, target, {
    persistChatDraft: () => {
      if (!initialIdentity || untracked(retiredSig)) return false;
      return dependencies?.deviceChatPreferences ? (dependencies.deviceChatPreferences()?.persistChatDraft ?? null) : true;
    },
  });

  const draft = Object.assign(() => (retiredSig() ? '' : durable.draft()), {
    set(next: string) {
      if (!untracked(retiredSig)) durable.draft.set(next);
    },
    update(fn: (prev: string) => string) {
      if (!untracked(retiredSig)) durable.draft.update(fn);
    },
  });
  const attachments = Object.assign(() => (retiredSig() ? EMPTY_ATTACHMENTS : durable.attachments()), {
    set(next: Attachment[]) {
      if (!untracked(retiredSig)) durable.attachments.set(next);
    },
    update(fn: (prev: Attachment[]) => Attachment[]) {
      if (!untracked(retiredSig)) durable.attachments.update(fn);
    },
  });
  const pendingSend = Object.assign(() => (retiredSig() ? null : durable.pendingSend()), {
    set(next: Submission | null) {
      if (!untracked(retiredSig)) durable.pendingSend.set(next);
    },
    update(fn: (prev: Submission | null) => Submission | null) {
      if (!untracked(retiredSig)) durable.pendingSend.update(fn);
    },
  });
  const queueEdit = Object.assign(() => (retiredSig() ? null : durable.queueEdit()), {
    set(next: ReturnType<typeof durable.queueEdit>) {
      if (!untracked(retiredSig)) durable.queueEdit.set(next);
    },
    update(fn: (prev: ReturnType<typeof durable.queueEdit>) => ReturnType<typeof durable.queueEdit>) {
      if (!untracked(retiredSig)) durable.queueEdit.update(fn);
    },
  });

  const title = signal(target.title || sid);
  const historySeedShown = signal(false);
  const compactReceipt = signal<NativeCompactReceipt | null>(null);
  const compactionBarrier = signal(false);
  const messageReadError = signal('');
  const messages = signal<Message[]>([]);
  const historyGeneration = signal(0);
  const stagedEdit = signal<string | null>(null);
  const committingEdit = signal<string | null>(null);
  const historyRepairPending = signal(false);
  const inbox = signal<Row[]>([]);
  const pendingInboxAdmission = signal<{
    id: string;
    delivery: 'queue';
    payload: { text: string; files: Attachment[] };
    quotes?: readonly string[];
  } | null>(null);
  const permissions = signal<Row[]>([]);
  const forms = signal<Row[]>([]);
  const error = signal('');
  const executionError = signal('');
  const loading = signal(false);
  const olderLoading = signal(false);
  const historyError = signal('');
  const sending = signal(false);
  const busy = signal(false);
  const retry = signal<Row | null>(null);
  const streamState = signal<'inactive' | 'connecting' | 'live' | 'disconnected'>('inactive');
  const commands = signal<Row[]>([]);
  const more = signal(false);
  const hasGap = signal(false);
  const active = signal(dependencies?.detachedFirstSend !== true);
  const syncActive = signal(false);
  const queueBusy = signal('');
  const queueError = signal('');

  const resolvedSig = signal(false);
  const readOnlySig = signal(false);
  const swarmOfflineSig = signal(false);
  const isWriteBlocked = () => Boolean(readOnlySig() || swarmOfflineSig());
  const streamingIDsSig = signal<ReadonlySet<string>>(EMPTY_STREAMING_IDS);
  const revertSig = signal<NativeRevert | null>(null);
  const historyBusySig = signal(false);
  const sourceDeviceNameSig = signal<string | undefined>(undefined);

  let writerEpoch = initialScopeMeta.writerEpoch ?? 1;
  let contentRevision = 0;
  let lastEventCut: number | null = null;
  let cursor: string | null = null;
  let alive = true;
  let loadSeq = 0;
  let openFlight: Promise<void> | null = null;
  let olderFlight: Promise<void> | null = null;
  let activeStream: SwarmSessionStreamHandle | null = null;
  let activeWatchIdentity = '';
  let resyncTimer: ReturnType<typeof setTimeout> | undefined;
  let attachmentOperation = 0;
  const seenEventKeys = new Set<string>();
  const messageCommitListeners = new Set<(commit: MessageCommit) => void>();
  const sessionObservers = new Map<string, Set<(event: RuntimeEvent) => void>>();
  const activeFirstSendLeases = new Map<string, () => boolean>();

  const projectTasks = createTasksProjection();
  const tasksSig = signal<readonly NativeTask[]>(EMPTY_TASKS);
  const refreshTasksFromMessages = (list: readonly Message[]) => {
    const next = projectTasks(list) ?? EMPTY_TASKS;
    const prev = untracked(tasksSig);
    if (next !== prev && (next.length || prev.length)) {
      tasksSig.set(next);
    }
  };

    const swarmScope = (): RuntimeScope | null => {
      const deps = currentDeps();
      if (untracked(retiredSig) || !isMobileSwarmConnected(deps.status) || !deps.router) return null;
      const activeKey = mobileSwarmAuthorizedAccountKey(deps.status);
      if (!initialChatAccountKey || activeKey !== initialChatAccountKey) return null;
      return Object.freeze({
        hostID: draftHost,
        lease: `swarm-epoch-${deps.status.membershipEpoch ?? 1}`,
      });
    };
  const isCurrent = () => alive && !retiredSig() && swarmScope() !== null;
  const hasActiveFirstSendLease = () => {
    for (const [key, check] of activeFirstSendLeases) {
      if (check()) return true;
      activeFirstSendLeases.delete(key);
    }
    return false;
  };

  const emitMessageCommit = (commit: MessageCommit) => {
    if (!alive || messageCommitListeners.size === 0) return;
    untracked(() => {
      for (const listener of messageCommitListeners) {
        try {
          listener(commit);
        } catch {
          // Isolate observer exceptions.
        }
      }
    });
  };

  const notifySessionObservers = (event: RuntimeEvent) => {
    const listeners = sessionObservers.get(event.type);
    if (!listeners) return;
    untracked(() => {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Isolate observer exceptions.
        }
      }
    });
  };

  const clearResyncTimer = () => {
    if (resyncTimer !== undefined) {
      clearTimeout(resyncTimer);
      resyncTimer = undefined;
    }
  };

  const stopSessionWatch = () => {
    clearResyncTimer();
    activeWatchIdentity = '';
    if (activeStream) {
      const handle = activeStream;
      activeStream = null;
      handle.close();
    }
  };

  const applyLiveState = (liveState?: SwarmSessionLiveState) => {
    if (!liveState) return;
    batch(() => {
      busy.set(liveState.status === 'running');
      if (liveState.pendingPermissions) permissions.set([...liveState.pendingPermissions]);
      if (liveState.pendingQuestions) forms.set([...liveState.pendingQuestions]);
    });
  };

  const scheduleReopen = (delayMs = 120) => {
    if (!alive || !untracked(active)) return;
    clearResyncTimer();
    resyncTimer = setTimeout(() => {
      resyncTimer = undefined;
      void openLatest(false);
    }, delayMs);
  };

  const startSessionWatch = () => {
    const deps = currentDeps();
    if (
      !alive ||
      !untracked(active) ||
      untracked(readOnlySig) ||
      !deps.router ||
      !isMobileSwarmConnected(deps.status) ||
      !writerTarget.deviceId ||
      !writerTarget.instanceId
    ) {
      stopSessionWatch();
      streamState.set('inactive');
      return;
    }
    const watchId = `${writerTarget.deviceId}\0${writerTarget.instanceId}\0${sid}\0${writerEpoch}\0${lastEventCut ?? 0}`;
    if (activeStream && activeWatchIdentity === watchId) return;
    stopSessionWatch();
    activeWatchIdentity = watchId;
    streamState.set('connecting');

    activeStream = deps.router.openSessionStream(
      {
        sid,
        targetInstanceId: writerTarget.instanceId,
        targetDeviceId: writerTarget.deviceId,
        writerEpoch,
        afterEvent: lastEventCut ?? 0,
      },
      {
        onEvent: rawFrame => {
          if (!alive) return;
          const frame = parseSwarmSessionWatchFrame(JSON.stringify(rawFrame.data ?? {}), rawFrame.type);
          if (!frame) return;
          if (frame.event === 'ready') {
            writerEpoch = frame.writerEpoch;
            lastEventCut = frame.eventCut;
            streamState.set('live');
            return;
          }
          if (frame.event === 'snapshot') {
            writerEpoch = frame.writerEpoch;
            contentRevision = Math.max(contentRevision, frame.contentRevision);
            batch(() => {
              const merged = mergeChronologicalMessages(untracked(messages), frame.messages, false);
              messages.set(merged);
              refreshTasksFromMessages(merged);
              resolvedSig.set(true);
              streamState.set('live');
            });
            emitMessageCommit({ kind: 'snapshot' });
            return;
          }
          if (frame.event === 'session_event') {
            const dedupKey = `${frame.source}:${frame.writerEpoch}:${frame.seq}`;
            if (seenEventKeys.has(dedupKey)) return;
            seenEventKeys.add(dedupKey);
            if (seenEventKeys.size > 4096) {
              const oldest = seenEventKeys.values().next().value;
              if (oldest) seenEventKeys.delete(oldest);
            }
            lastEventCut = Math.max(lastEventCut ?? 0, frame.seq);
            const runtimeEvent: RuntimeEvent = {
              key: 'chat',
              type: frame.type,
              body: frame.properties,
              directory: target.directory,
              id: dedupKey,
              created: frame.timestamp,
              sequence: frame.seq,
            };
            notifySessionObservers(runtimeEvent);
            const nextBusy = eventBusy(runtimeEvent);
            if (nextBusy !== undefined) {
              busy.set(nextBusy);
            }
            const messageID = text(frame.properties.assistantMessageID) || text(frame.properties.messageID);
            if (messageID) {
              const prevList = untracked(messages);
              const prevMsg = prevList.find(m => m.id === messageID);
              const updated = applySessionContent(prevMsg, runtimeEvent);
              if (updated && updated !== prevMsg) {
                const nextList = prevMsg
                  ? prevList.map(m => (m.id === messageID ? updated : m))
                  : [...prevList, updated];
                batch(() => {
                  messages.set(nextList);
                  refreshTasksFromMessages(nextList);
                  if (frame.type === 'session.text.delta' || frame.type === 'session.text.started') {
                    const nextStreaming = new Set(untracked(streamingIDsSig));
                    nextStreaming.add(messageID);
                    streamingIDsSig.set(nextStreaming);
                  } else if (frame.type === 'session.text.ended') {
                    const nextStreaming = new Set(untracked(streamingIDsSig));
                    nextStreaming.delete(messageID);
                    streamingIDsSig.set(nextStreaming.size ? nextStreaming : EMPTY_STREAMING_IDS);
                  }
                });
                dependencies?.onLiveContent?.(runtimeEvent, prevMsg);
                emitMessageCommit({ kind: 'patch', messages: [updated] });
              }
            }
            if (
              frame.type === 'session.idle' ||
              frame.type === 'session.execution.succeeded' ||
              frame.type === 'session.execution.failed' ||
              frame.type === 'turn.completed' ||
              frame.type === 'message.updated'
            ) {
              streamingIDsSig.set(EMPTY_STREAMING_IDS);
              scheduleReopen(150);
            }
            return;
          }
          if (frame.event === 'tail_resync' || frame.event === 'epoch_changed') {
            if (frame.event === 'epoch_changed' && typeof frame.currentEpoch === 'number') {
              writerEpoch = frame.currentEpoch;
            }
            if (frame.event === 'epoch_changed') applyLiveState(frame.liveState);
            stopSessionWatch();
            scheduleReopen(50);
            return;
          }
          if (frame.event === 'error') {
            applyLiveState(frame.liveState);
            streamState.set('disconnected');
          }
        },
        onClosed: reason => {
          if (!alive) return;
          activeWatchIdentity = '';
          activeStream = null;
          if (reason === 'revoked' || reason === 'denied') {
            clearSessionStateOnRevocation();
            return;
          }
          streamState.set('disconnected');
        },
      },
    );
  };

  async function openLatest(showSpinner = true): Promise<void> {
    if (!alive) return;
    if (openFlight) return openFlight;
    const deps = currentDeps();
    if (!isMobileSwarmConnected(deps.status) || !deps.transport) {
      messageReadError.set('swarm_disconnected');
      return;
    }
    const seq = ++loadSeq;
    const work = (async () => {
      if (showSpinner && !untracked(resolvedSig)) loading.set(true);
      try {
        await ensureMobileSwarmServiceWatch(deps, 'session');
        const res = await openMobileSwarmSessionPage(deps, writerTarget, { sid, limit: 20 });
        if (!alive || seq !== loadSeq) return;
        writerEpoch = res.writerEpoch;
        contentRevision = Math.max(contentRevision, res.contentRevision);
        lastEventCut = res.eventCut;
        cursor = res.next;
        batch(() => {
          if (!res.unchanged) {
            const merged = mergeChronologicalMessages(untracked(messages), res.messages, false);
            messages.set(merged);
            refreshTasksFromMessages(merged);
          }
          more.set(Boolean(res.next));
          readOnlySig.set(res.readOnly);
          if (res.sourceDeviceName) sourceDeviceNameSig.set(res.sourceDeviceName);
          applyLiveState(res.liveState);
          resolvedSig.set(true);
          loading.set(false);
          messageReadError.set('');
          historyError.set('');
        });
        emitMessageCommit({ kind: 'snapshot' });
        if (!res.readOnly && untracked(active)) {
          startSessionWatch();
        } else {
          stopSessionWatch();
          streamState.set('inactive');
        }
      } catch (err) {
        if (!alive || seq !== loadSeq) return;
        const msg = err instanceof Error ? err.message : String(err ?? 'Failed to open Swarm session');
        batch(() => {
          loading.set(false);
          messageReadError.set(msg);
        });
        emitMessageCommit({ kind: 'snapshot', error: msg });
      }
    })();
    openFlight = work;
    try {
      await work;
    } finally {
      if (openFlight === work) openFlight = null;
    }
  }

  async function loadOlder(): Promise<void> {
    if (!alive || !cursor || olderFlight) return;
    const deps = currentDeps();
    if (!isMobileSwarmConnected(deps.status) || !deps.transport) return;
    const before = cursor;
    const work = (async () => {
      olderLoading.set(true);
      historyError.set('');
      let restoreAnchor: void | (() => void) = undefined;
      try {
        restoreAnchor = await dependencies?.beforeOlderHistoryCommit?.();
        const res = await openMobileSwarmSessionPage(deps, writerTarget, {
          sid,
          before,
          limit: 20,
          allowReplica: untracked(readOnlySig),
        });
        if (!alive) return;
        cursor = res.next === before ? null : res.next;
        batch(() => {
          const merged = mergeChronologicalMessages(untracked(messages), res.messages, true);
          messages.set(merged);
          refreshTasksFromMessages(merged);
          more.set(Boolean(cursor));
          olderLoading.set(false);
        });
        emitMessageCommit({ kind: 'snapshot' });
      } catch (err) {
        if (!alive) return;
        olderLoading.set(false);
        historyError.set(err instanceof Error ? err.message : String(err ?? 'Failed to load older messages'));
      } finally {
        if (typeof restoreAnchor === 'function') restoreAnchor();
      }
    })();
    olderFlight = work;
    try {
      await work;
    } finally {
      if (olderFlight === work) olderFlight = null;
    }
  }

  async function send(options: SendOptions = {}, retryPending = false): Promise<boolean> {
    if (!alive || untracked(retiredSig) || untracked(sending) || untracked(isWriteBlocked)) {
      return false;
    }
    const deps = currentDeps();
    if (!isMobileSwarmConnected(deps.status) || !deps.router) {
      return false;
    }
    const draftAtStart = durable.draftRevision();
    const existingPending = untracked(pendingSend);
    const submission: Submission | null =
      retryPending && existingPending
        ? existingPending
        : (() => {
            const textVal = untracked(draft).trim();
            const filesVal = untracked(attachments).map(f => ({ ...f }));
            const quotesVal = options.quotes ? [...options.quotes] : [];
            if (!textVal && filesVal.length === 0 && quotesVal.length === 0) return null;
            return {
              id: generateId(),
              text: untracked(draft),
              files: filesVal,
              delivery: untracked(busy) && dependencies?.followUpBehavior?.() !== 'steer' ? 'queue' : 'steer',
              uncertain: false,
              inputMode: options.inputMode ?? 'normal',
              ...(quotesVal.length ? { quotes: quotesVal } : {}),
            };
          })();
    if (!submission) return false;

    sending.set(true);
    error.set('');
    try {
      options.onDraftCaptured?.(draftAtStart, submission.text, submission.delivery === 'queue');
      if (options.onPromptPreview && submission.delivery !== 'queue') {
        try {
          options.onPromptPreview({
            id: submission.id,
            text: submission.text,
            delivery: submission.delivery,
            draftRevision: draftAtStart,
            files: submission.files.flatMap(f => (f.kind === 'contact' ? [] : [{ uri: f.uri, name: f.name }])),
          });
        } catch {
          // Presentation hook must never block dispatch.
        }
      }

      pendingSend.set(submission);
      await durable.flush();

      const kind = submission.delivery === 'queue' ? 'queue' : 'prompt';
      const body: Record<string, unknown> = {
        text: submission.text,
        ...(submission.files.length > 0 ? { files: submission.files } : {}),
        ...(submission.quotes?.length ? { quotes: submission.quotes } : {}),
        ...(submission.command ? { command: submission.command } : {}),
        ...(submission.inputMode && submission.inputMode !== 'normal' ? { inputMode: submission.inputMode } : {}),
        delivery: submission.delivery,
      };
      const result = await sendMobileSwarmSessionCommand(deps, writerTarget, {
        sid,
        commandId: submission.id,
        writerEpoch,
        kind,
        inputId: submission.id,
        body,
      });

      if (!alive) return false;
      if (result.status === 'admitted' || result.status === 'duplicate') {
        const optimisticUser = messageFrom({
          id: result.nativeInputId ?? submission.id,
          role: 'user',
          text: submission.text,
          time: { created: Date.now() },
        });
        batch(() => {
          pendingSend.set(null);
          draft.set('');
          attachments.set([]);
          busy.set(true);
          if (optimisticUser && !untracked(messages).some(m => m.id === optimisticUser.id)) {
            const nextList = [...untracked(messages), optimisticUser];
            messages.set(nextList);
            refreshTasksFromMessages(nextList);
          }
        });
        await durable.flush();
        if (submission.quotes?.length) {
          dependencies?.onQuotesAdmitted?.(submission.quotes);
        }
        scheduleReopen(150);
        return true;
      }

      if (result.status === 'pending' || result.status === 'unknown') {
        pendingSend.set({ ...submission, uncertain: true });
        await durable.flush();
        error.set(result.errorMessage || 'Command delivery status unknown');
        return false;
      }

      pendingSend.set(null);
      await durable.flush();
      if (result.errorCode === 'read_only_instance') {
        readOnlySig.set(true);
      }
      error.set(result.errorMessage || result.errorCode || 'Command rejected');
      return false;
    } finally {
      if (alive) sending.set(false);
    }
  }

  async function stop(): Promise<void> {
    if (!alive || untracked(isWriteBlocked)) return;
    const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
      sid,
      commandId: generateId(),
      writerEpoch,
      kind: 'cancel',
      body: {},
    });
    if (res.status === 'admitted' || res.status === 'duplicate') {
      busy.set(false);
    }
  }

  async function replyPermission(requestID: string, reply: 'once' | 'always' | 'reject'): Promise<void> {
    if (!alive || untracked(isWriteBlocked)) return;
    const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
      sid,
      commandId: generateId(),
      writerEpoch,
      kind: 'approval',
      pendingId: requestID,
      body: { requestID, reply },
    });
    if (res.status === 'admitted' || res.status === 'duplicate') {
      permissions.update(list => list.filter(p => text(p.id) !== requestID && text(p.requestID) !== requestID));
    }
  }

  async function replyForm(formID: string, answer: FormAnswer): Promise<void> {
    if (!alive || untracked(isWriteBlocked)) return;
    const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
      sid,
      commandId: generateId(),
      writerEpoch,
      kind: 'question',
      pendingId: formID,
      body: { requestID: formID, answer },
    });
    if (res.status === 'admitted' || res.status === 'duplicate') {
      forms.update(list => list.filter(f => text(f.id) !== formID && text(f.requestID) !== formID));
    }
  }

  async function cancelForm(formID: string): Promise<void> {
    if (!alive || untracked(isWriteBlocked)) return;
    const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
      sid,
      commandId: generateId(),
      writerEpoch,
      kind: 'question',
      pendingId: formID,
      body: { requestID: formID, cancelled: true, action: 'cancel' },
    });
    if (res.status === 'admitted' || res.status === 'duplicate') {
      forms.update(list => list.filter(f => text(f.id) !== formID && text(f.requestID) !== formID));
    }
  }

  async function replyQuestion(formID: string, answers: string[][]): Promise<void> {
    if (!alive || untracked(isWriteBlocked)) return;
    const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
      sid,
      commandId: generateId(),
      writerEpoch,
      kind: 'question',
      pendingId: formID,
      body: { requestID: formID, answers },
    });
    if (res.status === 'admitted' || res.status === 'duplicate') {
      forms.update(list => list.filter(f => text(f.id) !== formID && text(f.requestID) !== formID));
    }
  }

  async function dismissQuestion(formID: string): Promise<void> {
    await cancelForm(formID);
  }

  async function runSlashCommand(name: string, args = ''): Promise<boolean> {
    if (!alive || untracked(isWriteBlocked)) return false;
    const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
      sid,
      commandId: generateId(),
      writerEpoch,
      kind: 'prompt',
      body: {
        text: args ? `/${name} ${args}` : `/${name}`,
        command: { name, args },
      },
    });
    if (res.status === 'admitted' || res.status === 'duplicate') {
      scheduleReopen(150);
      return true;
    }
    if (res.errorMessage || res.errorCode) error.set(res.errorMessage || res.errorCode || 'Command failed');
    return false;
  }

  async function steerInbox(inboxId: string): Promise<boolean> {
    if (!alive || untracked(isWriteBlocked) || !inboxId) return false;
    queueBusy.set(inboxId);
    queueError.set('');
    try {
      const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
        sid,
        commandId: generateId(),
        writerEpoch,
        kind: 'steer',
        body: { inboxAction: 'update', inboxId, delivery: 'steer' },
      });
      if (res.status === 'admitted' || res.status === 'duplicate') {
        inbox.update(list => list.map(item => (text(item.id) === inboxId ? { ...item, delivery: 'steer' } : item)));
        return true;
      }
      queueError.set(res.errorMessage || res.errorCode || 'Failed to steer queued message');
      return false;
    } finally {
      if (alive && untracked(queueBusy) === inboxId) queueBusy.set('');
    }
  }

  async function cancelInbox(inboxId: string): Promise<boolean> {
    if (!alive || untracked(isWriteBlocked) || !inboxId) return false;
    queueBusy.set(inboxId);
    queueError.set('');
    try {
      const res = await sendMobileSwarmSessionCommand(currentDeps(), writerTarget, {
        sid,
        commandId: generateId(),
        writerEpoch,
        kind: 'cancel',
        body: { inboxAction: 'delete', inboxId },
      });
      if (res.status === 'admitted' || res.status === 'duplicate') {
        inbox.update(list => list.filter(item => text(item.id) !== inboxId));
        return true;
      }
      queueError.set(res.errorMessage || res.errorCode || 'Failed to cancel queued message');
      return false;
    } finally {
      if (alive && untracked(queueBusy) === inboxId) queueBusy.set('');
    }
  }

  async function editInbox(inboxId: string): Promise<boolean> {
    const existing = untracked(inbox).find(item => text(item.id) === inboxId);
    const cancelled = await cancelInbox(inboxId);
    if (!cancelled || !alive) return false;
    if (existing) {
      const payload = record(existing.payload);
      const nextText = text(payload.text);
      if (nextText) draft.set(nextText);
      await durable.flush();
    }
    return true;
  }

  async function recoverPendingSend(): Promise<boolean> {
    const pending = untracked(pendingSend);
    if (!alive || !pending) return false;
    const checked = await reconcileMobileSwarmSessionReceipt(currentDeps(), writerTarget, {
      sid,
      commandId: pending.id,
    });
    if (!alive) return false;
    if (checked.status === 'accepted' || checked.status === 'completed') {
      batch(() => {
        pendingSend.set(null);
        draft.set('');
        attachments.set([]);
        error.set('');
      });
      await durable.flush();
      scheduleReopen(50);
      return true;
    }
    if (checked.status === 'rejected') {
      batch(() => {
        draft.set(pending.text);
        attachments.set([...pending.files]);
        pendingSend.set(null);
      });
      await durable.flush();
      return false;
    }
    return false;
  }

  function captureAttachment(
    page?: Readonly<{ scope: RuntimeScope | null; current: () => boolean }>,
    selection?: { start: number; end: number },
    citationOptions?: { includeIconSlot?: boolean },
  ) {
    const expectedHost = swarmScope();
    const capturedTarget = Object.freeze({ ...target });
    const revision = durable.revision();
    const draftRev = durable.draftRevision();
    const pageOperation = `mobile_swarm_attachment_${sid}_${++attachmentOperation}`;
    let checkpoint: number | undefined;
    let adoptionWrite: Promise<void> | undefined;
    let caret: number | undefined;
    let caretRevision: number | undefined;
    let settled = false;
    let truncated = false;
    const valid = () =>
      !settled &&
      alive &&
      !untracked(readOnlySig) &&
      !!expectedHost &&
      durable.status() === 'ready' &&
      (!page || (page.current() && sameRuntimeScope(page.scope, expectedHost))) &&
      durable.revision() === revision &&
      durable.draftRevision() === draftRev;
    function adopt(value: unknown, restoringRevision?: number) {
      const unpacked = extractPickedAttachmentBatch(value);
      const payload = unpacked.items;
      if (!valid() || payload === null) return false;
      let files: Attachment[];
      try {
        files = pickedAttachmentsFrom(payload, { hostID: durable.scope.host, target: capturedTarget });
      } catch {
        return false;
      }
      if (restoringRevision !== undefined && restoringRevision !== checkpoint) {
        if (!files.every(f => untracked(attachments).some(e => sameAttachmentValue(e, f)))) return false;
      } else {
        const { accepted, dropped, truncated: clamped } = clampAttachmentsToLimit(untracked(attachments).length, files);
        truncated = unpacked.truncated || clamped;
        if (dropped.length && expectedHost) {
          discardLocalAttachments(dropped, uri => native('runtime.discardStagedAttachment', { uri, expectedHost }));
        }
        if (!accepted.length) return false;
        caret = durable.addPickedAttachments(accepted, selection, citationOptions);
        caretRevision = durable.draftRevision();
      }
      settled = true;
      adoptionWrite = durable.flush();
      void adoptionWrite.catch(() => {});
      return true;
    }
    return {
      expectedHost,
      target: capturedTarget,
      current: valid,
      caret: () => (caretRevision === durable.draftRevision() ? caret : undefined),
      truncated: () => truncated,
      retire() {
        settled = true;
      },
      adopt,
      recover: (value: unknown, savedRevision: number) => adopt(value, savedRevision),
      async commit() {
        try {
          await adoptionWrite;
        } catch {
          await durable.retry();
        }
        if (durable.status() !== 'ready') throw new Error('attachment_receipt_storage_failed');
      },
      async prepare() {
        if (!valid()) throw new Error('attachment_capture_stale');
        checkpoint = await durable.checkpoint();
        if (!valid()) throw new Error('attachment_capture_stale');
        return { contactGeneration: undefined, draftIdentity: durable.key, draftRevision: checkpoint, pageOperation };
      },
    };
  }

  function removeAttachmentWithCleanup(file: Attachment) {
    durable.removeAttachment(file);
    const scope = swarmScope();
    if (scope && file.kind !== 'contact' && localAttachmentURI(file.uri)) {
      void native('runtime.discardStagedAttachment', { uri: file.uri, expectedHost: scope }).catch(() => {});
    }
  }

  const goalController = createGoalController(
    { sessionID: sid, directory: target.directory },
    { get: async () => null, command: async () => ({}) },
    () => false,
  );

  const retainFirstSend = (inputID: string, leaseCurrent: () => boolean) => {
    activeFirstSendLeases.set(inputID, leaseCurrent);
    return () => {
      if (activeFirstSendLeases.get(inputID) === leaseCurrent) {
        activeFirstSendLeases.delete(inputID);
      }
    };
  };

  const clearSessionStateOnRevocation = () => {
    loadSeq++;
    stopSessionWatch();
    seenEventKeys.clear();
    const wipeStorage = Boolean(initialIdentity);
    batch(() => {
      retiredSig.set(true);
      messages.set([]);
      tasksSig.set(EMPTY_TASKS);
      permissions.set([]);
      forms.set([]);
      inbox.set([]);
      pendingInboxAdmission.set(null);
      streamingIDsSig.set(EMPTY_STREAMING_IDS);
      busy.set(false);
      loading.set(false);
      swarmOfflineSig.set(false);
      streamState.set('disconnected');
      messageReadError.set('revoked');
      durable.draft.set('');
      durable.attachments.set([]);
      durable.pendingSend.set(null);
      durable.queueEdit.set(null);
    });
    if (wipeStorage) {
      void durable.flush().catch(() => {});
    }
  };

  // Guard against late async draft hydration racing with revocation/identity retirement.
  effect(() => {
    if (!retiredSig()) return;
    const leaked =
      Boolean(durable.draft()) ||
      durable.attachments().length > 0 ||
      durable.pendingSend() !== null ||
      durable.queueEdit() !== null;
    if (leaked) {
      untracked(() => {
        batch(() => {
          durable.draft.set('');
          durable.attachments.set([]);
          durable.pendingSend.set(null);
          durable.queueEdit.set(null);
        });
        if (initialIdentity) {
          void durable.flush().catch(() => {});
        }
      });
    }
  });

  effect(() => {
    const isActive = active() || hasActiveFirstSendLease();
    const deps = currentDeps();
    const revoked = isMobileSwarmRevokedOrSignedOut(deps.status);
    const nextAccountKey = mobileSwarmAuthorizedAccountKey(deps.status);
    const accountChanged = initialChatAccountKey !== null && nextAccountKey !== initialChatAccountKey;
    const connected = isMobileSwarmConnected(deps.status) && Boolean(deps.router);
    const life = typeof lifecycle === 'function' ? lifecycle() : 'active';
    const offline = typeof swarmCatalogState === 'function' ? swarmCatalogState().offline : false;
    untracked(() => {
      if (!alive) return;
      if (revoked || accountChanged || nextAccountKey === null || initialChatAccountKey === null) {
        clearSessionStateOnRevocation();
        return;
      }
      if (!isActive || life !== 'active') {
        stopSessionWatch();
        if (!isActive) streamState.set('inactive');
        return;
      }
      if (!connected) {
        // Same authorized account is temporarily offline: keep already-loaded messages visible
        // and explicitly mark disconnected/read-only without falling back to any legacy Host.
        stopSessionWatch();
        swarmOfflineSig.set(true);
        streamState.set('disconnected');
        if (!untracked(resolvedSig)) {
          messageReadError.set('swarm_offline');
        }
        return;
      }
      swarmOfflineSig.set(offline);
      if (!offline || !untracked(resolvedSig)) {
        void openLatest(!untracked(resolvedSig));
      }
    });
  });

  const dispose = () => {
    if (!alive) return;
    alive = false;
    loadSeq++;
    stopSessionWatch();
    messageCommitListeners.clear();
    sessionObservers.clear();
    void durable.flush().catch(() => {});
  };

  if (dependencies?.detachedFirstSend !== true) cleanup(dispose);

  const visibleMessages = () => messages();
  const presentedMessages = () => messages();
  const canSend = () => !isWriteBlocked() && !sending() && swarmScope() !== null;
  const scopedChatTarget = (destination: ChatTarget): ChatTarget =>
    destination.kind === 'session' && target.remote
      ? { ...destination, remote: target.remote, ...(target.remoteProject ? { remoteProject: target.remoteProject } : {}) }
      : destination;

  const revert = Object.assign(() => revertSig(), {
    set: (next: NativeRevert | null) => revertSig.set(next),
    update: (fn: (prev: NativeRevert | null) => NativeRevert | null) => revertSig.update(fn),
  });

  const historyBusy = Object.assign(() => historyBusySig(), {
    set: (next: boolean) => historyBusySig.set(next),
    update: (fn: (prev: boolean) => boolean) => historyBusySig.update(fn),
  });

  const controller = {
    title,
    historySeedShown,
    compactReceipt,
    compactionBarrier,
    messageReadError,
    messages,
    historyGeneration,
    stagedEdit,
    committingEdit,
    historyRepairPending,
    inbox,
    pendingInboxAdmission,
    permissions,
    forms,
    error,
    executionError,
    loading,
    olderLoading,
    historyError,
    sending,
    busy,
    retry,
    streamState,
    commands,
    more,
    hasGap,
    active,
    syncActive,
    queueBusy,
    queueError,
    sessionWork: () => emptySessionWork,
    scopedChatTarget,
    captureOperation: () => ({
      scope: swarmScope(),
      generation: typeof epoch === 'function' ? epoch() : 1,
      current: isCurrent,
      request: async () => {
        throw new Error('swarm_legacy_http_unsupported');
      },
    }),
    initialHistoryPending: () => !resolvedSig() && loading(),
    historyDisplayable: () => resolvedSig() || messages().length > 0,
    historyActionStorageKey,
    draftRevision: durable.draftRevision,
    compact: async () => false,
    prepareHistoryAction: async () => false,
    historyActionSnapshot: () => ({
      messages: messages(),
      revert: revertSig(),
      more: more(),
      busy: busy(),
    }),
    captureAttachment,
    removeAttachment: removeAttachmentWithCleanup,
    editAttachmentCitations: durable.editAttachmentCitations,
    canSend,
    sendAdmission: computed(() => ({
      allowed: !isWriteBlocked(),
      reason: swarmOfflineSig() ? 'offline' : readOnlySig() ? 'read_only' : '',
    })),
    subagentPromptReadOnly: () => isWriteBlocked(),
    authorityRetired: () => retiredSig(),
    rebuildOperationLane: () => {
      const deps = currentDeps();
      const nextKey = mobileSwarmAuthorizedAccountKey(deps.status);
      if (!initialChatAccountKey || nextKey !== initialChatAccountKey || isMobileSwarmRevokedOrSignedOut(deps.status)) {
        return;
      }
      retiredSig.set(false);
      void openLatest(false);
    },
    goal: {
      state: () => goalController.state(),
      controller: {
        scope: goalController.scope,
        refresh: goalController.refresh,
        setArmed: goalController.setArmed,
        captureArm: goalController.captureArm,
        clear: async (): Promise<GoalCommandResult> => 'blocked',
        toggle: async (): Promise<GoalCommandResult> => 'blocked',
      },
      observe: () => () => {},
    },
    tasks: () => tasksSig(),
    activityMaterialization: {
      state: () => ({ loading: false, empty: false, failed: false }),
      request: async () => {},
      hasFailed: () => false,
      retryFailed: async () => {},
    },
    observeMessageCommits: (listener: (commit: MessageCommit) => void) => {
      messageCommitListeners.add(listener);
      return () => {
        messageCommitListeners.delete(listener);
      };
    },
    observeSessionEvents: (types: readonly string[], listener: (event: RuntimeEvent) => void) => {
      for (const type of types) {
        let set = sessionObservers.get(type);
        if (!set) sessionObservers.set(type, (set = new Set()));
        set.add(listener);
      }
      return () => {
        for (const type of types) {
          const set = sessionObservers.get(type);
          set?.delete(listener);
          if (set && set.size === 0) sessionObservers.delete(type);
        }
      };
    },
    get messageScope() {
      return Object.freeze({
        hostID: durable.scope.host,
        generation: typeof epoch === 'function' ? epoch() : 1,
        sessionID: sid,
        directory: target.directory,
      });
    },
    messagesResolved: () => resolvedSig(),
    streamingMessageIDs: () => streamingIDsSig(),
    visibleMessages,
    presentedMessages,
    queuedAssistantTurn: undefined,
    revert,
    clearStagedEdit: () => stagedEdit.set(null),
    historyBusy,
    historyBoundaryMissing: () => false,
    refreshHistory: async () => {
      await openLatest(false);
    },
    readSessionRecord: async () => ({
      id: sid,
      title: untracked(title),
      directory: target.directory,
      ...(untracked(sourceDeviceNameSig) ? { sourceDeviceName: untracked(sourceDeviceNameSig) } : {}),
    }),
    loadCommands: async () => {},
    command: runSlashCommand,
    draft,
    references: () => (retiredSig() ? EMPTY_REFERENCES : durable.references()),
    referenceDocument: () =>
      retiredSig()
        ? { text: '', scope: durable.scope, references: EMPTY_REFERENCES }
        : durable.document(),
    referenceScope: durable.scope,
    setReferenceDocument: (next: Parameters<typeof durable.setDocument>[0]) => {
      if (!untracked(retiredSig)) durable.setDocument(next);
    },
    applyPastedContent: (pasted: Parameters<typeof durable.applyPastedContent>[0]) =>
      untracked(retiredSig) ? false : durable.applyPastedContent(pasted),
    setDraftText: (next: string) => {
      if (!untracked(retiredSig)) durable.setDraftText(next);
    },
    insertReference: (...args: Parameters<typeof durable.insertReference>) =>
      untracked(retiredSig) ? undefined : durable.insertReference(...args),
    attachments,
    pendingSend,
    queueEdit,
    editInbox,
    cancelInbox,
    steerInbox,
    reorderInbox: async () => false,
    recoverQueueEdit: async () => false,
    discardQueueEdit: async () => {
      queueEdit.set(null);
      await durable.flush();
    },
    recoverPendingSend,
    editPendingSend: async () => {
      const pending = untracked(pendingSend);
      if (untracked(retiredSig) || !pending || pending.uncertain) return false;
      batch(() => {
        draft.set(pending.text);
        attachments.set([...pending.files]);
        pendingSend.set(null);
      });
      await durable.flush();
      return true;
    },
    pendingPreview: () => undefined,
    draftReady: durable.ready,
    draftStatus: durable.status,
    draftError: durable.error,
    flushDraft: durable.flush,
    restoreDraft: async () => {
      if (untracked(retiredSig)) return;
      await durable.restore();
    },
    retryDraft: async () => {
      if (untracked(retiredSig)) return;
      await durable.retry();
    },
    load: async (older = false) => {
      if (older) await loadOlder();
      else await openLatest(false);
    },
    loadOlder,
    send,
    retrySend: (opts?: SendOptions) => send(opts, true),
    stop,
    replyPermission,
    replyForm,
    cancelForm,
    replyQuestion,
    dismissQuestion,
    retainFirstSend,
    dispose,
  };

  return controller as unknown as MobileChatController;
}
