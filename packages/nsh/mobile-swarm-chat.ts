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
  slashCommand,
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
import { createSwarmSessionContext } from './swarm-session-context';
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
  isSwarmChatTarget,
  parseSwarmScopeGeneration,
  parseSwarmSessionWatchFrame,
  resolveSwarmSessionSid,
  SWARM_REMOTE_HUB_ID,
  type SwarmSessionLiveState,
  type SwarmSessionOpenResult,
} from './swarm-catalog-client';
import type { SwarmSessionStreamHandle } from './swarm-service-router';
import type { NativeCompactReceipt } from './transcript-actions-compaction';
import type { NativeRevert } from './transcript-actions-core';
import {
  ensureMobileSwarmServiceWatch,
  mobileWorkspaceRequest,
  openMobileSwarmSessionPage,
  reconcileMobileSwarmSessionReceipt,
  sendMobileSwarmSessionCommand,
  type MobileSwarmRuntimeDeps,
  type MobileSwarmRuntimeOverrides,
  type MobileSwarmWriterTarget,
} from './mobile-swarm-client';
import { isSwarmError, type SwarmIdentity, type SwarmStatus } from './swarm-types';
import {
  clearSwarmTranscriptPageDigest,
  dropSwarmTranscriptOpenFlight,
  flushMobileSwarmDurableTranscript,
  getSwarmTranscriptCache,
  invalidateMobileSwarmDurableTranscriptByAccount,
  invalidateMobileSwarmDurableTranscriptBySession,
  invalidateSwarmTranscriptScope,
  invalidateSwarmTranscriptSession,
  joinSwarmTranscriptOpenFlight,
  mobileSwarmHistoryCacheKey,
  prefetchSwarmTranscript,
  projectSettledSwarmTextMessages,
  readMobileSwarmDurableTranscript,
  setSwarmTranscriptCache,
  writeMobileSwarmDurableTranscript,
  type MobileSwarmDurableHistoryAdapter,
  type SwarmTranscriptCacheKey,
  type SwarmTranscriptPrefetchMode,
  type SwarmTranscriptSessionPartition,
} from './swarm-transcript-cache';
import {
  formatMobileSwarmIdentityKey,
  isMobileSwarmConnected,
  isMobileSwarmRevokedOrSignedOut,
  mobileSwarmAuthorizedAccountKey,
  resolveMobileSwarmIdentity,
} from './mobile-swarm-home';

export type MobileChatController = ReturnType<typeof createChat>;
export type { MobileSwarmDurableHistoryAdapter };
export type MobileSwarmChatDependencies = Parameters<typeof createChat>[1] & {
  runtime?: MobileSwarmRuntimeOverrides;
  durableHistory?: MobileSwarmDurableHistoryAdapter;
};

function resolveMobileDurableHistory(override?: MobileSwarmDurableHistoryAdapter): MobileSwarmDurableHistoryAdapter {
  if (override) return override;
  return {
    read: readMobileSwarmDurableTranscript,
    write: writeMobileSwarmDurableTranscript,
    flush: flushMobileSwarmDurableTranscript,
    invalidateAccount: invalidateMobileSwarmDurableTranscriptByAccount,
    invalidateSession: invalidateMobileSwarmDurableTranscriptBySession,
  };
}

/**
 * Intent-driven mobile Swarm transcript prefetch (touch press-down).
 * Uses ONLY the authenticated Swarm `'session'` service `POST /open` path (never legacy Hub),
 * skips when already cached in memory, never writes durable persistence (visited-session only),
 * and shares its in-flight promise with `createMobileSwarmChat` on press release.
 */
