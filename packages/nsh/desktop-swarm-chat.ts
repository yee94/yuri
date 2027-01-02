import { batch, cleanup, computed, effect, signal, untracked } from 'nsh';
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
import { bindRequest, native } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { createSwarmSessionContext } from './swarm-session-context';
import { app, epoch, resolveActiveHostRuntime, type createChat, type SendOptions } from './state';
import {
  buildSwarmDraftHostKey,
  createFetchBinaryPut,
  isSwarmChatTarget,
  openSwarmSessionPage,
  parseSwarmScopeGeneration,
  parseSwarmSessionWatchFrame,
  reconcileSwarmSessionReceipt,
  resolveSwarmSessionSid,
  sendSwarmSessionCommand,
  subscribeSwarmGatewayStream,
  uploadSwarmSessionAttachment,
  type SwarmBinaryPutFn,
  type SwarmSessionLiveState,
  type SwarmSessionOpenResult,
} from './swarm-catalog-client';
import {
  clearSwarmTranscriptPageDigest,
  dropSwarmTranscriptOpenFlight,
  getSwarmTranscriptCache,
  invalidateSwarmTranscriptScope,
  invalidateSwarmTranscriptSession,
  joinSwarmTranscriptOpenFlight,
  prefetchSwarmTranscript,
  setSwarmTranscriptCache,
  type SwarmTranscriptCacheKey,
  type SwarmTranscriptPrefetchMode,
  type SwarmTranscriptSessionPartition,
} from './swarm-transcript-cache';
import type { NativeCompactReceipt } from './transcript-actions-compaction';
import type { NativeRevert } from './transcript-actions-core';

export type DesktopChatController = ReturnType<typeof createChat>;

export type SwarmDesktopChatDependencies = Parameters<typeof createChat>[1] & {
  swarmBinaryPut?: SwarmBinaryPutFn;
  swarmOffline?: () => boolean;
  sourceOffline?: () => boolean;
  refreshDevices?: () => Promise<void>;
};
type MessageCommit = { kind: 'snapshot'; error?: string } | { kind: 'patch'; messages: readonly Message[] };

const EMPTY_STREAMING_IDS: ReadonlySet<string> = new Set();
const EMPTY_TASKS: readonly NativeTask[] = Object.freeze([]);
let swarmChatStreamSeq = 0;

function isLoopbackGatewayUrl(rawUrl?: string | null): string | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return null;
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    return trimmed.replace(/\/+$/, '');
  }
  return null;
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
 * Intent-driven desktop Swarm transcript prefetch (hover dwell / pointer press-down).
 * Uses ONLY the authenticated Swarm `/api/yuri/swarm/catalog/session/open` path (never legacy Hub),
 * skips when already cached in memory, bounds concurrent hover flights, and shares its in-flight
 * promise with `createSwarmDesktopChat` when the user completes the click.
 */
export function prefetchSwarmDesktopSession(
  target: ChatTarget,
  options?: {
    mode?: SwarmTranscriptPrefetchMode;
    scope?: RuntimeScope | null;
    request?: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  },
): Promise<SwarmSessionOpenResult | null> {
  if (!isSwarmChatTarget(target)) return Promise.resolve(null);
  const sid = resolveSwarmSessionSid(target);
  const parsedScopeMeta = parseSwarmScopeGeneration(target.remote.scopeGeneration);
  const accountScope = parsedScopeMeta.accountScope ?? '';
  const deviceId = target.remote.hostId ?? '';
  const instanceId = target.remote.instanceId ?? '';
  const boundRuntime = resolveActiveHostRuntime();
  const resolveScope = (): RuntimeScope | null =>
    options?.scope !== undefined
      ? runtimeScopeFrom(options.scope)
      : runtimeScopeFrom(boundRuntime ? boundRuntime.runtimeScope() : app.runtimeScope());
  const online = untracked(() => (boundRuntime ? boundRuntime.online() : app.online()));
  const scope = untracked(resolveScope);
  if (!sid || !scope || !online || !accountScope || !deviceId || !instanceId) {
    return Promise.resolve(null);
  }
  const partition: SwarmTranscriptSessionPartition = {
    surface: 'desktop',
    accountScope,
    hostId: scope.hostID,
    lease: scope.lease,
    deviceId,
    instanceId,
    sid,
  };
  const req = options?.request ?? bindRequest(scope);
  return prefetchSwarmTranscript({
    partition,
    writerEpoch: parsedScopeMeta.writerEpoch,
    mode: options?.mode ?? 'hover',
    fetcher: () => openSwarmSessionPage(req, { sid, limit: 20, prefetch: true }),
    isStillValid: () => sameRuntimeScope(untracked(resolveScope), scope),
  });
}

/**
 * Single-source Swarm session controller for DesktopChat.
 * Implements the same controller surface as `createChat` so `DesktopChat` renders local,
 * legacy-remote, and cross-device Swarm sessions through one unified UI implementation.
 */
export function createSwarmDesktopChat(
  target: ChatTarget,
  dependencies: SwarmDesktopChatDependencies = {},
): DesktopChatController & { swarmNextPrompt: () => string; sourceOffline: () => boolean; selection: () => Row; saveSelection: (choice: Row) => Promise<void> } {
  const sid = resolveSwarmSessionSid(target) ?? target.id;
  const sessionContext = createSwarmSessionContext(target);
  const boundRuntime = resolveActiveHostRuntime();
  const chatConnection = () => (boundRuntime ? boundRuntime.connection() : app.connection());
  const chatRuntimeScope = () => (boundRuntime ? boundRuntime.runtimeScope() : app.runtimeScope());
  const chatEpoch = () => (boundRuntime ? boundRuntime.epoch() : epoch());
  const chatOnline = () => (boundRuntime ? boundRuntime.online() : app.online());

  const connectionAtOpen = chatConnection();
  const connectionID = connectionAtOpen?.id ?? `unconnected:${chatEpoch()}`;
  const parsedScopeMeta = parseSwarmScopeGeneration(target.remote?.scopeGeneration);
  const draftHost = target.remote
    ? buildSwarmDraftHostKey({
        connectionId: connectionID,
        accountScope: parsedScopeMeta.accountScope,
        deviceId: target.remote.hostId,
        instanceId: target.remote.instanceId,
      })
    : connectionID;

  const durable = openDraft(draftHost, target, {
    ...(dependencies?.deviceChatPreferences
      ? {
          persistChatDraft: () => dependencies.deviceChatPreferences!()?.persistChatDraft ?? null,
        }
      : {}),
  });
  const { draft, attachments, pendingSend, queueEdit } = durable;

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
  const isSwarmOffline = () => Boolean(dependencies?.swarmOffline?.());
  const sourceUnavailable = signal(false);
  const peerDown = computed(() => Boolean(dependencies.sourceOffline?.()));
  const isSourceOffline = computed(() => peerDown() || sourceUnavailable());
  const isWriteBlocked = () => Boolean(readOnlySig() || isSwarmOffline() || isSourceOffline());
  const retiredSig = signal(false);
  const streamingIDsSig = signal<ReadonlySet<string>>(EMPTY_STREAMING_IDS);
  const revertSig = signal<NativeRevert | null>(null);
  const historyBusySig = signal(false);
  const sourceDeviceNameSig = signal<string | undefined>(undefined);

  const initialScopeMeta = parseSwarmScopeGeneration(target.remote?.scopeGeneration);
  const accountScope = parsedScopeMeta.accountScope || 'unscoped';
  const targetDeviceId = target.remote?.hostId ?? '';
  const targetInstanceId = target.remote?.instanceId ?? '';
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
  let stopWatch: (() => void) | null = null;
  let activeWatchKey = '';
  let watchGeneration = 0;
  let resyncTimer: ReturnType<typeof setTimeout> | undefined;
  const seenEventKeys = new Set<string>();
  const messageCommitListeners = new Set<(commit: MessageCommit) => void>();
  const sessionObservers = new Map<string, Set<(event: RuntimeEvent) => void>>();

  const currentScope = (): RuntimeScope | null => runtimeScopeFrom(chatRuntimeScope());
  const makeRequest = () => bindRequest(currentScope());
  const buildCachePartition = (scope: RuntimeScope | null): SwarmTranscriptSessionPartition | null => {
    if (!scope || !scope.hostID || !scope.lease || !parsedScopeMeta.accountScope || !targetDeviceId || !targetInstanceId || !sid) return null;
    return {
      surface: 'desktop',
      accountScope,
      hostId: scope.hostID,
      lease: scope.lease,
      deviceId: targetDeviceId,
      instanceId: targetInstanceId,
      sid,
    };
  };
  const buildCacheKey = (scope: RuntimeScope | null, epochVal = writerEpoch): SwarmTranscriptCacheKey | null => {
    const partition = buildCachePartition(scope);
    if (!partition) return null;
    return { ...partition, writerEpoch: epochVal };
  };
  const selection = signal<Row>({});
  let selectionVersion = 0;
  const saveSelection = async (choice: Row) => {
    const scope = currentScope();
    if (!scope || !alive || untracked(isWriteBlocked)) throw new Error('page_operation_stale');
    const version = ++selectionVersion;
    const result = await sendSwarmSessionCommand(makeRequest(), {
      sid, writerEpoch, commandId: generateId(), kind: 'selection', body: choice,
    });
    if (!alive || version !== selectionVersion || !sameRuntimeScope(currentScope(),scope) ||
        (result.status !== 'admitted' && result.status !== 'duplicate') || result.receipt?.status !== 'completed') {
      throw new Error('session_selection_failed');
    }
    selectionVersion++;
    selection.set({...untracked(selection), ...choice});
  };
  const isCurrent = () => alive && !retiredSig();
  const activeFirstSendLeases = new Map<string, () => boolean>();
  const hasActiveFirstSendLease = () => {
    for (const [key, check] of activeFirstSendLeases) {
      if (check()) return true;
      activeFirstSendLeases.delete(key);
    }
    return false;
  };
  const projectTasks = createTasksProjection();
  const tasksSig = signal<readonly NativeTask[]>(EMPTY_TASKS);
  const refreshTasksFromMessages = (list: readonly Message[]) => {
    const next = projectTasks(list) ?? EMPTY_TASKS;
    const prev = untracked(tasksSig);
    if (next !== prev && (next.length || prev.length)) {
      tasksSig.set(next);
    }
  };
  const persistFullPageToCache = (scope: RuntimeScope | null) => {
    if (!hasFullPage || untracked(readOnlySig)) return;
    const key = buildCacheKey(scope, writerEpoch);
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
  const invalidateDigestForLocalMutation = (scope: RuntimeScope | null) => {
    cachedPageDigest = undefined;
    const key = buildCacheKey(scope, writerEpoch);
    if (key) clearSwarmTranscriptPageDigest(key);
  };
  const hydrateFromMemoryCache = (scope: RuntimeScope | null): boolean => {
    if (hasFullPage || untracked(resolvedSig) || untracked(messages).length > 0) return false;
    const key = buildCacheKey(scope, writerEpoch);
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
  hydrateFromMemoryCache(currentScope());
  let attachmentOperation = 0;

  function resolveBinaryPut(): SwarmBinaryPutFn | null {
    if (dependencies?.swarmBinaryPut) return dependencies.swarmBinaryPut;
    if (typeof fetch !== 'function') return null;
    const conn = chatConnection();
    const loopback = isLoopbackGatewayUrl(conn?.url);
    if (!loopback) return null;
    return createFetchBinaryPut(loopback);
  }

  async function uploadStagedAttachmentsForSend(
    files: readonly Attachment[],
    scope: RuntimeScope,
  ): Promise<{ files: Attachment[]; stagedUrisToDiscard: string[] }> {
    const hasLocal = files.some(f => f.kind !== 'contact' && localAttachmentURI(f.uri));
    if (!hasLocal) return { files: [...files], stagedUrisToDiscard: [] };
    const uploaded: Attachment[] = [];
    const stagedUrisToDiscard: string[] = [];

    for (const file of files) {
      if (file.kind === 'contact' || !localAttachmentURI(file.uri)) {
        uploaded.push({ ...file });
        continue;
      }

      // 1. Prefer injected binaryPut when caller provides direct HTTP transport (tests / non-NSH).
      if (dependencies?.swarmBinaryPut) {
        const dataUri = await native<string | null>('runtime.previewStagedAttachment', {
          uri: file.uri,
          expectedHost: scope,
        });
        if (!dataUri) {
          throw Object.assign(new Error('Staged attachment is no longer available'), {
            code: 'staged_attachment_not_found',
          });
        }
        const remoteFile = await uploadSwarmSessionAttachment(dependencies.swarmBinaryPut, {
          attachmentId: file.uri,
          sid,
          name: file.name,
          mime: file.mime,
          dataUri,
          temporary: true,
        });
        stagedUrisToDiscard.push(file.uri);
        uploaded.push({
          uri: remoteFile.uri,
          name: remoteFile.name,
          mime: remoteFile.mime,
        });
        continue;
      }

      // 2. Native host bridge path: pass explicit `swarmTarget: { sid }` so the native host streams
      // authenticated binary PUT `/api/yuri/swarm/catalog/session/attachment/:id?sid=...&storage=temporary`.
      // Require `swarmVerified === true` so an un-updated host can NEVER silently leak a local host path to a remote writer!
      let bridgeResult: Row | null = null;
      try {
        const raw = await native<unknown>('runtime.uploadStagedAttachment', {
          uri: file.uri,
          name: file.name,
          mime: file.mime,
          expectedHost: scope,
          swarmTarget: { sid },
        });
        bridgeResult = record(raw);
      } catch {
        bridgeResult = null;
      }
      const verifiedUri =
        bridgeResult && bridgeResult.swarmVerified === true ? text(bridgeResult.uri).trim() : '';
      if (verifiedUri) {
        stagedUrisToDiscard.push(file.uri);
        uploaded.push({
          uri: verifiedUri,
          name: text(bridgeResult!.name).trim() || file.name,
          mime: text(bridgeResult!.mime).trim() || file.mime,
        });
        continue;
      }

      // 3. Fallback to direct loopback binary PUT when JS runtime provides a real fetch stack.
      const binaryPut = resolveBinaryPut();
      if (!binaryPut) {
        throw Object.assign(
          new Error('Swarm cross-device attachment upload requires host bridge swarmTarget support'),
          { code: 'attachment_upload_requires_swarm_bridge' },
        );
      }
      const dataUri = await native<string | null>('runtime.previewStagedAttachment', {
        uri: file.uri,
        expectedHost: scope,
      });
      if (!dataUri) {
        throw Object.assign(new Error('Staged attachment is no longer available'), {
          code: 'staged_attachment_not_found',
        });
      }
      const remoteFile = await uploadSwarmSessionAttachment(binaryPut, {
        attachmentId: file.uri,
        sid,
        name: file.name,
        mime: file.mime,
        dataUri,
        temporary: true,
      });
      stagedUrisToDiscard.push(file.uri);
      uploaded.push({
        uri: remoteFile.uri,
        name: remoteFile.name,
        mime: remoteFile.mime,
      });
    }
    return { files: uploaded, stagedUrisToDiscard };
  }

  function captureAttachment(
    page?: Readonly<{ scope: RuntimeScope | null; current: () => boolean }>,
    selection?: { start: number; end: number },
    citationOptions?: { includeIconSlot?: boolean },
  ) {
    const expectedHost = currentScope() ? Object.freeze({ ...currentScope()! }) : null;
    const capturedTarget = Object.freeze({ ...target });
    const revision = durable.revision();
    const draftRev = durable.draftRevision();
    const pageOperation = `swarm_attachment_${sid}_${++attachmentOperation}`;
    let checkpoint: number | undefined;
    let adoptionWrite: Promise<void> | undefined;
    let caret: number | undefined;
    let caretRevision: number | undefined;
    let settled = false;
    let truncated = false;
    const valid = () =>
      !settled &&
      alive &&
      !untracked(isWriteBlocked) &&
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
    activeWatchKey = '';
    if (stopWatch) {
      const stop = stopWatch;
      stopWatch = null;
      stop();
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
    const scope = currentScope();
    if (!alive || !untracked(active) || !scope || untracked(readOnlySig)) {
      stopSessionWatch();
      streamState.set('inactive');
      return;
    }
    const watchIdentity = `${scope.hostID}\0${scope.lease}\0${sid}\0${writerEpoch}\0${lastEventCut ?? ''}`;
    if (stopWatch && activeWatchKey === watchIdentity) return;
    stopSessionWatch();
    activeWatchKey = watchIdentity;
    const generation = watchGeneration;
    streamState.set('connecting');
    const key = `swarm-session:${++swarmChatStreamSeq}`;
    const qs = new URLSearchParams({ sid, writerEpoch: String(writerEpoch) });
    if (typeof lastEventCut === 'number' && Number.isFinite(lastEventCut)) {
      qs.set('afterEvent', String(lastEventCut));
    }
    stopWatch = subscribeSwarmGatewayStream({
      scope,
      key,
      path: `/api/yuri/swarm/catalog/session/watch?${qs.toString()}`,
      onData: (data, eventName) => {
        if (!alive || generation !== watchGeneration) return;
        const frame = parseSwarmSessionWatchFrame(data, eventName);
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
          const epochAdvanced = frame.writerEpoch !== writerEpoch;
          if (epochAdvanced) {
            const partition = buildCachePartition(currentScope());
            if (partition) invalidateSwarmTranscriptSession(partition, frame.writerEpoch);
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
          persistFullPageToCache(currentScope());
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
              invalidateDigestForLocalMutation(currentScope());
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
            const partition = buildCachePartition(currentScope());
            if (partition) invalidateSwarmTranscriptSession(partition, frame.currentEpoch);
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
          if (untracked(active)) void dependencies.refreshDevices?.();
        }
      },
      onReconnected: () => {
        if (!alive || generation !== watchGeneration) return;
        scheduleReopen(50, true);
      },
      onDisconnected: () => {
        if (!alive || generation !== watchGeneration) return;
        streamState.set('disconnected');
        if (untracked(active)) void dependencies.refreshDevices?.();
      },
    });
  };

  async function openLatest(showSpinner = true, force = false): Promise<void> {
    if (!alive) return;
    if (openFlight && !force) return openFlight;
    const scope = currentScope();
    if (!scope) {
      messageReadError.set('scope_required');
      return;
    }
    const seq = ++loadSeq;
    const req = makeRequest();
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
    const shouldRunLocalSeed =
      !hasFullPage &&
      !untracked(resolvedSig) &&
      !untracked(historySeedShown) &&
      untracked(messages).length === 0;
    const work = (async () => {
      if (showSpinner && !untracked(resolvedSig) && !untracked(historySeedShown)) loading.set(true);
      let authoritativeSettled = false;
      if (shouldRunLocalSeed) {
        void openSwarmSessionPage(req, { sid, limit: 20, localOnly: true, allowReplica: true })
          .then(seedRes => {
            if (
              !alive ||
              authoritativeSettled ||
              seq !== loadSeq ||
              hasFullPage ||
              untracked(resolvedSig) ||
              untracked(messages).length > 0 ||
              !sameRuntimeScope(currentScope(), scope)
            ) {
              return;
            }
            if (initialScopeMeta.writerEpoch && seedRes.writerEpoch !== initialScopeMeta.writerEpoch) {
              return;
            }
            if (!seedRes.readOnly || seedRes.messages.length === 0) return;
            seededFromReplica = true;
            batch(() => {
              const seeded = [...seedRes.messages];
              messages.set(seeded);
              refreshTasksFromMessages(seeded);
              historySeedShown.set(true);
              loading.set(false);
            });
            emitMessageCommit({ kind: 'snapshot' });
          })
          .catch(() => {
            // Fast local-only miss/error is expected when no local replica exists; authoritative open owns final state.
          });
      }
      try {
        const version = selectionVersion;
        const partition = buildCachePartition(scope);
        if (force && partition) {
          dropSwarmTranscriptOpenFlight(partition);
        }
        const sharedFlight = !force && !canSendKnown && partition ? joinSwarmTranscriptOpenFlight(partition, authoritativeEpochKnown ? requestEpoch : initialScopeMeta.writerEpoch) : null;
        const res = sharedFlight
          ? await sharedFlight
          : await openSwarmSessionPage(req, { sid, limit: 20, ...knownFields });
        authoritativeSettled = true;
        if (!alive || seq !== loadSeq || !sameRuntimeScope(currentScope(), scope)) return;
        if (authoritativeEpochKnown && res.writerEpoch < writerEpoch) return;
        if (version === selectionVersion && res.liveState?.selection) selection.set(res.liveState.selection);
        const epochChanged = res.writerEpoch !== writerEpoch;
        const epochAdvanced = epochChanged && (!authoritativeEpochKnown || res.writerEpoch > writerEpoch);
        if (epochAdvanced) {
          const partition = buildCachePartition(scope);
          if (partition) invalidateSwarmTranscriptSession(partition, res.writerEpoch);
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
            // Keep existing rich full messages while reflecting read-only fallback; never cache replica as full page.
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
          sourceUnavailable.set(false);
          if (res.sourceDeviceName) sourceDeviceNameSig.set(res.sourceDeviceName);
          applyLiveState(res.liveState);
          resolvedSig.set(true);
          loading.set(false);
          messageReadError.set('');
          historyError.set('');
        });
        if (!res.readOnly && hasFullPage && !acceptedUnchanged) {
          persistFullPageToCache(scope);
        }
        emitMessageCommit({ kind: 'snapshot' });
        if (!untracked(isWriteBlocked) && untracked(active)) {
          startSessionWatch();
        } else {
          stopSessionWatch();
          streamState.set('inactive');
        }
      } catch (err) {
        authoritativeSettled = true;
        if (!alive || seq !== loadSeq || !sameRuntimeScope(currentScope(), scope)) return;
        const msg = err instanceof Error ? err.message : String(err ?? 'Failed to open Swarm session');
        const errRec = record(err);
        const code = text(errRec.code);
        const status = typeof errRec.status === 'number' ? errRec.status : undefined;
        const missing = code === 'not_found' || status === 404;
        const denied = code === 'denied' || code === 'revoked' || code === 'unauthorized' || status === 401 || status === 403;
        if (missing) {
          const partition = buildCachePartition(scope);
          if (partition) invalidateSwarmTranscriptSession(partition);
        } else if (denied) {
          invalidateSwarmTranscriptScope({ surface: 'desktop', accountScope, hostId: scope.hostID });
        }
        if (missing || denied) {
          stopSessionWatch();
          epochGeneration++;
          hasFullPage = hasLoadedOlder = seededFromReplica = cacheDirty = false;
          cachedPageDigest = undefined;
          cursor = null;
          batch(() => {
            messages.set([]);
            tasksSig.set(EMPTY_TASKS);
            busy.set(false);
            permissions.set([]);
            forms.set([]);
            inbox.set([]);
            sessionContext.snapshot({ status: 'unknown', children: [], updatedAt: Date.now() });
            streamingIDsSig.set(EMPTY_STREAMING_IDS);
            streamState.set('disconnected');
            more.set(false);
            resolvedSig.set(false);
            readOnlySig.set(true);
          });
        }
        const unavailable = code === 'session_source_unavailable';
        batch(() => {
          if (unavailable) sourceUnavailable.set(true);
          if (untracked(messages).length === 0) historySeedShown.set(false);
          loading.set(false);
          messageReadError.set(msg);
        });
        if (unavailable && !untracked(peerDown) && untracked(active)) void dependencies.refreshDevices?.();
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
    const scope = currentScope();
    if (!scope) return;
    const req = makeRequest();
    const before = cursor;
    const capturedEpochGen = epochGeneration;
    const work = (async () => {
      olderLoading.set(true);
      historyError.set('');
      let restoreAnchor: void | (() => void) = undefined;
      try {
        restoreAnchor = await dependencies?.beforeOlderHistoryCommit?.();
        const res = await openSwarmSessionPage(req, { sid, before, limit: 20 });
        if (!alive || capturedEpochGen !== epochGeneration || !sameRuntimeScope(currentScope(), scope)) return;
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
          persistFullPageToCache(scope);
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
    if (!alive || untracked(sending) || untracked(queueEdit) || untracked(queueBusy) || untracked(isWriteBlocked)) {
      return false;
    }
    const scope = currentScope();
    if (!scope) {
      error.set('scope_required');
      return false;
    }
    const draftAtStart = durable.draftRevision();
    const existingPending = untracked(pendingSend);
    const submission: Submission | null = retryPending && existingPending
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

      let uploadedFiles: Attachment[] = submission.files;
      let stagedUrisToDiscard: string[] = [];
      if (submission.files.length > 0) {
        try {
          const uploaded = await uploadStagedAttachmentsForSend(submission.files, scope);
          uploadedFiles = uploaded.files;
          stagedUrisToDiscard = uploaded.stagedUrisToDiscard;
        } catch (uploadErr) {
          if (!alive) return false;
          pendingSend.set(null);
          await durable.flush();
          error.set(uploadErr instanceof Error ? uploadErr.message : String(uploadErr ?? 'Attachment upload failed'));
          return false;
        }
      }

      if (!alive || untracked(isWriteBlocked) || !sameRuntimeScope(currentScope(), scope)) {
        pendingSend.set(null);
        await durable.flush();
        return false;
      }
      const kind = submission.delivery === 'queue' && submission.inputMode !== 'shell' ? 'queue' : 'prompt';
      const body: Record<string, unknown> = {
        text: submission.text,
        ...(uploadedFiles.length > 0 ? { files: uploadedFiles } : {}),
        ...(submission.quotes?.length ? { quotes: submission.quotes } : {}),
        ...(submission.command ? { command: submission.command } : {}),
        ...(submission.inputMode && submission.inputMode !== 'normal' ? { inputMode: submission.inputMode } : {}),
        delivery: submission.delivery,
      };
      const result = await sendSwarmSessionCommand(makeRequest(), {
        sid,
        commandId: submission.id,
        writerEpoch,
        kind,
        inputId: submission.id,
        body,
      });

      if (!alive) return false;
      if (result.status === 'admitted' || result.status === 'duplicate') {
        if (stagedUrisToDiscard.length > 0) {
          for (const uri of stagedUrisToDiscard) {
            void native('runtime.discardStagedAttachment', { uri, expectedHost: scope }).catch(() => {});
          }
        }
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
        invalidateDigestForLocalMutation(scope);
        if (hasFullPage && !untracked(readOnlySig)) persistFullPageToCache(scope);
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
    const res = await sendSwarmSessionCommand(makeRequest(), {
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
    const res = await sendSwarmSessionCommand(makeRequest(), {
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
    const res = await sendSwarmSessionCommand(makeRequest(), {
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
    const res = await sendSwarmSessionCommand(makeRequest(), {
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
    const res = await sendSwarmSessionCommand(makeRequest(), {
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

  const goalController = createGoalController(
    {
      sessionID: sid,
      directory: target.directory,
    },
    {
      get: async () => null,
      command: async () => ({}),
    },
    () => false,
  );

  async function runSlashCommand(name: string, args = ''): Promise<boolean> {
    if (!alive || untracked(isWriteBlocked)) return false;
    const scope = currentScope();
    if (!scope) return false;
    const res = await sendSwarmSessionCommand(makeRequest(), {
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
      invalidateDigestForLocalMutation(scope);
      scheduleReopen(150, true);
      return true;
    }
    if (res.errorMessage || res.errorCode) error.set(res.errorMessage || res.errorCode || 'Command failed');
    return false;
  }

  const queue = sessionContext.bindQueue(durable,
    () => alive && !untracked(retiredSig) && !untracked(isWriteBlocked) && currentScope() ? writerEpoch : undefined,
    input => sendSwarmSessionCommand(makeRequest(), input), () => scheduleReopen(0, true));

  async function recoverPendingSend(): Promise<boolean> {
    const pending = untracked(pendingSend);
    if (!alive || !pending) return false;
    if (!currentScope()) return false;
    try {
      const checked = await reconcileSwarmSessionReceipt(makeRequest(), { sid, commandId: pending.id });
      if (!alive) return false;
      if (checked.status === 'accepted' || checked.status === 'completed') {
        batch(() => {
          pendingSend.set(null);
          draft.set('');
          attachments.set([]);
          error.set('');
        });
        invalidateDigestForLocalMutation(currentScope());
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
    } catch {
      return false;
    }
  }

  function removeAttachmentWithCleanup(file: Attachment) {
    durable.removeAttachment(file);
    const scope = currentScope();
    if (scope && file.kind !== 'contact' && localAttachmentURI(file.uri)) {
      void native('runtime.discardStagedAttachment', { uri: file.uri, expectedHost: scope }).catch(() => {});
    }
  }

  const retainFirstSend = (inputID: string, leaseCurrent: () => boolean) => {
    activeFirstSendLeases.set(inputID, leaseCurrent);
    return () => {
      if (activeFirstSendLeases.get(inputID) === leaseCurrent) {
        activeFirstSendLeases.delete(inputID);
      }
    };
  };

  effect(() => {
    const isActive = active() || hasActiveFirstSendLease();
    const scope = chatRuntimeScope();
    const online = chatOnline();
    const disconnected = isActive && peerDown();
    untracked(() => {
      if (!alive || !isActive || !scope || !online) {
        if (cacheDirty && hasFullPage && !untracked(readOnlySig)) {
          persistFullPageToCache(currentScope());
        }
        stopSessionWatch();
        if (!isActive) streamState.set('inactive');
        return;
      }
      if (!hasFullPage && !untracked(resolvedSig) && untracked(messages).length === 0) {
        hydrateFromMemoryCache(runtimeScopeFrom(scope));
      }
      if (disconnected) {
        stopSessionWatch();
        streamState.set('disconnected');
        if (resolvedSig() || historySeedShown()) return;
      }
      void openLatest(!untracked(resolvedSig) && !untracked(historySeedShown));
    });
  });

  const dispose = () => {
    if (!alive) return;
    if (cacheDirty && hasFullPage && !untracked(readOnlySig)) {
      persistFullPageToCache(currentScope());
    }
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
  const canSend = () => !untracked(isWriteBlocked) && !sending() && !queueEdit() && !queueBusy() && Boolean(currentScope());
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
      scope: currentScope(),
      generation: chatEpoch(),
      current: isCurrent,
      request: makeRequest(),
    }),
    initialHistoryPending: () => !resolvedSig() && !historySeedShown() && loading(),
    historyDisplayable: () => historySeedShown() || resolvedSig() || messages().length > 0,
    historyActionStorageKey: `swarm:${connectionID}:${sid}`,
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
      reason: isSwarmOffline() || isSourceOffline() ? 'offline' : readOnlySig() ? 'read_only' : '',
    })),
    subagentPromptReadOnly: () => isWriteBlocked(),
    authorityRetired: () => retiredSig(),
    rebuildOperationLane: () => {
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
        generation: chatEpoch(),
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
    loadCommands: () => sessionContext.loadCommands(() => openSwarmSessionPage(makeRequest(), { sid, commandsOnly: true, allowReplica: false }),
      () => alive && !untracked(retiredSig) && !untracked(isWriteBlocked) && currentScope() ? writerEpoch : undefined),
    command: runSlashCommand,
    draft,
    references: durable.references,
    referenceDocument: durable.document,
    referenceScope: durable.scope,
    setReferenceDocument: durable.setDocument,
    applyPastedContent: durable.applyPastedContent,
    setDraftText: durable.setDraftText,
    insertReference: durable.insertReference,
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
      if (!pending || pending.uncertain) return false;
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
    restoreDraft: durable.restore,
    retryDraft: durable.retry,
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

  return Object.assign(controller as unknown as DesktopChatController, { swarmNextPrompt: sessionContext.nextPrompt, sourceOffline: isSourceOffline, selection, saveSelection });
}