export function prefetchMobileSwarmSession(
  target: ChatTarget,
  options?: {
    mode?: SwarmTranscriptPrefetchMode;
    runtime?: MobileSwarmRuntimeOverrides;
    durableHistory?: MobileSwarmDurableHistoryAdapter;
  },
): Promise<SwarmSessionOpenResult | null> {
  if (!isSwarmChatTarget(target)) return Promise.resolve(null);
  const sid = resolveSwarmSessionSid(target);
  const writerTarget: MobileSwarmWriterTarget = {
    deviceId: target.remote.hostId ?? '',
    instanceId: target.remote.instanceId ?? '',
  };
  const initialScopeMeta = parseSwarmScopeGeneration(target.remote.scopeGeneration);
  const deps = resolveMobileDeps(options?.runtime);
  const accountScope = mobileSwarmAuthorizedAccountKey(deps.status);
  if (
    !sid ||
    !writerTarget.deviceId ||
    !writerTarget.instanceId ||
    !accountScope ||
    !deps.transport ||
    !isMobileSwarmConnected(deps.status) ||
    isMobileSwarmRevokedOrSignedOut(deps.status) ||
    (initialScopeMeta.accountScope && initialScopeMeta.accountScope !== accountScope)
  ) {
    return Promise.resolve(null);
  }
  const capturedLease = `swarm-epoch-${deps.status.membershipEpoch ?? 1}`;
  const partition: SwarmTranscriptSessionPartition = {
    surface: 'mobile',
    accountScope,
    hostId: SWARM_REMOTE_HUB_ID,
    lease: capturedLease,
    deviceId: writerTarget.deviceId,
    instanceId: writerTarget.instanceId,
    sid,
  };
  const durable = resolveMobileDurableHistory(options?.durableHistory);
  return prefetchSwarmTranscript({
    partition,
    writerEpoch: initialScopeMeta.writerEpoch,
    mode: options?.mode ?? 'press',
    fetcher: async () => {
      await ensureMobileSwarmServiceWatch(deps, 'session');
      return openMobileSwarmSessionPage(deps, writerTarget, { sid, limit: 20 });
    },
    isStillValid: () => {
      const latest = resolveMobileDeps(options?.runtime).status;
      return (
        !isMobileSwarmRevokedOrSignedOut(latest) &&
        mobileSwarmAuthorizedAccountKey(latest) === accountScope &&
        `swarm-epoch-${latest.membershipEpoch ?? 1}` === capturedLease
      );
    },
    onRevoked: () => {
      void durable.invalidateAccount(accountScope).catch(() => {});
    },
    onNotFound: () => {
      void durable.invalidateSession(partition).catch(() => {});
    },
  });
}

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
  target?: ChatTarget,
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
        request: mobileWorkspaceRequest(target?.remote, () => resolveMobileDeps(runtimeOverrides), current),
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
): MobileChatController & { swarmNextPrompt: () => string } {
  const sid = resolveSwarmSessionSid(target) ?? target.id;
  const sessionContext = createSwarmSessionContext(target);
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

  const title = sessionContext.title;
  const historySeedShown = signal(false);
  const compactReceipt = signal<NativeCompactReceipt | null>(null);
  const compactionBarrier = signal(false);
  const messageReadError = signal('');
  const messages = signal<Message[]>([]);
  const historyGeneration = signal(0);
  const stagedEdit = signal<string | null>(null);
  const committingEdit = signal<string | null>(null);
  const historyRepairPending = signal(false);
  const inbox = sessionContext.inbox;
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
  const commands = sessionContext.commands;
  const more = signal(false);
  const hasGap = signal(false);
  const active = signal(dependencies?.detachedFirstSend !== true);
  const syncActive = signal(false);
  const queueBusy = sessionContext.queueBusy;
  const queueError = sessionContext.queueError;

  const resolvedSig = signal(false);
  const readOnlySig = signal(false);
  const swarmOfflineSig = signal(false);
  const isWriteBlocked = () => Boolean(readOnlySig() || swarmOfflineSig());
  const streamingIDsSig = signal<ReadonlySet<string>>(EMPTY_STREAMING_IDS);
  const revertSig = signal<NativeRevert | null>(null);
  const historyBusySig = signal(false);
  const sourceDeviceNameSig = signal<string | undefined>(undefined);

  let writerEpoch = initialScopeMeta.writerEpoch ?? 1;
  let authoritativeEpochKnown = false;
  let contentRevision = 0;
  let cachedPageDigest: string | undefined;
  let hasFullPage = false;
  let hasLoadedOlder = false;
  let seededFromReplica = false;
  let cacheDirty = false;
  let epochGeneration = 0;
  let lastEventCut: number | null = null;
  let cursor: string | null = null;
  let alive = true;
  let loadSeq = 0;
  let openFlight: Promise<void> | null = null;
  let olderFlight: Promise<void> | null = null;
  let activeStream: SwarmSessionStreamHandle | null = null;
  let activeWatchIdentity = '';
  let watchGeneration = 0;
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
  const mobileLeaseFrom = (status: SwarmStatus): string => `swarm-epoch-${status.membershipEpoch ?? 1}`;
  const durableHistory = resolveMobileDurableHistory(dependencies?.durableHistory);
  let lastDurableKey = '';
  let lastDurableSignature = '';
  let durableReadAttemptedKey = '';
  const buildCachePartition = (status: SwarmStatus): SwarmTranscriptSessionPartition | null => {
    if (
      !initialChatAccountKey ||
      untracked(retiredSig) ||
      isMobileSwarmRevokedOrSignedOut(status) ||
      mobileSwarmAuthorizedAccountKey(status) !== initialChatAccountKey ||
      !writerTarget.deviceId ||
      !writerTarget.instanceId ||
      !sid
    ) {
      return null;
    }
    return {
      surface: 'mobile',
      accountScope: initialChatAccountKey,
      hostId: SWARM_REMOTE_HUB_ID,
      lease: mobileLeaseFrom(status),
      deviceId: writerTarget.deviceId,
      instanceId: writerTarget.instanceId,
      sid,
    };
  };
  const buildCacheKey = (status: SwarmStatus, epochVal = writerEpoch): SwarmTranscriptCacheKey | null => {
    const partition = buildCachePartition(status);
    if (!partition) return null;
    return { ...partition, writerEpoch: epochVal };
  };
  const buildDurableKey = (status: SwarmStatus, epochVal = writerEpoch): string | null => {
    if (
      !initialChatAccountKey ||
      untracked(retiredSig) ||
      isMobileSwarmRevokedOrSignedOut(status) ||
      mobileSwarmAuthorizedAccountKey(status) !== initialChatAccountKey ||
      !writerTarget.deviceId ||
      !writerTarget.instanceId ||
      !sid
    ) {
      return null;
    }
    return mobileSwarmHistoryCacheKey({
      accountScope: initialChatAccountKey,
      membershipEpoch: status.membershipEpoch ?? 1,
      deviceId: writerTarget.deviceId,
      instanceId: writerTarget.instanceId,
      sid,
      writerEpoch: epochVal,
    });
  };
  const persistSettledTextToDurable = (status: SwarmStatus, replicaSeal: string) => {
    if (!hasFullPage || untracked(readOnlySig)) return;
    const key = buildDurableKey(status, writerEpoch);
    if (!key) return;
    const list = untracked(messages);
    const boundary = list.findIndex(m => m.id === replicaSeal && m.role === 'assistant');
    if (boundary < 0) return;
    const settled = projectSettledSwarmTextMessages(list.slice(0, boundary + 1), untracked(streamingIDsSig));
    if (settled.length === 0) return;
    const signature = settled.map(m => `${m.id}:${m.role}:${m.text.length}:${m.time?.completed ?? ''}:${m.text}`).join('\0');
    if (key === lastDurableKey && signature === lastDurableSignature) return;
    lastDurableKey = key;
    lastDurableSignature = signature;
    const capturedLease = mobileLeaseFrom(status);
    void durableHistory
      .write(key, settled, () => {
        const latest = currentDeps().status;
        return (
          !untracked(retiredSig) &&
          !isMobileSwarmRevokedOrSignedOut(latest) &&
          mobileSwarmAuthorizedAccountKey(latest) === initialChatAccountKey &&
          mobileLeaseFrom(latest) === capturedLease
        );
      })
      .catch(() => {});
  };
  const persistFullPageToCache = (status: SwarmStatus) => {
    if (!hasFullPage || untracked(readOnlySig)) return;
    const key = buildCacheKey(status, writerEpoch);
    if (!key) return;
    setSwarmTranscriptCache(key, {
      sid,
      writerEpoch,
      contentRevision,
      ...(cachedPageDigest ? { pageDigest: cachedPageDigest } : {}),
      messages: untracked(messages),
      next: cursor,
      hasLoadedOlder,
      ...(untracked(sourceDeviceNameSig) ? { sourceDeviceName: untracked(sourceDeviceNameSig) } : {}),
      updatedAt: Date.now(),
    });
    cacheDirty = false;
  };
  const invalidateDigestForLocalMutation = (status: SwarmStatus) => {
    cachedPageDigest = undefined;
    const key = buildCacheKey(status, writerEpoch);
    if (key) clearSwarmTranscriptPageDigest(key);
  };
  const hydrateFromMemoryCache = (status: SwarmStatus): boolean => {
    if (hasFullPage || untracked(resolvedSig) || untracked(messages).length > 0) return false;
    const key = buildCacheKey(status, writerEpoch);
    if (!key) return false;
    const hit = getSwarmTranscriptCache(key);
    if (!hit) return false;
    batch(() => {
      const restored = [...hit.messages];
      messages.set(restored);
      refreshTasksFromMessages(restored);
      cursor = hit.next;
      more.set(Boolean(hit.next));
      hasLoadedOlder = hit.hasLoadedOlder;
      contentRevision = hit.contentRevision;
      cachedPageDigest = hit.pageDigest;
      hasFullPage = true;
      authoritativeEpochKnown = true;
      seededFromReplica = false;
      cacheDirty = false;
      if (hit.sourceDeviceName) sourceDeviceNameSig.set(hit.sourceDeviceName);
      historySeedShown.set(true);
    });
    return true;
  };
  const hydrateFromDurableHistory = (status: SwarmStatus): void => {
    if (hasFullPage || untracked(resolvedSig) || untracked(historySeedShown) || untracked(messages).length > 0) return;
    const key = buildDurableKey(status, writerEpoch);
    if (!key || key === durableReadAttemptedKey) return;
    durableReadAttemptedKey = key;
    const capturedLease = mobileLeaseFrom(status);
    const capturedEpochGen = epochGeneration;
    void durableHistory
      .read(key)
      .then(restored => {
        if (
          !alive ||
          untracked(retiredSig) ||
          !restored?.length ||
          hasFullPage ||
          untracked(resolvedSig) ||
          untracked(messages).length > 0 ||
          capturedEpochGen !== epochGeneration
        ) {
          return;
        }
        const latest = currentDeps().status;
        if (
          isMobileSwarmRevokedOrSignedOut(latest) ||
          mobileSwarmAuthorizedAccountKey(latest) !== initialChatAccountKey ||
          mobileLeaseFrom(latest) !== capturedLease
        ) {
          return;
        }
        const safeTextSeed = projectSettledSwarmTextMessages(restored);
        if (safeTextSeed.length === 0) return;
        seededFromReplica = true;
        batch(() => {
          messages.set(safeTextSeed);
          refreshTasksFromMessages(safeTextSeed);
          historySeedShown.set(true);
          loading.set(false);
        });
        emitMessageCommit({ kind: 'snapshot' });
      })
      .catch(() => {});
  };
  const initialStatus = currentDeps().status;
  if (!hydrateFromMemoryCache(initialStatus)) {
    hydrateFromDurableHistory(initialStatus);
  }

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
    watchGeneration++;
    clearResyncTimer();
    activeWatchIdentity = '';
    if (activeStream) {
      const handle = activeStream;
      activeStream = null;
      handle.close();
    }
  };

  const applyLiveState = (liveState?: SwarmSessionLiveState) => {
    sessionContext.acceptWriter(writerEpoch);
    sessionContext.snapshot(liveState, liveState ? lastEventCut : null);
    if (!liveState) return;
    batch(() => {
      busy.set(liveState.status === 'running');
      if (liveState.pendingPermissions) permissions.set([...liveState.pendingPermissions]);
      if (liveState.pendingQuestions) forms.set([...liveState.pendingQuestions]);
    });
  };

  const scheduleReopen = (delayMs = 120, force = false) => {
    if (!alive || !untracked(active)) return;
    clearResyncTimer();
    resyncTimer = setTimeout(() => {
      resyncTimer = undefined;
      void openLatest(false, force);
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
    const generation = watchGeneration;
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
          if (!alive || generation !== watchGeneration) return;
          const frame = parseSwarmSessionWatchFrame(JSON.stringify(rawFrame.data ?? {}), rawFrame.type);
          if (!frame || (frame.event !== 'error' && frame.sid !== sid)) return;
          if (frame.event === 'ready') {
            if (authoritativeEpochKnown && frame.writerEpoch < writerEpoch) return;
            writerEpoch = frame.writerEpoch;
            authoritativeEpochKnown = true;
            lastEventCut = frame.eventCut;
            sessionContext.acceptWriter(writerEpoch);
            sessionContext.ready(frame.eventCut, frame.nextPrompt);
            streamState.set('live');
            return;
          }
          if (frame.event === 'snapshot') {
            if (authoritativeEpochKnown && frame.writerEpoch < writerEpoch) return;
            const latestStatus = currentDeps().status;
            const epochAdvanced = frame.writerEpoch !== writerEpoch;
            if (epochAdvanced) {
              const partition = buildCachePartition(latestStatus);
              if (partition) {
                invalidateSwarmTranscriptSession(partition, frame.writerEpoch);
                void durableHistory.invalidateSession(partition, frame.writerEpoch).catch(() => {});
              }
              writerEpoch = frame.writerEpoch;
              epochGeneration++;
              hasLoadedOlder = false;
            }
            authoritativeEpochKnown = true;
            contentRevision = epochAdvanced ? frame.contentRevision : Math.max(contentRevision, frame.contentRevision);
            cachedPageDigest = undefined;
            const nextList =
              epochAdvanced || seededFromReplica
                ? [...frame.messages]
                : mergeChronologicalMessages(untracked(messages), frame.messages, false);
            hasFullPage = true;
            seededFromReplica = false;
            batch(() => {
              messages.set(nextList);
              refreshTasksFromMessages(nextList);
              resolvedSig.set(true);
              streamState.set('live');
            });
            persistFullPageToCache(latestStatus);
            emitMessageCommit({ kind: 'snapshot' });
            return;
          }
          if (frame.event === 'session_event') {
            if (frame.writerEpoch !== writerEpoch) return;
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
            sessionContext.event(runtimeEvent);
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
                invalidateDigestForLocalMutation(currentDeps().status);
                if (hasFullPage) cacheDirty = true;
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
              scheduleReopen(150, true);
            }
            return;
          }
          if (frame.event === 'tail_resync' || frame.event === 'epoch_changed') {
            if (frame.event === 'epoch_changed' && typeof frame.currentEpoch === 'number' && frame.currentEpoch > writerEpoch) {
              const partition = buildCachePartition(currentDeps().status);
              if (partition) {
                invalidateSwarmTranscriptSession(partition, frame.currentEpoch);
                void durableHistory.invalidateSession(partition, frame.currentEpoch).catch(() => {});
              }
              writerEpoch = frame.currentEpoch;
              epochGeneration++;
              contentRevision = 0;
              cachedPageDigest = undefined;
              hasFullPage = false;
              hasLoadedOlder = false;
              seededFromReplica = false;
              cacheDirty = false;
              loadSeq++;
            }
            if (frame.event === 'epoch_changed') applyLiveState(frame.liveState);
            stopSessionWatch();
            scheduleReopen(50, true);
            return;
          }
          if (frame.event === 'error') {
            applyLiveState(frame.liveState);
            streamState.set('disconnected');
          }
        },
        onClosed: reason => {
          if (!alive || generation !== watchGeneration) return;
          watchGeneration++;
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

  async function openLatest(showSpinner = true, force = false): Promise<void> {
    if (!alive) return;
    if (openFlight && !force) return openFlight;
    const deps = currentDeps();
    if (!isMobileSwarmConnected(deps.status) || !deps.transport) {
      messageReadError.set('swarm_disconnected');
      return;
    }
    const capturedLease = mobileLeaseFrom(deps.status);
    const requestEpoch = writerEpoch;
    const canSendKnown =
      hasFullPage &&
      !seededFromReplica &&
      typeof cachedPageDigest === 'string' &&
      cachedPageDigest.length > 0 &&
      Number.isSafeInteger(writerEpoch) &&
      writerEpoch > 0;
    const knownFields = canSendKnown
      ? {
          knownContentRevision: contentRevision,
          knownWriterEpoch: writerEpoch,
          knownPageDigest: cachedPageDigest,
        }
      : {};
    const seq = ++loadSeq;
    const work = (async () => {
      if (showSpinner && !untracked(resolvedSig) && !untracked(historySeedShown)) loading.set(true);
      try {
        const requestPartition = buildCachePartition(deps.status);
        if (force && requestPartition) {
          dropSwarmTranscriptOpenFlight(requestPartition);
        }
        const sharedFlight = !force && !canSendKnown && requestPartition ? joinSwarmTranscriptOpenFlight(requestPartition, authoritativeEpochKnown ? requestEpoch : initialScopeMeta.writerEpoch) : null;
        let res: SwarmSessionOpenResult;
        if (sharedFlight) {
          res = await sharedFlight;
        } else {
          await ensureMobileSwarmServiceWatch(deps, 'session');
          res = await openMobileSwarmSessionPage(deps, writerTarget, { sid, limit: 20, ...knownFields });
        }
        const latestStatus = currentDeps().status;
        if (
          !alive ||
          untracked(retiredSig) ||
          seq !== loadSeq ||
          isMobileSwarmRevokedOrSignedOut(latestStatus) ||
          mobileSwarmAuthorizedAccountKey(latestStatus) !== initialChatAccountKey ||
          mobileLeaseFrom(latestStatus) !== capturedLease
        ) {
          return;
        }
        if (authoritativeEpochKnown && res.writerEpoch < writerEpoch) return;
        const epochChanged = res.writerEpoch !== writerEpoch;
        const epochAdvanced = epochChanged && (!authoritativeEpochKnown || res.writerEpoch > writerEpoch);
        if (epochAdvanced) {
          const partition = buildCachePartition(latestStatus);
          if (partition) {
            invalidateSwarmTranscriptSession(partition, res.writerEpoch);
            void durableHistory.invalidateSession(partition, res.writerEpoch).catch(() => {});
          }
          writerEpoch = res.writerEpoch;
          epochGeneration++;
          hasLoadedOlder = false;
          contentRevision = res.contentRevision;
          cachedPageDigest = undefined;
          cacheDirty = false;
        }
        if (!res.readOnly) authoritativeEpochKnown = true;
        const acceptedUnchanged =
          res.unchanged === true &&
          canSendKnown &&
          hasFullPage &&
          !epochAdvanced &&
          !res.readOnly &&
          res.writerEpoch === requestEpoch;
        lastEventCut = res.eventCut;
        let nextMessages: Message[] | null = null;
        if (acceptedUnchanged) {
          contentRevision = Math.max(contentRevision, res.contentRevision);
          cachedPageDigest = res.pageDigest ?? cachedPageDigest;
          if (!hasLoadedOlder) cursor = res.next;
          hasFullPage = true;
          seededFromReplica = false;
        } else if (res.readOnly) {
          if (hasFullPage && !epochAdvanced && res.contentRevision <= contentRevision) {
            // Preserve existing full rich messages when falling back to read-only replica; never cache replica as full page.
          } else {
            nextMessages = [...res.messages];
            hasFullPage = false;
            seededFromReplica = true;
            cachedPageDigest = undefined;
            hasLoadedOlder = false;
            cursor = res.next;
            contentRevision = Math.max(contentRevision, res.contentRevision);
          }
        } else {
          nextMessages =
            epochAdvanced || seededFromReplica
              ? [...res.messages]
              : mergeChronologicalMessages(untracked(messages), res.messages, false);
          if (epochAdvanced || seededFromReplica || !hasLoadedOlder) {
            cursor = res.next;
          }
          if (epochAdvanced || seededFromReplica) hasLoadedOlder = false;
          hasFullPage = true;
          seededFromReplica = false;
          contentRevision = epochAdvanced ? res.contentRevision : Math.max(contentRevision, res.contentRevision);
          cachedPageDigest = res.pageDigest;
        }
        batch(() => {
          if (nextMessages !== null) {
            messages.set(nextMessages);
            refreshTasksFromMessages(nextMessages);
          }
          more.set(Boolean(cursor));
          readOnlySig.set(res.readOnly);
          if (res.sourceDeviceName) sourceDeviceNameSig.set(res.sourceDeviceName);
          applyLiveState(res.liveState);
          resolvedSig.set(true);
          loading.set(false);
          messageReadError.set('');
          historyError.set('');
        });
        if (!res.readOnly && hasFullPage) {
          if (res.replicaSeal) persistSettledTextToDurable(latestStatus, res.replicaSeal);
          else if (requestPartition) {
            lastDurableSignature = '';
            void durableHistory.invalidateSession(requestPartition).catch(() => {});
          }
        }
        if (!res.readOnly && hasFullPage && !acceptedUnchanged) {
          persistFullPageToCache(latestStatus);
        }
        emitMessageCommit({ kind: 'snapshot' });
        if (!res.readOnly && untracked(active)) {
          startSessionWatch();
        } else {
          stopSessionWatch();
          streamState.set('inactive');
        }
      } catch (err) {
        if (!alive || seq !== loadSeq) return;
        if (isSwarmError(err) && (err.code === 'revoked' || err.code === 'denied')) {
          clearSessionStateOnRevocation();
          return;
        }
        const errRec = record(err);
        if (errRec.status === 404 || errRec.code === 'not_found') {
          const partition = buildCachePartition(currentDeps().status);
          if (partition) {
            invalidateSwarmTranscriptSession(partition);
            void durableHistory.invalidateSession(partition).catch(() => {});
          }
        }
        const msg = err instanceof Error ? err.message : String(err ?? 'Failed to open Swarm session');
        batch(() => {
          if (untracked(messages).length === 0) historySeedShown.set(false);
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
    const capturedLease = mobileLeaseFrom(deps.status);
    const capturedEpochGen = epochGeneration;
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
        const latestStatus = currentDeps().status;
        if (
          !alive ||
          untracked(retiredSig) ||
          capturedEpochGen !== epochGeneration ||
          isMobileSwarmRevokedOrSignedOut(latestStatus) ||
          mobileSwarmAuthorizedAccountKey(latestStatus) !== initialChatAccountKey ||
          mobileLeaseFrom(latestStatus) !== capturedLease
        ) {
          return;
        }
        cursor = res.next === before ? null : res.next;
        hasLoadedOlder = true;
        const merged = mergeChronologicalMessages(untracked(messages), res.messages, true);
        batch(() => {
          messages.set(merged);
          refreshTasksFromMessages(merged);
          more.set(Boolean(cursor));
          olderLoading.set(false);
        });
        if (hasFullPage && !untracked(readOnlySig)) {
          if (res.replicaSeal && !res.readOnly && res.writerEpoch === writerEpoch) persistSettledTextToDurable(latestStatus, res.replicaSeal);
          persistFullPageToCache(latestStatus);
        }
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
    if (!alive || untracked(retiredSig) || untracked(sending) || untracked(queueEdit) || untracked(queueBusy) || untracked(isWriteBlocked)) {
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
              command: options.inputMode !== 'shell' && !options.prepare && !untracked(durable.references).length
                ? slashCommand(textVal.replace(/^\/\u2003/, '/')) : undefined,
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

      const kind = submission.delivery === 'queue' && submission.inputMode !== 'shell' ? 'queue' : 'prompt';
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
        const optimisticUser = submission.inputMode !== 'shell' && submission.delivery !== 'queue' && !submission.command && messageFrom({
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
        invalidateDigestForLocalMutation(currentDeps().status);
        if (hasFullPage && !untracked(readOnlySig)) persistFullPageToCache(currentDeps().status);
        await durable.flush();
        if (submission.quotes?.length) {
          dependencies?.onQuotesAdmitted?.(submission.quotes);
        }
        scheduleReopen(150, true);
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
      invalidateDigestForLocalMutation(currentDeps().status);
      scheduleReopen(150, true);
      return true;
    }
    if (res.errorMessage || res.errorCode) error.set(res.errorMessage || res.errorCode || 'Command failed');
    return false;
  }

  const queue = sessionContext.bindQueue(durable,
    () => alive && !untracked(retiredSig) && !untracked(isWriteBlocked) && swarmScope() ? writerEpoch : undefined,
    input => sendMobileSwarmSessionCommand(currentDeps(), writerTarget, input), () => scheduleReopen(0, true));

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
      invalidateDigestForLocalMutation(currentDeps().status);
      await durable.flush();
      scheduleReopen(50, true);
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
    epochGeneration++;
    hasFullPage = false;
    hasLoadedOlder = false;
    seededFromReplica = false;
    cachedPageDigest = undefined;
    cacheDirty = false;
    stopSessionWatch();
    seenEventKeys.clear();
    if (initialChatAccountKey) {
      invalidateSwarmTranscriptScope({ surface: 'mobile', accountScope: initialChatAccountKey });
      void durableHistory.invalidateAccount(initialChatAccountKey).catch(() => {});
    }
    const wipeStorage = Boolean(initialIdentity);
    batch(() => {
      retiredSig.set(true);
      resolvedSig.set(false);
      historySeedShown.set(false);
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
        if (cacheDirty && hasFullPage && !untracked(readOnlySig)) {
          persistFullPageToCache(deps.status);
        }
        durableHistory.flush(buildDurableKey(deps.status, writerEpoch));
        stopSessionWatch();
        if (!isActive) streamState.set('inactive');
        return;
      }
      if (!hasFullPage && !untracked(resolvedSig) && untracked(messages).length === 0) {
        if (!hydrateFromMemoryCache(deps.status)) {
          hydrateFromDurableHistory(deps.status);
        }
      }
      if (!connected) {
        // Same authorized account is temporarily offline: keep already-loaded messages visible
        // and explicitly mark disconnected/read-only without falling back to any legacy Host.
        if (cacheDirty && hasFullPage && !untracked(readOnlySig)) {
          persistFullPageToCache(deps.status);
        }
        stopSessionWatch();
        swarmOfflineSig.set(true);
        streamState.set('disconnected');
        if (!untracked(resolvedSig) && !untracked(historySeedShown)) {
          messageReadError.set('swarm_offline');
        }
        return;
      }
      swarmOfflineSig.set(offline);
      if (!offline || (!untracked(resolvedSig) && !untracked(historySeedShown))) {
        void openLatest(!untracked(resolvedSig) && !untracked(historySeedShown));
      }
    });
  });

  const dispose = () => {
    if (!alive) return;
    const latestStatus = currentDeps().status;
    if (cacheDirty && hasFullPage && !untracked(readOnlySig)) {
      persistFullPageToCache(latestStatus);
    }
    durableHistory.flush(buildDurableKey(latestStatus, writerEpoch));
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
  const canSend = () => !isWriteBlocked() && !sending() && !queueEdit() && !queueBusy() && swarmScope() !== null;
  const scopedChatTarget = sessionContext.scope;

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
    sessionWork: sessionContext.work,
    swarmNextPrompt: sessionContext.nextPrompt,
    scopedChatTarget,
    captureOperation: () => ({
      scope: swarmScope(),
      generation: typeof epoch === 'function' ? epoch() : 1,
      current: isCurrent,
      request: mobileWorkspaceRequest(target?.remote, currentDeps, () => isCurrent() && !isWriteBlocked()),
    }),
    initialHistoryPending: () => !resolvedSig() && !historySeedShown() && loading(),
    historyDisplayable: () => historySeedShown() || resolvedSig() || messages().length > 0,
    historyActionStorageKey,
    draftRevision: durable.draftRevision,
    compact: () => runSlashCommand('compact'),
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
      void openLatest(false, true);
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
      await openLatest(false, true);
    },
    readSessionRecord: async () => ({
      id: sid,
      title: untracked(title),
      directory: target.directory,
      ...(untracked(sourceDeviceNameSig) ? { sourceDeviceName: untracked(sourceDeviceNameSig) } : {}),
    }),
    loadCommands: () => sessionContext.loadCommands(() => openMobileSwarmSessionPage(currentDeps(), writerTarget, { sid, commandsOnly: true, allowReplica: false }),
      () => alive && !untracked(retiredSig) && !untracked(isWriteBlocked) && swarmScope() ? writerEpoch : undefined),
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
    ...queue,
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

  return controller as unknown as MobileChatController & { swarmNextPrompt: () => string };
}
