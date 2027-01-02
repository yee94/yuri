import { batch, cleanup, effect, host, lifecycle, locale, platform, signal, Storage, untracked, type Accessor, type Signal } from 'nsh';
import { getOrInsertComputed, shake } from 'radashi';
import { createStore } from './kit/store';
const isDesktopLifecycle = () => {
  if (host?.params?.desktop === true) return true;
  try {
    const os = platform?.os;
    return os === 'macos' || os === 'windows' || os === 'linux';
  } catch {
    return false;
  }
};
const runtimeForeground = () => (isDesktopLifecycle() ? true : lifecycle() === 'active');
import { assistantPath, bindRemoteRequest, bindRequest, connections, invalidateActiveSessionRead, native, observeRemoteEvents, query, sessionDraftHost, sessionPath, type ConnectionSnapshot, type NativeMessageStreamTransport, type RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { createRemoteChatStream } from './remote-chat-stream';
import { openDraft, sameAttachment } from './drafts';
import { appendPromptAttachmentReminders, clampAttachmentsToLimit, contactDescriptor, contactSendParts, discardLocalAttachments, extractPickedAttachmentBatch, filePathFromUri, isOversizedHostFileReference, localAttachmentURI, partitionSessionPromptFiles, pickedAttachmentFrom, pickedAttachmentsFrom, sessionFiles, validateSessionDraftFiles } from './attachments';
import { inboxDraft, inboxRequeueBody, planInboxReorder } from './inbox';
import { deliverAttachmentCitations } from './composer-attachments';
import { openNativeHistoryLane } from './transcript-actions-lane';
import { nativeRevertFrom, type NativeRevert, type NativeSessionHistorySnapshot } from './transcript-actions-core';
import { createNativeCompactAction, type NativeCompactReceipt } from './transcript-actions-compaction';
import { nativeSessionActionStorageKey, inNativeSessionActionStorageLane } from './transcript-actions-storage';
import { compileNativePrompt, magicCommand } from './composer';
import { mergeHistoryMessages, reconcileStreamOverlay, retainStreamedBody, stableHistoryMessages } from './history-messages';
import { messageIDFromEventID } from '../ui/src/sync/context-usage-projection';
import { getSessionCompactionCard } from '../ui/src/sync/session-compaction';
import { createNativeHistoryCache, isSettledHistoryMessage, nativeHistoryCacheKey } from './history-cache';
import { clearDesktopImageCache } from './desktop-image-cache';
import { clearSwarmTranscriptCache, invalidateSwarmTranscriptScope, matchesMobileSwarmHistoryAccount, matchesMobileSwarmHistorySession, registerMobileSwarmDurableHistoryBackend } from './swarm-transcript-cache';
import { isSwarmRemoteTarget } from './swarm-catalog-client';
import type { HistoricalChange } from './chat-changes-model';
import { nativeCatalogCache } from './catalog-cache';
import { flushPersistedCatalog, hydratePersistedCatalog, retirePersistedCatalogAuthorization } from './catalog-persistence';
import { remoteCatalogCacheScope, remoteProjectCatalogCache } from './projects-remote-catalog';
import { retireUsageInsightsAuthorization } from './usage-insights-cache';
import { createReadSWR } from './read-swr';
import { applySessionLiveEvent, applySessionMove, indexSessionDirectoryPagination, isSessionLiveUpdateEvent, sessionCatalogFrom, stabilizeSessions, type SessionCatalogIssues, type SessionIndexDirectoryPagination } from './session-catalog';
import { sessionIndexOwner, sessionIndexReader } from './session-index-read';
import type { IndexCounts } from './task-center-local-core';
import type { NativeHistoryPresentation } from './history-presentation';
import { hasEnoughInitialContext, isAuthoredUser } from './history-context';
import { createActivityMaterializer, materializedActivityMessage } from './transcript-materialization';
import { createGoalController, createGoalTransport, planGoalSubmission, type GoalArmSnapshot, type GoalCommandResult } from './chat-goal-model';
import { createTasksProjection, type NativeTask } from './chat-tasks-model';
import { buildSessionWorkspaceMetadataPatch } from '../ui/src/lib/workspacePaths';
import { createProjectsAttentionSource, isProjectsAttentionEvent, projectsAttention } from './projects-attention';
import { createProjectsUnread } from './projects-unread';
import { createSessionWork, emptySessionWork } from './session-work';
import { acquireRemoteSessionWork } from './remote-session-work';
import { indexSessionCheckouts, type SessionCheckout } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { language, t } from './i18n';
const contactLanguage = () => {
  const selected = language();
  if (selected && selected !== 'system') return selected;
  try {
    return (typeof locale === 'function' ? locale() : '') || 'en';
  } catch {
    return 'en';
  }
};
import { createErrorFeedback, feedbackDetails, feedbackErrorKey, type ErrorFeedback } from './error-feedback';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { compileAssistantSessionReferences, sameReferenceScope, validateNativeReferences, type NativeReference, type ReferenceCandidate, type ReferenceScope, type ScopedReferenceDocument } from './composer-references';
import { errMsg, activeFrom, applySessionContent, eventBusy, eventSessionID, id, inboxFrom, isSessionContentEvent, list, mergeMessages, messageFrom, messagesFrom, projectOrderFrom, projectsFrom, record, rowsFrom, runtimeEventDataFrom, runtimeEventFrom, sessionActivityAt, sessionTitleUpdate, sessionWorkLifecycleEvent, slashCommand, text, unwrap, type Attachment, type ChatTarget, type CompiledFile, type CompiledSubmission, type Connection, type FormAnswer, type Message, type Project, type ProjectSortOrder, type Row, type RuntimeEvent, type Session, type Submission } from './model';
import { messageWithComposerQuotes } from '../ui/src/stores/composerQuotes';
import { answersToFormAnswer } from '../ui/src/sync/question-form';
import { isQuestionRequestNotFound } from './question-model';
import { assistantQueueFrom, queuedAssistantMessage, type AssistantQueue } from './assistants-presentation';
import { compareContactMessageKeyset, isContactVisiblePart } from '../ui/src/queries/assistantContactMessages';
import { parseAssistantReadPosition, parseAssistantReadResponse, type AssistantReadPosition } from '../ui/src/queries/assistantDTO';
import type { SwarmCatalogCollection, SwarmIdentity, SwarmStatus } from './swarm-types';
import { createNativeSwarmTransport, parseSwarmNetworkEnvironment, readSwarmStatus } from './swarm-bridge';
import { createSwarmServiceRouter, type SwarmCatalogState, type SwarmCatalogSwitchResult, type SwarmServiceRouter, type SwarmStorageAdapter } from './swarm-service-router';
import { formatMobileSwarmIdentityKey, isMobileSwarmRevokedOrSignedOut, isMobileSwarmSelected, mobileSwarmAuthorizedAccountKey, resolveMobileSwarmIdentity } from './mobile-swarm-home';

type SignalStore<T extends Record<string, unknown>> = { readonly [K in keyof T]: Signal<T[K]> };
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isLocalFile = (file: Attachment | CompiledFile): file is { kind?: 'session'; uri: string; name?: string } => file.kind !== 'contact' && localAttachmentURI(file.uri);
const normalizeSlash = (value: string) => value.replace(/^(\s*)\/\u2003/, '$1/');
const boundedAdd = <T>(set: Set<T>, value: T, max: number) => { set.add(value); if (set.size > max) set.delete(set.values().next().value!); };
const boundedSet = <K, V>(map: Map<K, V>, key: K, value: V, max: number) => { map.set(key, value); if (map.size > max) map.delete(map.keys().next().value!); };
const clearQueryClient = () => { void import('./kit/query').then(mod => mod.queryClient.clear()).catch(() => {}); };
const assertCompleteList = (raw: Row, field: string, itemValid: (item: Row) => boolean, message: string) => {
  const items = raw[field];
  if (!Array.isArray(items) || raw.partial === true || raw.complete === false || items.some(v => !itemValid(record(v)))) throw new Error(message);
  return items;
};
const gatedRequest = (guard: () => boolean, err: string, send: ReturnType<typeof bindRequest>) =>
  async (path: string, method?: string, body?: unknown) => { if (!guard()) throw new Error(err); const v = await send(path, method, body); if (!guard()) throw new Error(err); return v; };

function createTimer() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  return { active: () => handle !== undefined, clear() { if (handle !== undefined) { clearTimeout(handle); handle = undefined; } }, schedule(fn: () => void, ms: number) { this.clear(); handle = setTimeout(() => { handle = undefined; fn(); }, ms); } };
}
function createBackoffRetry(baseMs: number, maxMs: number, work: () => Promise<boolean | void>) {
  const timer = createTimer(); let delay = baseMs;
  const attempt = async (guard: () => boolean) => {
    timer.clear(); if (!guard()) return;
    try { if (await work() !== false) { delay = baseMs; return; } } catch { /* Caller handles side effects; retry loop continues on failure. */ }
    if (!guard() || timer.active()) return;
    const wait = delay; delay = Math.min(delay * 2, maxMs);
    timer.schedule(() => { if (guard()) void attempt(guard); }, wait);
  };
  return { attempt, reset() { timer.clear(); delay = baseMs; }, clear: timer.clear };
}

type Domain = 'projects' | 'sessions' | 'bots' | 'tasks';
type DomainStatus = 'unknown' | 'pending' | 'complete' | 'failed';
export type NotificationCatalogScope = Readonly<{ hostID: string; generation: number }>;
type CatalogAuthorityScope = NotificationCatalogScope & Readonly<{ authorizationID: string | null; runtimeScope: RuntimeScope | null }>;
export type NotificationCatalogState = Readonly<{ scope: CatalogAuthorityScope | null; refreshGeneration: number; complete: boolean; domains: Readonly<Record<Domain, DomainStatus>>; error: string | null; sessionIssues?: SessionCatalogIssues }>;

export type CapturedHostOperation = Readonly<{
  scope: RuntimeScope | null;
  generation: number;
  current: () => boolean;
  request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
}>;
export type SessionWorkSnapshot = typeof emptySessionWork;
export type ActiveHostRuntime = Readonly<{
  connectionId: string;
  connection: Accessor<Connection | null>;
  runtimeScope: Accessor<RuntimeScope | null>;
  online: Accessor<boolean>;
  loading: Accessor<boolean>;
  authExpired: Accessor<boolean>;
  relayAuthFailed: Accessor<boolean>;
  everConnectedForHost: Accessor<boolean>;
  projects: Accessor<Project[]>;
  projectLayoutOrder?: Accessor<readonly string[] | undefined>;
  projectSortOrder?: Accessor<ProjectSortOrder | undefined>;
  activeProjectId: Accessor<string | null>;
  sessions: Accessor<Session[]>;
  adoptSessionTitle?: (scope: RuntimeScope, target: Pick<ChatTarget, 'id' | 'directory' | 'title'>, title: string, updated: number) => void;
  bots: Accessor<Row[]>;
  botsEnabled: Accessor<boolean>;
  tasks: Accessor<Row[]>;
  sessionWork: Accessor<SessionWorkSnapshot>;
  readChatActive?: (scope: RuntimeScope) => Promise<ReadonlySet<string>> | undefined;
  sessionIndexCheckouts: Accessor<ReadonlyMap<string, SessionCheckout>>;
  indexProgress?: Accessor<IndexCounts | null>;
  sessionIndexDirectories?: Accessor<ReadonlyMap<string, SessionIndexDirectoryPagination>>;
  sessionIndexPins: Accessor<readonly string[]>;
  sessionIndexSupportsTaskSettle: Accessor<boolean>;
  notificationCatalog: Accessor<NotificationCatalogState>;
  epoch: () => number;
  ready?: () => boolean;
  captureHostOperation: (remote?: RemoteRuntimeTarget) => CapturedHostOperation;
  captureHostRequest: () => (path: string, method?: string, body?: unknown) => Promise<unknown>;
  refresh: () => Promise<void>;
  createSession?: (project: Project) => Promise<ChatTarget>;
  subscribeEvents: (handler: (event: RuntimeEvent, payload: Row) => void) => () => void;
  acquireChatStream?: (scope: RuntimeScope, path: string, mode: NativeMessageStreamTransport, ownerID: string) => {
    key: string; ownerID: string; ready: boolean; start: () => Promise<void>; release: () => void;
  };
}>;

let activeHostRuntimeResolver: (() => ActiveHostRuntime | null) | null = null;
export function registerActiveHostRuntimeResolver(
  resolver: (() => ActiveHostRuntime | null) | null,
): () => void {
  activeHostRuntimeResolver = resolver;
  return () => {
    if (activeHostRuntimeResolver === resolver) activeHostRuntimeResolver = null;
  };
}
export function resolveActiveHostRuntime(): ActiveHostRuntime | null {
  return activeHostRuntimeResolver ? activeHostRuntimeResolver() : null;
}

function isWritableSignal<T>(v: Accessor<T> | Signal<T>): v is Signal<T> {
  return typeof (v as Signal<T>).set === 'function';
}
function routedSignal<T>(
  fallback: Signal<T>,
  pick: (rt: ActiveHostRuntime) => Accessor<T> | Signal<T>,
): Signal<T> {
  const read = (() => {
    const rt = resolveActiveHostRuntime();
    return rt ? pick(rt)() : fallback();
  }) as Signal<T>;
  read.set = (next: T) => {
    const rt = resolveActiveHostRuntime();
    if (rt) {
      const target = pick(rt);
      if (isWritableSignal(target)) { target.set(next); return; }
    }
    fallback.set(next);
  };
  read.update = (fn: (prev: T) => T) => {
    const rt = resolveActiveHostRuntime();
    if (rt) {
      const target = pick(rt);
      if (isWritableSignal(target)) { target.update(fn); return; }
    }
    fallback.update(fn);
  };
  return read;
}

const domains: Domain[] = ['projects', 'sessions', 'bots', 'tasks'];
const unknownDomains = (): Record<Domain, DomainStatus> => ({ projects: 'unknown', sessions: 'unknown', bots: 'unknown', tasks: 'unknown' });
const notificationCatalogAuthority = signal<NotificationCatalogState>({ scope: null, refreshGeneration: 0, complete: false, domains: unknownDomains(), error: null });
const catalogSources: { projects?: readonly Project[]; sessions?: readonly Session[]; bots?: readonly Row[]; tasks?: readonly Row[] } = {};

function singletonNotificationCatalogState(): NotificationCatalogState {
  const receipt = notificationCatalogAuthority();
  if (!receipt.complete) return receipt;
  const stale = domains.filter(d => catalogSources[d] !== singletonApp[d]());
  if (!stale.length) return receipt;
  const status = { ...receipt.domains };
  for (const d of stale) status[d] = 'unknown';
  return { ...receipt, domains: status, complete: false };
}

function notificationCatalogState(): NotificationCatalogState {
  const rt = resolveActiveHostRuntime();
  return rt ? rt.notificationCatalog() : singletonNotificationCatalogState();
}

const [rawApp, setApp] = createStore({
  connections: [] as Connection[], connection: null as Connection | null, runtimeScope: null as RuntimeScope | null,
  hostDisplayRevision: 0, projects: [] as Project[], activeProjectId: null as string | null,
  sessions: [] as Session[], bots: [] as Row[], tasks: [] as Row[], botsEnabled: false,
  tab: 0, error: '', loading: false, online: false, connectionsReady: false,
  authExpired: false, relayAuthFailed: false, everConnectedForHost: false,
});
const singletonApp = rawApp as unknown as SignalStore<ReturnType<typeof setApp.peek>>;
export const app: SignalStore<ReturnType<typeof setApp.peek>> & { notificationCatalog: () => NotificationCatalogState } = {
  connections: singletonApp.connections,
  connectionsReady: singletonApp.connectionsReady,
  hostDisplayRevision: singletonApp.hostDisplayRevision,
  tab: singletonApp.tab,
  error: singletonApp.error,
  connection: routedSignal(singletonApp.connection, rt => rt.connection),
  runtimeScope: routedSignal(singletonApp.runtimeScope, rt => rt.runtimeScope),
  online: routedSignal(singletonApp.online, rt => rt.online),
  loading: routedSignal(singletonApp.loading, rt => rt.loading),
  authExpired: routedSignal(singletonApp.authExpired, rt => rt.authExpired),
  relayAuthFailed: routedSignal(singletonApp.relayAuthFailed, rt => rt.relayAuthFailed),
  everConnectedForHost: routedSignal(singletonApp.everConnectedForHost, rt => rt.everConnectedForHost),
  projects: routedSignal(singletonApp.projects, rt => rt.projects),
  activeProjectId: routedSignal(singletonApp.activeProjectId, rt => rt.activeProjectId),
  sessions: routedSignal(singletonApp.sessions, rt => rt.sessions),
  bots: routedSignal(singletonApp.bots, rt => rt.bots),
  botsEnabled: routedSignal(singletonApp.botsEnabled, rt => rt.botsEnabled),
  tasks: routedSignal(singletonApp.tasks, rt => rt.tasks),
  notificationCatalog: notificationCatalogState,
};

let generation = 0, connectionRead = 0, reconnectPending = false, pendingRetirement: 'suspend' | 'host' | undefined;
const chatAuthorityRetirements = new Set<(reason?: 'suspend' | 'host') => void>(), chatOperationResumptions = new Set<() => boolean>();
const runtimeReady = signal(false);
const singletonSessionWork = signal(emptySessionWork);
const singletonSessionIndexCheckouts = signal<ReadonlyMap<string, SessionCheckout>>(new Map());
const singletonSessionIndexDirectories = signal<ReadonlyMap<string, SessionIndexDirectoryPagination>>(new Map());
const singletonSessionIndexPins = signal<readonly string[]>([]);
const singletonSessionIndexSupportsTaskSettle = signal(false);
export type SessionIndexSnapshotEnvelope = Readonly<{ seq: number; hostID: string; generation: number; payload: unknown }>;
const singletonSessionIndexSnapshot = signal<SessionIndexSnapshotEnvelope | null>(null);
let sessionIndexSnapshotSeq = 0;
const singletonProjectLayoutOrder = signal<readonly string[] | undefined>(undefined);
const singletonProjectSortOrder = signal<ProjectSortOrder | undefined>(undefined);
export const sessionWork = routedSignal(singletonSessionWork, rt => rt.sessionWork);
export const sessionIndexCheckouts = routedSignal(singletonSessionIndexCheckouts, rt => rt.sessionIndexCheckouts);
export const sessionIndexDirectories = routedSignal(singletonSessionIndexDirectories, rt => rt.sessionIndexDirectories ?? singletonSessionIndexDirectories);
export const sessionIndexPins = routedSignal(singletonSessionIndexPins, rt => rt.sessionIndexPins);
export const sessionIndexSupportsTaskSettle = routedSignal(singletonSessionIndexSupportsTaskSettle, rt => rt.sessionIndexSupportsTaskSettle);
export const sessionIndexSnapshot = (): SessionIndexSnapshotEnvelope | null => singletonSessionIndexSnapshot();
export const projectLayoutOrder = routedSignal(singletonProjectLayoutOrder, rt => rt.projectLayoutOrder ?? singletonProjectLayoutOrder);
export const projectSortOrder = routedSignal(singletonProjectSortOrder, rt => rt.projectSortOrder ?? singletonProjectSortOrder);
let globalDisconnected = false, connectivityRevision = 0, refreshFlight: Promise<void> | undefined, catalogRefreshGeneration = 0, liveEventsDuringSessionsFetch: RuntimeEvent[] | null = null;
const catalogDomainRevisions: Record<Domain, number> = { projects: 0, sessions: 0, bots: 0, tasks: 0 }, dirtyDomains = new Set<Domain>();

function acceptsRootStream(payload: unknown, scope: RuntimeScope | null) {
  try { return sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), scope); } catch { return false; }
}
type RuntimeEventSubscriber = (event: RuntimeEvent, envelope: Row) => void;
const runtimeEventSubscribers = new Set<RuntimeEventSubscriber>();
let stopRuntimeEventListener: (() => void) | undefined;
let stopRuntimeEventsListener: (() => void) | undefined;

function deliverRuntimeEvents(events: readonly RuntimeEvent[], envelope: Row) {
  if (!events.length || !runtimeEventSubscribers.size) return;
  batch(() => {
    const snapshot = [...runtimeEventSubscribers];
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!;
      for (let j = 0; j < snapshot.length; j++) {
        const subscriber = snapshot[j]!;
        if (runtimeEventSubscribers.has(subscriber)) subscriber(event, envelope);
      }
    }
  });
}

/** Single-parse runtime event dispatcher shared across root observer, lifecycle, and active chats. */
export function subscribeRawRuntimeEvents(handler: RuntimeEventSubscriber): () => void {
  runtimeEventSubscribers.add(handler);
  if (runtimeEventSubscribers.size === 1) {
    stopRuntimeEventListener = host.on('runtime.event', payload => {
      const event = runtimeEventFrom(payload);
      if (!event) return;
      const envelope = record(payload);
      batch(() => {
        const snapshot = [...runtimeEventSubscribers];
        for (let i = 0; i < snapshot.length; i++) {
          const subscriber = snapshot[i]!;
          if (runtimeEventSubscribers.has(subscriber)) subscriber(event, envelope);
        }
      });
    });
    stopRuntimeEventsListener = host.on('runtime.events', payload => {
      const envelope = record(payload);
      const key = envelope.key;
      if ((key !== 'global' && key !== 'chat') || !Array.isArray(envelope.items) || !envelope.items.length) return;
      const parsed: RuntimeEvent[] = [];
      for (let i = 0; i < envelope.items.length; i++) {
        const item = envelope.items[i];
        if (typeof item !== 'string') continue;
        const event = runtimeEventDataFrom(key, item);
        if (event) parsed.push(event);
      }
      deliverRuntimeEvents(parsed, envelope);
    });
  }
  return () => {
    runtimeEventSubscribers.delete(handler);
    if (runtimeEventSubscribers.size === 0) {
      stopRuntimeEventListener?.();
      stopRuntimeEventsListener?.();
      stopRuntimeEventListener = undefined;
      stopRuntimeEventsListener = undefined;
    }
  };
}
export function hasActiveHostRuntime(): boolean {
  return resolveActiveHostRuntime() !== null;
}
export function subscribeRuntimeEvents(handler: RuntimeEventSubscriber): () => void {
  const rt = resolveActiveHostRuntime();
  return rt ? rt.subscribeEvents(handler) : subscribeRawRuntimeEvents(handler);
}
export const epoch = () => {
  const rt = typeof resolveActiveHostRuntime === 'function' ? resolveActiveHostRuntime() : null;
  return rt ? rt.epoch() : generation;
};
export const isCurrentHostScope = (captured: number, hostID: string) => {
  const rt = typeof resolveActiveHostRuntime === 'function' ? resolveActiveHostRuntime() : null;
  if (rt) return (rt.ready ? rt.ready() : Boolean(rt.runtimeScope())) && captured === rt.epoch() && rt.connection()?.id === hostID;
  const targetApp = typeof singletonApp !== 'undefined' ? singletonApp : app;
  return captured === generation && targetApp.connection()?.id === hostID;
};
export const captureHostRequest = () => {
  const rt = typeof resolveActiveHostRuntime === 'function' ? resolveActiveHostRuntime() : null;
  const targetApp = typeof singletonApp !== 'undefined' ? singletonApp : app;
  return rt ? rt.captureHostRequest() : bindRequest(targetApp.runtimeScope());
};

/** Replace only a page's operation object after confirmed foreground adoption. */
export function captureHostOperation(remote?: RemoteRuntimeTarget): CapturedHostOperation {
  const rt = typeof resolveActiveHostRuntime === 'function' ? resolveActiveHostRuntime() : null;
  if (rt) return rt.captureHostOperation(remote);
  const targetApp = typeof singletonApp !== 'undefined' ? singletonApp : app;
  const isFg = () => (typeof runtimeForeground === 'function' ? runtimeForeground() : lifecycle() === 'active');
  const scope = runtimeScopeFrom(targetApp.runtimeScope()), captured = generation, connection = targetApp.connection();
  const hostID = connection?.id, origin = connection?.url, authorizationID = connection?.authorizationID;
  const admitted = runtimeReady() && isFg() && !!connection;
  const current = () => admitted && runtimeReady() && isFg() && captured === generation
    && hostID === targetApp.connection()?.id && origin === targetApp.connection()?.url && authorizationID === targetApp.connection()?.authorizationID && sameRuntimeScope(scope, targetApp.runtimeScope());
  const send = remote ? bindRemoteRequest(scope, remote) : bindRequest(scope);
  return Object.freeze({
    scope, generation: captured, current,
    request: async (path: string, method = 'GET', body?: unknown) => {
      if (!current()) throw new Error('host_operation_stale');
      const value = await send(path, method, body);
      if (!current()) throw new Error('host_operation_stale');
      return value;
    },
  });
}

const currentCatalogScope = (): CatalogAuthorityScope | null => {
  const c = singletonApp.connection();
  return c ? { hostID: c.id, generation, authorizationID: typeof c.authorizationID === 'string' ? c.authorizationID : null, runtimeScope: singletonApp.runtimeScope() } : null;
};
const sameCatalogScope = (a: CatalogAuthorityScope | null, b: CatalogAuthorityScope | null) =>
  !!a && !!b && a.hostID === b.hostID && a.generation === b.generation && a.authorizationID === b.authorizationID && sameRuntimeScope(a.runtimeScope, b.runtimeScope);
const isCatalogSettled = (r: NotificationCatalogState, scope: CatalogAuthorityScope) =>
  r.complete && sameCatalogScope(r.scope, scope) && r.refreshGeneration === catalogRefreshGeneration && !dirtyDomains.size;

function retireCatalog() {
  catalogRefreshGeneration++;
  liveEventsDuringSessionsFetch = null;
  for (const d of domains) catalogDomainRevisions[d]++;
  notificationCatalogAuthority.set({ scope: null, refreshGeneration: catalogRefreshGeneration, complete: false, domains: unknownDomains(), error: null });
}
function invalidateCatalog(changed: readonly Domain[]) {
  if (!changed.length) return;
  const previous = singletonNotificationCatalogState(), next = { ...previous.domains };
  for (const d of changed) { catalogDomainRevisions[d]++; next[d] = 'unknown'; }
  notificationCatalogAuthority.set({ ...previous, domains: next, complete: false });
}

/** One attempt through the existing root writer; no independent transport, timer or retry loop. */
export async function awaitNotificationCatalogReady(scope: NotificationCatalogScope | null, current: () => boolean): Promise<void> {
  const expected = scope && { ...scope }, captured = currentCatalogScope();
  const valid = () => !!expected && !!captured && current() && runtimeReady() && runtimeForeground()
    && expected.hostID === captured.hostID && expected.generation === captured.generation && sameCatalogScope(captured, currentCatalogScope());
  if (!valid()) throw new Error('notification_catalog_stale');
  if (!captured!.runtimeScope || !captured!.authorizationID || !/^[a-zA-Z0-9_-]{1,128}$/.test(captured!.authorizationID) || captured!.authorizationID === 'legacy') throw new Error('notification_catalog_unsupported');
  const pending = refreshFlight ?? (isCatalogSettled(singletonNotificationCatalogState(), captured!) ? undefined : refresh());
  if (pending) { try { await pending; } catch { /* The receipt below distinguishes failure from successful empty authority. */ } }
  if (!valid()) throw new Error('notification_catalog_stale');
  const receipt = singletonNotificationCatalogState();
  if (!isCatalogSettled(receipt, captured!) || domains.some(d => receipt.domains[d] !== 'complete')) throw new Error('notification_catalog_incomplete');
}

/** Root calls after adopting the foreground snapshot; does not remount Chat/UI/drafts. */
export function resumeChatOperations() { let n = 0; for (const resume of chatOperationResumptions) if (resume()) n++; return n; }
export const rootErrorFeedback = signal<ErrorFeedback | null>(null);
export const rootErrorActions = createErrorFeedback({ read: rootErrorFeedback, write: v => { rootErrorFeedback.set(v); singletonApp.error.set(v?.message ?? ''); } });
let captureFeedbackPage: (() => () => boolean) | undefined;
export function registerFeedbackPageOwner(capture: () => () => boolean) { captureFeedbackPage = capture; return () => { if (captureFeedbackPage === capture) captureFeedbackPage = undefined; }; }
const feedbackOwner = () => {
  const rt = resolveActiveHostRuntime();
  if (rt) {
    const g = rt.epoch(), s = rt.runtimeScope(), c = rt.connection();
    return () => g === rt.epoch() && sameRuntimeScope(s, rt.runtimeScope()) && c === rt.connection() && runtimeForeground();
  }
  const g = generation, s = singletonApp.runtimeScope(), c = singletonApp.connection();
  return () => g === generation && sameRuntimeScope(s, singletonApp.runtimeScope()) && c === singletonApp.connection() && runtimeForeground();
};
function publishFailure(error: unknown, current: () => boolean, retry?: () => Promise<unknown>, messageKey?: I18nKey) {
  rootErrorActions.publish(t(messageKey ?? feedbackErrorKey(error)), current, retry, messageKey ? undefined : feedbackDetails(error, t));
}
export const report = (error: unknown, options: { current?: () => boolean; retry?: () => Promise<unknown> } = {}) => publishFailure(error, options.current ?? feedbackOwner(), options.retry);
/** Cleanup survives its page; admission still belongs to the original native lease and exact retirement owner. */
export function reportOwnedError(error: unknown, owner: Readonly<{ scope: RuntimeScope | null; current: () => boolean; retry?: () => Promise<unknown> }>, messageKey?: I18nKey) {
  const scope = runtimeScopeFrom(owner.scope);
  const rt = resolveActiveHostRuntime();
  publishFailure(error, () => !!scope && sameRuntimeScope(scope, rt ? rt.runtimeScope() : singletonApp.runtimeScope()) && runtimeForeground() && owner.current(), owner.retry, messageKey);
}
export async function run(work: () => Promise<unknown>, options: { retry?: () => Promise<unknown>; current?: () => boolean } = {}) {
  const owner = feedbackOwner(), page = options.current ?? captureFeedbackPage?.() ?? (() => true), current = () => owner() && page(), previous = rootErrorFeedback();
  try { const result = await work(); if (current() && previous?.retry === work) rootErrorActions.resolve(previous.id); return result; }
  catch (error) { publishFailure(error, current, options.retry); }
}

/** Rebind native runtime leases after the local Host restarts. */
export async function loadConnections(options: { forceReconnect?: boolean } = {}) {
  // Native may have replaced credentials without changing public id/url.
  // Fence old work immediately, even while the public snapshot is loading.
  if (options.forceReconnect) retireRuntimeAuthority();
  const read = ++connectionRead, saved = await connections();
  if (read !== connectionRead || !runtimeForeground()) return;
  adoptConnections(saved);
}
const resetHostDisplay = () => { singletonSessionWork.set(emptySessionWork); singletonApp.hostDisplayRevision.set(singletonApp.hostDisplayRevision() + 1); };

function retireRuntimeAuthority(reason: 'suspend' | 'host' = 'host') {
  batch(() => {
    rootErrorActions.retire(); generation++; connectionRead++;
    if (reason === 'host') { historyCache.clearMemory(); clearSessionPrefetchCache(); if (typeof clearSwarmTranscriptCache === 'function') clearSwarmTranscriptCache(); nativeCatalogCache.clear(); remoteProjectCatalogCache.clearMemory(); sessionIndexReader.clear(); clearQueryClient(); singletonSessionIndexSnapshot.set(null); }
    retireCatalog(); chatAuthorityRetirements.forEach(retire => retire(reason));
    connectivityRevision++; globalDisconnected = false; pendingRetirement = reason; reconnectPending = true; refreshFlight = undefined; dirtyDomains.clear(); runtimeReady.set(false);
    setApp({ runtimeScope: null, online: false, loading: false, ...(reason === 'host' ? { authExpired: false, relayAuthFailed: false, everConnectedForHost: false } : {}) });
    if (reason === 'host') resetHostDisplay(); else if (singletonSessionWork().authoritative) singletonSessionWork.set({ ...singletonSessionWork(), authoritative: false });
  });
}

function adoptConnections(saved: ConnectionSnapshot) {
  const next = saved.connections.find(c => c.id === saved.selected) ?? null, previous = singletonApp.connection();
  const changed = previous?.id !== next?.id || previous?.url !== next?.url, authorizationChanged = previous?.authorizationID !== next?.authorizationID;
  const authorityChanged = changed || authorizationChanged || !sameRuntimeScope(saved.runtimeScope, singletonApp.runtimeScope());
  const sameHostResume = reconnectPending && pendingRetirement === 'suspend' && !changed && !authorizationChanged;
  batch(() => {
    if (authorityChanged) {
      rootErrorActions.retire();
      if (!sameHostResume) {
        if (pendingRetirement !== 'host') resetHostDisplay();
        historyCache.clearMemory(); clearSessionPrefetchCache(); if (typeof clearSwarmTranscriptCache === 'function') clearSwarmTranscriptCache(); nativeCatalogCache.clear(); remoteProjectCatalogCache.clearMemory(); sessionIndexReader.clear();
        if (typeof clearQueryClient === 'function') clearQueryClient();
      }
      if (!reconnectPending) { generation++; retireCatalog(); chatAuthorityRetirements.forEach(retire => retire()); }
      else if (changed || authorizationChanged) chatAuthorityRetirements.forEach(retire => retire('host'));
      connectivityRevision++; globalDisconnected = false; refreshFlight = undefined; dirtyDomains.clear();
      if (changed || authorizationChanged) {
        singletonApp.projects.set([]); singletonApp.activeProjectId.set(null); singletonApp.sessions.set([]); singletonApp.bots.set([]); singletonApp.botsEnabled.set(false); singletonApp.tasks.set([]);
        singletonSessionIndexCheckouts.set(new Map()); singletonSessionIndexDirectories.set(new Map()); singletonSessionIndexPins.set([]); singletonSessionIndexSupportsTaskSettle.set(false);
        singletonSessionIndexSnapshot.set(null);
        singletonProjectLayoutOrder.set(undefined); singletonProjectSortOrder.set(undefined);
        singletonApp.authExpired.set(false); singletonApp.relayAuthFailed.set(false); singletonApp.everConnectedForHost.set(false);
      }
      singletonApp.online.set(false); singletonApp.loading.set(false);
    }
    singletonApp.connections.set(saved.connections);
    if (!sameRuntimeScope(saved.runtimeScope, singletonApp.runtimeScope())) singletonApp.runtimeScope.set(saved.runtimeScope);
    if (!sameHostResume && (changed || authorityChanged || reconnectPending)) singletonApp.connection.set(next ? { ...next } : null);
    singletonApp.connectionsReady.set(true); reconnectPending = false; pendingRetirement = undefined; runtimeReady.set(true);
  });
  void hydratePersistedCatalog(next);
  const remoteScope = remoteCatalogCacheScope(next, false);
  if (remoteScope) void remoteProjectCatalogCache.hydrateFromStorage(remoteScope, Storage);
}



const initialSwarmStatus: SwarmStatus = Object.freeze({
  available: false,
  connected: false,
  devices: [],
  reason: 'sdk_unavailable',
  vpnFree: true,
});

const initialSwarmCatalogState: SwarmCatalogState = Object.freeze({
  connected: false,
  offline: false,
  activeCatalogInstances: {},
  seenCoverage: {},
  missingScopes: [],
  lastUpdatedAt: 0,
  lastError: null,
});

const swarmStatusSignal = signal<SwarmStatus>(initialSwarmStatus);
const swarmStatusReadySignal = signal(false);
const swarmCatalogStateSignal = signal<SwarmCatalogState>(initialSwarmCatalogState);
let boundSwarmRouter: SwarmServiceRouter | null = null;
let boundNativeSwarmTransport: ReturnType<typeof createNativeSwarmTransport> | null = null;

export const swarmStatus: Accessor<SwarmStatus> = () => swarmStatusSignal();
export const swarmStatusReady: Accessor<boolean> = () => swarmStatusReadySignal();
export const swarmCatalogState: Accessor<SwarmCatalogState> = () => {
  if (boundSwarmRouter) return boundSwarmRouter.state();
  return swarmCatalogStateSignal();
};

function sameSwarmIdentity(a?: SwarmIdentity, b?: SwarmIdentity): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.issuerId === b.issuerId &&
    a.accountId === b.accountId &&
    a.networkId === b.networkId &&
    a.appId === b.appId &&
    a.deviceId === b.deviceId &&
    a.instanceId === b.instanceId
  );
}

function sameSwarmStatus(a: SwarmStatus, b: SwarmStatus): boolean {
  if (a === b) return true;
  if (
    a.available !== b.available ||
    a.connected !== b.connected ||
    a.mirrorReady !== b.mirrorReady ||
    a.accountState !== b.accountState ||
    a.directoryUrl !== b.directoryUrl ||
    a.issuerId !== b.issuerId ||
    a.hasBuiltInProfile !== b.hasBuiltInProfile ||
    a.usingBuiltInProfile !== b.usingBuiltInProfile ||
    a.deviceId !== b.deviceId ||
    a.instanceId !== b.instanceId ||
    a.accountId !== b.accountId ||
    a.networkId !== b.networkId ||
    a.pendingJoinRequestId !== b.pendingJoinRequestId ||
    a.pendingCount !== b.pendingCount ||
    a.membershipEpoch !== b.membershipEpoch ||
    a.reason !== b.reason ||
    a.vpnFree !== b.vpnFree ||
    !sameSwarmIdentity(a.self, b.self) ||
    a.devices.length !== b.devices.length
  ) {
    return false;
  }
  for (let i = 0; i < a.devices.length; i++) {
    const da = a.devices[i]!;
    const db = b.devices[i]!;
    if (
      da.deviceId !== db.deviceId ||
      da.name !== db.name ||
      da.online !== db.online ||
      da.mirrorReady !== db.mirrorReady ||
      da.services.length !== db.services.length
    ) {
      return false;
    }
    for (let j = 0; j < da.services.length; j++) {
      if (da.services[j] !== db.services[j]) return false;
    }
  }
  return true;
}

function applySwarmStatus(next: SwarmStatus): SwarmStatus {
  const prev = untracked(swarmStatusSignal);
  let identityToRetire: SwarmIdentity | null = null;
  if (isMobileSwarmSelected(prev) && isMobileSwarmRevokedOrSignedOut(next)) {
    identityToRetire = resolveMobileSwarmIdentity(prev);
  }
  const prevAccountKey = mobileSwarmAuthorizedAccountKey(prev);
  const nextAccountKey = mobileSwarmAuthorizedAccountKey(next);
  if (!sameSwarmStatus(prev, next)) {
    swarmStatusSignal.set(next);
  }
  if (!untracked(swarmStatusReadySignal)) {
    swarmStatusReadySignal.set(true);
  }
  if (prevAccountKey && nextAccountKey !== prevAccountKey) {
    invalidateSwarmTranscriptScope({ surface: 'mobile', accountScope: prevAccountKey });
  }
  if (identityToRetire) {
    const retiredKey = formatMobileSwarmIdentityKey(identityToRetire);
    invalidateSwarmTranscriptScope({ surface: 'mobile', accountScope: retiredKey });
    void invalidateMobileSwarmDurableHistoryByAccount(retiredKey).catch(() => {});
    if (boundSwarmRouter) {
      const router = boundSwarmRouter;
      void router.retireIdentity(identityToRetire).then(() => {
        const activeKey = mobileSwarmAuthorizedAccountKey(untracked(swarmStatusSignal));
        if (boundSwarmRouter === router && (activeKey === null || activeKey === retiredKey)) {
          swarmCatalogStateSignal.set(router.state());
        }
      }).catch(() => {});
    }
  }
  return next;
}

export function getSwarmServiceRouter(): SwarmServiceRouter | null {
  return boundSwarmRouter;
}

export function getNativeSwarmTransport(): ReturnType<typeof createNativeSwarmTransport> | null {
  return boundNativeSwarmTransport;
}

export function bindSwarmServiceRouter(router: SwarmServiceRouter | null): () => void {
  boundSwarmRouter = router;
  swarmCatalogStateSignal.set(router ? router.state() : initialSwarmCatalogState);
  return () => {
    if (boundSwarmRouter === router) {
      boundSwarmRouter = null;
      swarmCatalogStateSignal.set(initialSwarmCatalogState);
    }
  };
}

export async function refreshSwarmStatus(): Promise<SwarmStatus> {
  try {
    const next = boundNativeSwarmTransport ? await boundNativeSwarmTransport.refresh() : await readSwarmStatus();
    return applySwarmStatus(next);
  } catch (error) {
    swarmStatusReadySignal.set(true);
    throw error;
  }
}

/**
 * Starts the mobile Y3 Swarm runtime backed by the iOS/Android native Tandem bridge.
 * Strictly zero VPN / zero TUN; preserves existing connection authority.
 */
export function startMobileSwarmRuntime(): {
  readonly router: SwarmServiceRouter;
  readonly transport: ReturnType<typeof createNativeSwarmTransport>;
  readonly handleForegroundResume: () => Promise<void>;
  readonly handleBackgroundSuspend: () => void;
  readonly dispose: () => void;
} {
  const nativeTransport = createNativeSwarmTransport();
  const storage: SwarmStorageAdapter | undefined =
    typeof Storage?.getItem === 'function' && typeof Storage?.setItem === 'function'
      ? {
          getItem: key => Storage.getItem(key),
          setItem: (key, value) => Storage.setItem(key, value),
          ...(typeof Storage.removeItem === 'function' ? { removeItem: key => Storage.removeItem(key) } : {}),
        }
      : undefined;
  const router = createSwarmServiceRouter({
    transport: nativeTransport.transport,
    ...(storage ? { storage } : {}),
  });
  boundNativeSwarmTransport = nativeTransport;
  const unbind = bindSwarmServiceRouter(router);

  let disposed = false;
  let syncFlight: Promise<void> | null = null;
  let pendingSyncMode: 'foreground' | 'status_event' | null = null;
  let lastConnectedIdentityKey: string | null = null;

  const runSync = async (mode: 'startup' | 'foreground' | 'status_event') => {
    if (disposed) return;
    const status = await refreshSwarmStatus();
    if (disposed) return;
    const identity = resolveMobileSwarmIdentity(status);
    const identityKey = identity ? formatMobileSwarmIdentityKey(identity) : null;
    if (status.available && status.connected && identityKey) {
      const shouldStartWatch =
        mode !== 'status_event' ||
        lastConnectedIdentityKey !== identityKey ||
        !nativeTransport.hasWatched('catalog') ||
        !nativeTransport.hasWatched('session');
      lastConnectedIdentityKey = identityKey;
      if (shouldStartWatch) {
        await Promise.allSettled([
          nativeTransport.startWatch('catalog', 1),
          nativeTransport.startWatch('session', 1),
        ]);
        if (disposed) return;
        await router.onForeground().catch(() => {});
      }
      swarmCatalogStateSignal.set(router.state());
    } else if (isMobileSwarmSelected(status)) {
      lastConnectedIdentityKey = null;
      await router.hydrate().catch(() => {});
      swarmCatalogStateSignal.set(router.state());
    } else {
      lastConnectedIdentityKey = null;
    }
  };

  const syncAfterResume = (mode: 'startup' | 'foreground' | 'status_event' = 'foreground'): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (syncFlight) {
      if (mode !== 'status_event' || pendingSyncMode === null) {
        pendingSyncMode = mode === 'status_event' ? 'status_event' : 'foreground';
      }
      return syncFlight;
    }
    const flight = (async () => {
      let currentMode: 'startup' | 'foreground' | 'status_event' = mode;
      while (!disposed) {
        await runSync(currentMode);
        if (!pendingSyncMode || disposed) break;
        currentMode = pendingSyncMode;
        pendingSyncMode = null;
      }
    })().finally(() => {
      if (syncFlight === flight) syncFlight = null;
    });
    syncFlight = flight;
    return flight;
  };

  const offStatusChanged = host.available()
    ? host.on('swarm.status.changed', () => {
        void syncAfterResume('status_event').catch(() => {});
      })
    : () => {};
  const offNetworkChanged = host.available()
    ? host.on('swarm.network.changed', payload => {
        const env = parseSwarmNetworkEnvironment(payload);
        router.onNetworkChange(env);
        swarmCatalogStateSignal.set(router.state());
        if (env.online && runtimeForeground()) {
          void syncAfterResume('status_event').catch(() => {});
        }
      })
    : () => {};
  const offRoutes = nativeTransport.subscribeRoutes(event => {
    if (event.type === 'stale' && event.reason === 'revoked') {
      void refreshSwarmStatus().catch(() => {});
    }
  });
  const offStreamClosed = host.available()
    ? host.on('swarm.stream.closed', payload => {
        const reason = text(record(payload).reason);
        if (reason === 'revoked' || reason === 'sign_out' || reason === 'account_switched') {
          void refreshSwarmStatus().catch(() => {});
        }
      })
    : () => {};

  void syncAfterResume('startup');

  return {
    router,
    transport: nativeTransport,
    handleForegroundResume: () => syncAfterResume('foreground'),
    handleBackgroundSuspend() {
      router.onBackground();
      swarmCatalogStateSignal.set(router.state());
    },
    dispose() {
      disposed = true;
      pendingSyncMode = null;
      offStatusChanged();
      offNetworkChanged();
      offRoutes();
      offStreamClosed();
      router.close();
      nativeTransport.dispose();
      if (boundNativeSwarmTransport === nativeTransport) {
        boundNativeSwarmTransport = null;
      }
      unbind();
    },
  };
}

/**
 * Catalog failover changes only the service node, preserving open sessions, live streams,
 * scroll positions, drafts, and active media channels.
 */
export async function switchCatalogServiceNode(options?: {
  collection?: SwarmCatalogCollection;
  scope?: string;
}): Promise<SwarmCatalogSwitchResult> {
  if (!boundSwarmRouter) {
    return {
      switched: false,
      preserved: true,
      servingInstance: null,
      reason: 'router_unbound',
      missingScopes: [],
      gaps: [],
    };
  }
  const result = await boundSwarmRouter.switchCatalogNode(options);
  swarmCatalogStateSignal.set(boundSwarmRouter.state());
  return result;
}

export async function retireSwarmAccount(identity: SwarmIdentity): Promise<void> {
  if (!identity.issuerId || !identity.accountId || !identity.networkId || !identity.appId || !identity.deviceId || !identity.instanceId) {
    return;
  }
  const targetKey = formatMobileSwarmIdentityKey(identity);
  invalidateSwarmTranscriptScope({ surface: 'mobile', accountScope: targetKey });
  const router = boundSwarmRouter;
  await Promise.all([
    router ? router.retireIdentity(identity) : Promise.resolve(),
    invalidateMobileSwarmDurableHistoryByAccount(targetKey).catch(() => {}),
  ]);
  const latest = swarmStatusSignal();
  const latestKey = mobileSwarmAuthorizedAccountKey(latest);
  // If a different verified identity became active while retirement was awaiting, never overwrite it.
  if (latestKey !== null && latestKey !== targetKey) {
    return;
  }
  if (router && boundSwarmRouter === router) {
    swarmCatalogStateSignal.set(router.state());
  }
  swarmStatusSignal.set({
    available: latest.available,
    connected: false,
    accountState: 'signed_out',
    ...(latest.directoryUrl ? { directoryUrl: latest.directoryUrl } : {}),
    ...(latest.issuerId ? { issuerId: latest.issuerId } : {}),
    ...(latest.hasBuiltInProfile !== undefined ? { hasBuiltInProfile: latest.hasBuiltInProfile } : {}),
    ...(latest.usingBuiltInProfile !== undefined ? { usingBuiltInProfile: latest.usingBuiltInProfile } : {}),
    devices: [],
    reason: 'signed_out',
    vpnFree: true,
  });
}

export async function refresh() {
  const activeRuntime = resolveActiveHostRuntime();
  if (activeRuntime) return activeRuntime.refresh();
  if (!runtimeReady() || !runtimeForeground() || !singletonApp.connection()) return;
  if (refreshFlight) return refreshFlight;
  const started = generation, request = bindRequest(singletonApp.runtimeScope()), scope = currentCatalogScope(), turn = ++catalogRefreshGeneration, connectivityAtStart = connectivityRevision;
  const selected = dirtyDomains.size ? [...dirtyDomains] : domains;
  dirtyDomains.clear();
  const prev = singletonNotificationCatalogState(), samePrev = sameCatalogScope(scope, prev.scope);
  const status: Record<Domain, DomainStatus> = samePrev ? { ...prev.domains } : unknownDomains(), revisions = { ...catalogDomainRevisions };
  let sessionIssues = samePrev ? prev.sessionIssues : undefined;
  selected.forEach(d => { status[d] = 'pending'; });
  notificationCatalogAuthority.set({ scope, refreshGeneration: turn, complete: false, domains: { ...status }, error: null, ...(sessionIssues ? { sessionIssues } : {}) });
  const aliveScope = () => started === generation;
  const catalogCurrent = () => aliveScope() && runtimeReady() && turn === catalogRefreshGeneration && sameCatalogScope(scope, currentCatalogScope());
  const connectivityCurrent = () => catalogCurrent() && connectivityAtStart === connectivityRevision && !globalDisconnected;
  singletonApp.loading.set(true);

  const domainLoaders: Record<Domain, () => Promise<boolean | void>> = {
    projects: async () => {
      const raw = record(unwrap(await request('/api/config/settings')));
      assertCompleteList(raw, 'projects', v => !!text(v.id) && !!text(v.path), 'Invalid projects catalog');
      const value = projectsFrom(raw);
      const order = projectOrderFrom(raw);
      if (aliveScope()) {
        setApp({ projects: value, activeProjectId: text(raw.activeProjectId) || null });
        singletonProjectLayoutOrder.set(order.layoutOrder);
        singletonProjectSortOrder.set(order.sortOrder);
        catalogSources.projects = value;
      }
      if (connectivityCurrent()) setApp({ authExpired: false, relayAuthFailed: false, everConnectedForHost: true, online: true });
    },
    sessions: async () => {
      const pendingLiveEvents: RuntimeEvent[] = [];
      liveEventsDuringSessionsFetch = pendingLiveEvents;
      let raw: unknown;
      try {
        raw = await sessionIndexReader.read(request, sessionIndexOwner(scope?.hostID, scope?.authorizationID));
      } finally {
        if (liveEventsDuringSessionsFetch === pendingLiveEvents) liveEventsDuringSessionsFetch = null;
      }
      if (!catalogCurrent()) return;
      const prevSessions = untracked(singletonApp.sessions);
      const value = sessionCatalogFrom(raw, prevSessions);
      let mergedSessions: readonly Session[] = value.sessions;
      for (const liveEvent of pendingLiveEvents) mergedSessions = applySessionLiveEvent(mergedSessions, liveEvent);
      const stabilized = stabilizeSessions(prevSessions, mergedSessions);
      const finalSessions = stabilized === prevSessions ? prevSessions : [...stabilized];
      const indexRecord = record(raw);
      batch(() => {
        const prevCheckouts = untracked(singletonSessionIndexCheckouts);
        const dirEntries = list(indexRecord.directories);
        const nextCheckouts = indexSessionCheckouts(
          dirEntries.map(e => ({ directory: text(e.directory), checkout: e.checkout })),
          prevCheckouts,
        );
        if (nextCheckouts !== prevCheckouts) {
          singletonSessionIndexCheckouts.set(nextCheckouts);
        }
        const prevDirectories = untracked(singletonSessionIndexDirectories);
        const nextDirectories = indexSessionDirectoryPagination(
          dirEntries.map(e => ({ directory: text(e.directory), hasMore: e.hasMore, nextCursor: e.nextCursor })),
          prevDirectories,
        );
        if (nextDirectories !== prevDirectories) {
          singletonSessionIndexDirectories.set(nextDirectories);
        }
        if (Array.isArray(indexRecord.pinnedSessionIds)) {
          const nextPins = indexRecord.pinnedSessionIds.filter((v): v is string => typeof v === 'string');
          const prevPins = untracked(singletonSessionIndexPins);
          if (nextPins.length !== prevPins.length || nextPins.some((v, idx) => prevPins[idx] !== v)) {
            singletonSessionIndexPins.set(nextPins);
          }
        }
        if (typeof indexRecord.supportsTaskSettle === 'boolean' && untracked(singletonSessionIndexSupportsTaskSettle) !== indexRecord.supportsTaskSettle) {
          singletonSessionIndexSupportsTaskSettle.set(indexRecord.supportsTaskSettle);
        }
        if (finalSessions !== prevSessions) {
          singletonApp.sessions.set(finalSessions);
        }
        if (scope) {
          singletonSessionIndexSnapshot.set({ seq: ++sessionIndexSnapshotSeq, hostID: scope.hostID, generation: started, payload: raw });
        }
      });
      catalogSources.sessions = finalSessions; sessionIssues = value.issues;
      return value.complete;
    },
    bots: async () => {
      const value = record(await request('/api/yuri/assistants/snapshot'));
      assertCompleteList(value, 'assistants', i => !!text(i.id), 'Invalid assistants snapshot');
      if (aliveScope()) { const rows = list(value.assistants); setApp({ bots: rows, botsEnabled: value.enabled === true }); catalogSources.bots = rows; }
    },
    tasks: async () => {
      const value = record(await request('/api/yuri/scheduled-tasks'));
      if (value.failedProjectIds !== undefined && !Array.isArray(value.failedProjectIds)) throw new Error('Invalid scheduled tasks snapshot');
      assertCompleteList(value, 'tasks', i => typeof i.projectId === 'string' && !!text(record(i.task).id), 'Invalid scheduled tasks snapshot');
      if (!aliveScope()) return;
      const failed = new Set(Array.isArray(value.failedProjectIds) ? value.failedProjectIds : []);
      singletonApp.tasks.set([...list(value.tasks), ...singletonApp.tasks().filter(i => failed.has(i.projectId))]);
      if (failed.size) throw new Error('部分项目的定时任务未能加载');
      catalogSources.tasks = singletonApp.tasks();
    },
  };
  const loadDomain = async (domain: Domain) => {
    try {
      const complete = await domainLoaders[domain]();
      status[domain] = catalogDomainRevisions[domain] !== revisions[domain] ? 'unknown' : complete === false ? 'failed' : 'complete';
    } catch (failure) { status[domain] = catalogDomainRevisions[domain] === revisions[domain] ? 'failed' : 'unknown'; throw failure; }
  };

  const flight = (async () => {
    const results = await Promise.allSettled(selected.map(loadDomain));
    if (started !== generation) return;
    for (const d of domains) if (catalogDomainRevisions[d] !== revisions[d]) status[d] = 'unknown';
    const failed = results.find(r => r.status === 'rejected');
    if (catalogCurrent()) notificationCatalogAuthority.set({ scope, refreshGeneration: turn, complete: !dirtyDomains.size && domains.every(d => status[d] === 'complete'), domains: { ...status }, error: failed?.status === 'rejected' ? errMsg(failed.reason) : null, ...(sessionIssues ? { sessionIssues } : {}) });
    if (connectivityCurrent()) {
      const settings = results[selected.indexOf('projects')], settingsStatus = settings?.status === 'rejected' ? (settings.reason as { status?: unknown } | null)?.status : undefined;
      batch(() => {
        if (settingsStatus === 401 || settingsStatus === 403) setApp({ authExpired: true, relayAuthFailed: false });
        const online = results.some(r => r.status === 'fulfilled') && !singletonApp.authExpired() && !singletonApp.relayAuthFailed();
        setApp({ ...(online ? { everConnectedForHost: true } : {}), online });
      });
    }
    if (failed?.status === 'rejected') throw failed.reason;
  })();

  refreshFlight = flight;
  try { await flight; }
  finally { if (started === generation) { refreshFlight = undefined; singletonApp.loading.set(false); if (dirtyDomains.size) void run(refresh, { retry: refresh, current: () => true }); } }
}

export async function createSession(project: Project): Promise<ChatTarget> {
  const activeRuntime = resolveActiveHostRuntime();
  if (activeRuntime) {
    if (activeRuntime.createSession) return activeRuntime.createSession(project);
    const started = activeRuntime.epoch();
    const metadata = buildSessionWorkspaceMetadataPatch(project.id);
    const value = record(unwrap(await activeRuntime.captureHostRequest()('/api/session', 'POST', { location: { directory: project.path }, ...(metadata ? { metadata } : {}) })));
    if (started !== activeRuntime.epoch()) throw new Error('Connection changed');
    if (!text(value.id)) throw new Error('Server returned no session ID');
    return { kind: 'session', id: text(value.id), title: text(value.title) || project.name, directory: project.path };
  }
  const started = generation, metadata = buildSessionWorkspaceMetadataPatch(project.id);
  const value = record(unwrap(await bindRequest(singletonApp.runtimeScope())('/api/session', 'POST', { location: { directory: project.path }, ...(metadata ? { metadata } : {}) })));
  if (started !== generation) throw new Error('Connection changed');
  if (!text(value.id)) throw new Error('Server returned no session ID');
  return { kind: 'session', id: text(value.id), title: text(value.title) || project.name, directory: project.path };
}

function catalogDomains(event: RuntimeEvent): Domain[] {
  if (event.key !== 'global') return [];
  if (
    event.type === 'yuri:assistants-changed' ||
    event.type === 'assistants-changed' ||
    event.type === 'yuri:contact-turn-start' ||
    event.type === 'contact-turn-start' ||
    event.type === 'yuri:contact-turn-end' ||
    event.type === 'contact-turn-end'
  ) return ['bots'];
  if (event.type === 'yuri:session-index-changed' || event.type === 'session.moved') return ['sessions'];
  if (event.type === 'yuri:session-work' && sessionWorkLifecycleEvent(event).type === 'session.moved') return ['sessions'];
  if (event.type === 'yuri:project-order-changed' || event.type === 'yuri:worktree-topology-changed') return ['projects'];
  return [];
}

function applyOptimisticSessionMoveEvent(event: RuntimeEvent) {
  if (event.type !== 'session.moved') return;
  const info = record(event.body.info);
  const sessionID =
    text(event.body.sessionID) || text(event.body.sessionId) || text(info.sessionID) || text(info.id) || text(event.body.id);
  const directory = text(record(event.body.location).directory) || text(event.body.directory) || text(info.directory) || event.directory;
  if (!sessionID || !directory) return;
  const projectID = text(event.body.projectID) || text(info.projectID) || undefined;
  const prev = untracked(singletonApp.sessions);
  const next = applySessionMove(prev, sessionID, directory, { projectID });
  if (next !== prev) singletonApp.sessions.set([...next]);
}

function applyLiveSessionUpdateEvent(event: RuntimeEvent) {
  if (!isSessionLiveUpdateEvent(event)) return;
  liveEventsDuringSessionsFetch?.push(event);
  const prev = untracked(singletonApp.sessions);
  const next = applySessionLiveEvent(prev, event);
  if (next !== prev) {
    const updated = [...next];
    singletonApp.sessions.set(updated);
    catalogSources.sessions = updated;
  }
}

/**
 * True when a read begun after these tips already delivered them; refresh() would then re-read every domain.
 * Session index only: other catalog GETs can join an older in-flight request in runtime.ts.
 */
function sessionTipsAlreadyRead(due: readonly Domain[]) {
  const receipt = singletonNotificationCatalogState();
  return due.every(d => d === 'sessions') && domains.every(d => receipt.domains[d] === 'complete');
}

/** Root observer: catalog scheduling excludes token/status traffic; attention has a separate cheap gate. */
export function observeRuntime(onChange: () => void, onEvent?: (event: RuntimeEvent, scope: { hostID: string; generation: number }) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined, attentionScope: string | undefined;
  const scheduled = new Set<Domain>();
  const makeAttentionSource = () => createProjectsAttentionSource({
    attention: projectsAttention, sessions: () => app.sessions(), request: captureHostRequest(), syncUnread: true,
    workSession: id => sessionWork().identities.get(id), onUnreadWriteFailure: failure => report(failure),
    current: key => runtimeReady() && runtimeForeground() && key === JSON.stringify([generation, app.connection()?.id]),
  });
  let attentionSource = makeAttentionSource();
  function syncAttentionScope() {
    const connection = app.connection(), key = runtimeReady() && connection ? JSON.stringify([generation, connection.id]) : undefined;
    if (key !== attentionScope) {
      if (attentionScope) projectsAttention.retire(attentionScope);
      attentionSource.dispose(); attentionSource = makeAttentionSource(); attentionScope = key;
      if (key) projectsAttention.activate(key);
    }
    return key;
  }
  const stop = subscribeRuntimeEvents((event, payload) => {
    if (!runtimeReady() || !runtimeForeground() || !acceptsRootStream(payload, app.runtimeScope())) return;
    if (onEvent) { const hostID = app.connection()?.id; if (hostID) { try { onEvent(event, { hostID, generation }); } catch (error) { report(error); } } }
    const attentionEvent = sessionWorkLifecycleEvent(event);
    if (isProjectsAttentionEvent(attentionEvent)) { const key = syncAttentionScope(); if (key) { attentionSource.setActive(key, true); attentionSource.accept(key, attentionEvent); } }
    const changed = catalogDomains(event);
    if (!changed.length) return;
    invalidateCatalog(changed); changed.forEach(domain => { dirtyDomains.add(domain); scheduled.add(domain); });
    if (timer) return;
    const started = generation;
    timer = setTimeout(() => {
      timer = undefined;
      const due = [...scheduled]; scheduled.clear();
      if (started === generation && runtimeForeground() && !sessionTipsAlreadyRead(due)) onChange();
    }, 120);
  });
  effect(() => { app.connection(); runtimeReady(); const active = runtimeForeground(); untracked(() => { const key = syncAttentionScope(); attentionSource.setActive(key, active); }); });
  cleanup(() => { stop(); if (timer) clearTimeout(timer); attentionSource.dispose(); if (attentionScope) projectsAttention.retire(attentionScope); });
}

export function runtimeLifecycle() {
  const resumeRetry = createBackoffRetry(300, 10_000, async () => { await loadConnections(); resumeChatOperations(); return runtimeReady(); });
  cleanup(resumeRetry.clear);
  effect(() => {
    const active = runtimeForeground();
    untracked(() => {
      // Pending history disk writes commit before suspension retires their runtime currency.
      if (!active) { resumeRetry.reset(); historyCache.flushDurable(); flushPersistedCatalog(); if (runtimeReady() || !reconnectPending) retireRuntimeAuthority('suspend'); return; }
      // Transient foreground handoff failure or superseded read must keep retrying until runtimeReady recovers.
      if (!runtimeReady()) void resumeRetry.attempt(() => !runtimeReady() && runtimeForeground());
    });
  });
  // Chat lanes suspended by a background retirement rebuild whenever the runtime
  // becomes ready again, regardless of which load adopted the connection.
  effect(() => { if (runtimeReady() && runtimeForeground()) untracked(() => { resumeChatOperations(); }); });
  effect(() => {
    const active = runtimeForeground(), connection = singletonApp.connection(), ready = runtimeReady(), scope = singletonApp.runtimeScope();
    if (!active || !ready || !connection) return;
    const captured = generation;
    let alive = true, transportOpened = false;
    const current = () => alive && runtimeReady() && captured === generation && sameRuntimeScope(scope, singletonApp.runtimeScope()) && runtimeForeground();
    const work = createSessionWork({ current, request: bindRequest(scope), invalidateActiveRead: () => invalidateActiveSessionRead(scope), publish: v => singletonSessionWork.set(v), previous: untracked(singletonSessionWork) });
    effect(() => { const sessions = singletonApp.sessions(); untracked(() => work.setCatalog(sessions)); });
    void work.refresh();
    // A mounted home can keep displaying its snapshot while the stream opens.
    // Keep an HTTP fallback in case the event endpoint is slow or unavailable.
    const readCatalog = () => { if (current()) void run(refresh, { retry: refresh, current }); }, catalogFallback = createTimer();
    if (untracked(singletonApp.everConnectedForHost)) catalogFallback.schedule(readCatalog, 250); else untracked(readCatalog);
    const disconnected = host.on('runtime.disconnected', payload => {
      const f = record(payload);
      if (!current() || f.key !== 'global' || !acceptsRootStream(payload, scope)) return;
      transportOpened = false; connectivityRevision++; globalDisconnected = true;
      setApp({ online: false, ...(f.reason === 'unauthorized' || f.reason === 'relay_auth' ? { authExpired: f.reason === 'unauthorized', relayAuthFailed: f.reason === 'relay_auth' } : {}) });
    });
    const reconnected = subscribeRawRuntimeEvents((event, payload) => {
      if (!current() || !acceptsRootStream(payload, scope)) return;
      if (event.key !== 'global') return;
      if (event.type === 'yuri:session-work') {
        work.enableLiveEvents();
        const lifecycleEvent = sessionWorkLifecycleEvent(event);
        work.event(lifecycleEvent);
        applyOptimisticSessionMoveEvent(lifecycleEvent);
        applyLiveSessionUpdateEvent(lifecycleEvent);
        return;
      }
      if (event.type === 'yuri:event-stream-ready') {
        if (event.body.sessionWork === true) work.enableLiveEvents();
        // Native emits transport open immediately before this product ready frame.
        if (!transportOpened) void work.refresh();
        return;
      }
      if (event.type === 'yuri:session-work-ready') { work.enableLiveEvents(); void work.refresh(); return; }
      if (event.type !== 'reconnected') {
        work.event(event);
        applyOptimisticSessionMoveEvent(event);
        applyLiveSessionUpdateEvent(event);
        return;
      }
      catalogFallback.clear(); transportOpened = true; void work.refresh(); connectivityRevision++; globalDisconnected = false;
      batch(() => { setApp({ authExpired: false, relayAuthFailed: false, online: false }); invalidateCatalog(domains); });
      domains.forEach(d => dirtyDomains.add(d)); readCatalog();
    });
    const streamRetry = createBackoffRetry(1000, 30_000, async () => { await native('runtime.stream', { path: '/api/yuri/events', key: 'global', ...(scope ? { expectedHost: scope } : {}) }); });
    void streamRetry.attempt(current);
    return () => {
      alive = false; catalogFallback.clear(); streamRetry.clear(); work.dispose(); disconnected(); reconnected();
      connectivityRevision++; singletonApp.online.set(false);
      void native('runtime.stop', { key: 'global', ...(scope ? { expectedHost: scope } : {}) }).catch(() => {});
    };
  });
  cleanup(() => singletonSessionWork.set(emptySessionWork));
}

export type SendPreparationInput = { text: string; files: Attachment[]; references: ScopedReferenceDocument; scope: ReferenceScope; isCurrentScope: () => boolean };
type NativePromptDispatch = { id: string; text: string; files: ReturnType<typeof sessionFiles>; draftRevision: number; delivery: 'queue' | 'steer' };
/** Display payload of an unsent prompt; staged attachments keep their device URI until the upload replaces them. */
export function promptPreview(submission: Submission, draftRevision: number): NativePromptDispatch {
  const files = submission.compiled?.files ?? submission.files, body = deliverAttachmentCitations(submission.compiled?.text ?? submission.text, submission.files);
  return {
    id: submission.id, text: messageWithComposerQuotes(submission.quotes ?? [], body), draftRevision, delivery: submission.delivery,
    files: files.map(f => isLocalFile(f) ? { uri: f.uri, ...(f.name === undefined ? {} : { name: f.name }) } : sessionFiles([f])[0]!),
  };
}
type NativeContactPreviewFile = { uri: string; name?: string } | ReturnType<typeof contactDescriptor>;
function contactPreviewFiles(submission: Submission): NativeContactPreviewFile[] {
  const files = submission.compiled?.files ?? submission.files;
  return files.map(f => f.kind === 'contact' ? contactDescriptor(f) : { uri: f.uri, ...(f.name === undefined ? {} : { name: f.name }) });
}
export type SendOptions = {
  inputMode?: 'normal' | 'shell'; prepare?: (input: SendPreparationInput) => Promise<CompiledSubmission>; goalArm?: GoalArmSnapshot; quotes?: readonly string[];
  /** Mod+Enter during a running turn: admit through the queue, then steer that item. */
  steerAfterAdmit?: boolean;
  onDraftCaptured?: (revision: number, text: string, queuing: boolean) => void;
  onContactPreview?: (messageID: string, text: string, draftRevision: number, files: NativeContactPreviewFile[]) => void;
  onContactDispatch?: (messageID: string, text: string, draftRevision: number, files: ReturnType<typeof contactSendParts>) => void;
  onPromptPreview?: (input: NativePromptDispatch) => void; onPromptDispatch?: (input: NativePromptDispatch) => void;
};

const chatOwners = signal<number[]>([]);
const historyCache = createNativeHistoryCache(Storage, { sessions: 40, bytes: 12 * 1024 * 1024, durableSessions: 150 }, { durableDelay: 1000 });
export const clearHistoryCache = async (): Promise<void> => { clearDesktopImageCache(); clearSessionPrefetchCache(); clearSwarmTranscriptCache(); await historyCache.clear(); try { await native('resources.clearCache'); } catch { /* Headless or older shell without image disk cache. */ } };
export const invalidateSessionHistoryValidation = (target: ChatTarget) => historyCache.invalidateValidation(nativeHistoryCacheKey(app.connection(), target));
export const invalidateSessionHistoryCache = async (target: ChatTarget): Promise<void> => {
  const key = nativeHistoryCacheKey(app.connection(), target);
  historyCache.invalidateValidation(key);
  await historyCache.invalidate(key).catch(() => {});
};
export const retireHistoryAuthorization = async (connectionID: string, authorizationID: string) => { clearQueryClient(); clearDesktopImageCache(); clearSessionPrefetchCache(); clearSwarmTranscriptCache(); await Promise.all([historyCache.retireAuthorization(connectionID, authorizationID), retirePersistedCatalogAuthorization(connectionID, authorizationID), retireUsageInsightsAuthorization(connectionID, authorizationID), remoteProjectCatalogCache.retireAuthorization(connectionID, authorizationID, Storage)]); };

/** Bounded cross-restart durable text seed for visited mobile Swarm sessions, reusing the sole root `historyCache` writer. */
export const readMobileSwarmDurableHistory = async (key: string | null): Promise<Message[] | undefined> => {
  if (!key) return undefined;
  const snapshot = await historyCache.read(key);
  return snapshot?.messages.length ? snapshot.messages : undefined;
};
export const writeMobileSwarmDurableHistory = (
  key: string | null,
  messages: readonly Message[],
  current: () => boolean,
): Promise<void> => {
  if (!key || messages.length === 0) return Promise.resolve();
  return historyCache.write(
    key,
    { messages: [...messages], cursor: null, complete: false, revert: null, partial: true },
    current,
  );
};
export const flushMobileSwarmDurableHistory = (key?: string | null): void => {
  historyCache.flushDurable(key);
};
export const invalidateMobileSwarmDurableHistoryByAccount = (accountScope?: string): Promise<void> =>
  historyCache.invalidateMatching(key => matchesMobileSwarmHistoryAccount(key, accountScope));
export const invalidateMobileSwarmDurableHistoryBySession = (
  partition: Readonly<{ accountScope: string; deviceId: string; instanceId: string; sid: string }>,
  keepWriterEpoch?: number,
): Promise<void> =>
  historyCache.invalidateMatching(key => matchesMobileSwarmHistorySession(key, partition, keepWriterEpoch));

registerMobileSwarmDurableHistoryBackend({
  read: readMobileSwarmDurableHistory,
  write: writeMobileSwarmDurableHistory,
  flush: flushMobileSwarmDurableHistory,
  invalidateAccount: invalidateMobileSwarmDurableHistoryByAccount,
  invalidateSession: invalidateMobileSwarmDurableHistoryBySession,
});

type PrefetchedSessionFlight = {
  session: Promise<Row>;
  messages: Promise<unknown>;
};
const prefetchedSessionFlights = new Map<string, PrefetchedSessionFlight>();
const prefetchedSessionRecords = new Map<string, { at: number; value: Row }>();
const PREFETCH_SESSION_RECORD_TTL_MS = 12_000;
const PREFETCH_SESSION_RECORD_MAX = 16;

function clearSessionPrefetchCache() {
  prefetchedSessionFlights.clear();
  prefetchedSessionRecords.clear();
}

function prefetchScopeKey(scope: RuntimeScope | null | undefined, target: Pick<ChatTarget, 'kind' | 'id' | 'directory' | 'remote'>): string | null {
  if (!scope || target.kind !== 'session' || !target.id || !target.directory) return null;
  if (target.remote) {
    return JSON.stringify([scope.hostID, scope.lease, target.directory, target.id, target.remote.hubId, target.remote.hostId, target.remote.instanceId, target.remote.scopeGeneration ?? null]);
  }
  return JSON.stringify([scope.hostID, scope.lease, target.directory, target.id]);
}

function rememberPrefetchedSessionRecord(key: string, value: Row) {
  prefetchedSessionRecords.delete(key);
  prefetchedSessionRecords.set(key, { at: Date.now(), value });
  while (prefetchedSessionRecords.size > PREFETCH_SESSION_RECORD_MAX) {
    const oldest = prefetchedSessionRecords.keys().next().value;
    if (oldest === undefined) break;
    prefetchedSessionRecords.delete(oldest);
  }
}

/** Synchronous peek of a recently hover-prefetched session metadata record for the current host scope. */
export function peekPrefetchedSessionRecord(target: ChatTarget, maxAgeMs = PREFETCH_SESSION_RECORD_TTL_MS): Row | null {
  const key = prefetchScopeKey(untracked(app.runtimeScope), target);
  if (!key) return null;
  const cached = prefetchedSessionRecords.get(key);
  if (!cached) return null;
  if (Date.now() - cached.at > maxAgeMs) {
    prefetchedSessionRecords.delete(key);
    return null;
  }
  return cached.value;
}

/**
 * Opportunistic, host-scoped hover prefetch for local sidebar sessions.
 * Populates in-memory `historyCache` (never disk, never overwriting an existing entry, and
 * without skipping authoritative reconciliation on open) plus deduplicates in-flight reads
 * if the user clicks before the prefetch settles.
 */
export function prefetchSessionHistory(target: ChatTarget): void {
  if (isSwarmRemoteTarget(target.remote)) return;
  const ready = untracked(() => {
    const activeRuntime = resolveActiveHostRuntime();
    return activeRuntime
      ? (activeRuntime.ready ? activeRuntime.ready() : Boolean(activeRuntime.runtimeScope()))
      : runtimeReady();
  });
  if (target.kind !== 'session' || !untracked(app.online) || !ready) return;
  const hostOp = captureHostOperation(target.remote);
  const key = prefetchScopeKey(hostOp.scope, target);
  if (!key || prefetchedSessionFlights.has(key) || prefetchedSessionFlights.size >= 2) return;
  const connection = untracked(app.connection);
  const cacheKey = nativeHistoryCacheKey(connection, target);
  if (cacheKey && historyCache.peek(cacheKey)) return;
  const cachedRecord = prefetchedSessionRecords.get(key);
  if (!cacheKey && cachedRecord && Date.now() - cachedRecord.at <= PREFETCH_SESSION_RECORD_TTL_MS) return;

  const readFence = historyCache.captureRead(cacheKey);
  const startGen = hostOp.generation;
  const dirQuery = query(target.directory);
  const encodedId = encodeURIComponent(target.id);
  const sessionPromise = hostOp.request(`/api/session/${encodedId}?${dirQuery}`).then(raw => {
    const session = record(unwrap(raw));
    if (!hostOp.current()) throw new Error('Session history source changed');
    if (session.id !== target.id) throw new Error('Invalid session history authority');
    rememberPrefetchedSessionRecord(key, session);
    return session;
  });
  const initialPageLimit = target.remote ? 40 : 20;
  const messagesPromise = hostOp.request(`/api/session/${encodedId}/message?${dirQuery}&limit=${initialPageLimit}&order=desc`);
  const flight: PrefetchedSessionFlight = { session: sessionPromise, messages: messagesPromise };
  prefetchedSessionFlights.set(key, flight);
  void Promise.all([sessionPromise, messagesPromise]).then(
    ([session, messagesRaw]) => {
      if (!hostOp.current()) return;
      if (cacheKey && readFence()) {
        const page = messagesFrom(messagesRaw, false, initialPageLimit);
        const revert = session.revert ? nativeRevertFrom(session.revert) : null;
        const idle = record(session.execution).type !== 'running' && (Boolean(target.remote) || !untracked(sessionWork).executing.has(target.id));
        const validation = idle ? { generation: startGen, at: Date.now() } : undefined;
        historyCache.retainMemory(cacheKey, { ...page, revert }, () => hostOp.current() && readFence(), validation);
      }
    },
    () => {
      // Opportunistic prefetch never surfaces errors; actual open performs authoritative load.
    },
  ).finally(() => {
    if (prefetchedSessionFlights.get(key) === flight) prefetchedSessionFlights.delete(key);
  });
}

const turnChangeFlights = new Map<string, Promise<readonly HistoricalChange[]>>();
// Legacy connections without an authorization generation have no disk partition. They still keep
// settled turn diffs in memory, which host and authorization changes clear with clearMemory().
const turnChangesKey = (target: ChatTarget) => {
  const c = app.connection();
  return target.remote ? c && JSON.stringify([c.id, c.authorizationID ?? null, sessionDraftHost(c, c.id, target.remote), target.remote.scopeGeneration ?? null, target.directory, target.id])
    : nativeHistoryCacheKey(c, target) ?? (c ? JSON.stringify(['memory', c.id, target.kind, target.directory, target.id]) : null);
};
/** Synchronous, so a transcript seeded from cache presents its Changes cards in the same frame. */
export const cachedTurnChanges = (target: ChatTarget, turn: string) => historyCache.peekTurnChanges(turnChangesKey(target), turn);
/** One Host read per settled turn signature, shared by every mounted card. */
export function loadTurnChanges(target: ChatTarget, turn: string, read: () => Promise<readonly HistoricalChange[]>): Promise<readonly HistoricalChange[]> {
  const key = turnChangesKey(target), cached = historyCache.peekTurnChanges(key, turn);
  if (cached) return Promise.resolve(cached);
  const flightKey = JSON.stringify([key, turn]), existing = turnChangeFlights.get(flightKey);
  if (existing) return existing;
  const flight = read().then(files => { historyCache.rememberTurnChanges(key, turn, files); return files; }).finally(() => { if (turnChangeFlights.get(flightKey) === flight) turnChangeFlights.delete(flightKey); });
  turnChangeFlights.set(flightKey, flight);
  return flight;
}

const REMOTE_RETIRE_CODES = new Set(['remote_instance_mismatch', 'stale_host', 'remote_authorization_required', 'remote_hub_mismatch']);
const remoteSessionActivityListeners = new Set<(target: RemoteRuntimeTarget) => void>();
type RemoteTitleListener = (scope: RuntimeScope, remote: RemoteRuntimeTarget, directory: string, id: string, title: string, updated: number) => void;
const remoteTitleListeners = new Set<RemoteTitleListener>();
export function subscribeRemoteSessionTitle(listener: RemoteTitleListener): () => void {
  remoteTitleListeners.add(listener);
  return () => { remoteTitleListeners.delete(listener); };
}
export function subscribeRemoteSessionActivity(listener: (target: RemoteRuntimeTarget) => void): () => void {
  remoteSessionActivityListeners.add(listener);
  return () => { remoteSessionActivityListeners.delete(listener); };
}
function emitRemoteSessionActivity(target: RemoteRuntimeTarget): void {
  for (const listener of [...remoteSessionActivityListeners]) {
    try { listener(target); } catch { /* Listener errors must not affect send completion. */ }
  }
}
const TERMINAL_SESSION_EVENTS = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.idle', 'session.error']);
const IGNORED_SESSION_REFRESH_EVENTS = new Set(['session.execution.started', 'session.retry.scheduled', 'session.instructions.updated', 'session.status', 'session.usage.updated']);
const PRESENTATION_KEYS = ['authority', 'more', 'historyError', 'boundaryMissing', 'repairPending', 'hasGap', 'readError', 'resolved'] as const;
let nextChatOwner = 0;

export function createChat(target: ChatTarget, dependencies: {
  messageStreamTransport?: () => NativeMessageStreamTransport | null; followUpBehavior?: () => 'queue' | 'steer' | null;
  /** Hidden reasoning is projected away by the Host so it never crosses the wire; omitted means include. */
  includeReasoning?: () => boolean;
  deviceChatPreferences?: () => { allowPromptingSubagentSessions: boolean; persistChatDraft: boolean } | null;
  beforeHistoryPresentationFlush?: (next: NativeHistoryPresentation) => void; beforeOlderHistoryCommit?: () => Promise<void | (() => void)> | undefined;
  canMarkAssistantRead?: () => boolean; canMarkRemoteViewed?: () => boolean; onLiveContent?: (event: RuntimeEvent, previous: Message | undefined) => void;
  pendingModelWrite?: () => Promise<boolean> | undefined; beforeInboxDelivery?: (item: Row) => void;
  onQuotesAdmitted?: (quotes: readonly string[]) => void; onGoalError?: () => void; onQueueError?: (kind: 'failed' | 'unknown') => void;
  loadLatestUser?: boolean; disableInitialContextFill?: boolean; detachedFirstSend?: boolean;
  /** The target was just created by this client without a parent; skips the first-send session read. */
  createdRootSession?: boolean;
} = {}) {
  const detached = dependencies.detachedFirstSend === true, isSession = target.kind === 'session', isAssistant = !isSession;
  const remote = target.remote === undefined ? undefined : Object.freeze({ ...target.remote });
  if (remote) {
    if (target.kind !== 'session' || ![remote.hubId, remote.hostId, remote.instanceId, ...(remote.scopeGeneration === undefined ? [] : [remote.scopeGeneration])].every(v => typeof v === 'string' && !!v.trim() && v.trim() === v)) throw new Error('remote_chat_scope_required');
    target = Object.freeze({ ...target, remote });
  }
  const boundRuntime = resolveActiveHostRuntime();
  const chatConnection = () => (boundRuntime ? boundRuntime.connection() : singletonApp.connection());
  const chatRuntimeScope = () => (boundRuntime ? boundRuntime.runtimeScope() : singletonApp.runtimeScope());
  const chatEpoch = () => (boundRuntime ? boundRuntime.epoch() : generation);
  const chatRuntimeReady = () => (boundRuntime ? (boundRuntime.ready ? boundRuntime.ready() : Boolean(boundRuntime.runtimeScope())) : runtimeReady());
  const chatOnline = () => (boundRuntime ? boundRuntime.online() : singletonApp.online());
  const peerWork = remote ? signal<ReturnType<typeof acquireRemoteSessionWork> | null>(null) : undefined;
  const chatSessionWork = () => peerWork ? peerWork()?.snapshot() ?? emptySessionWork : (boundRuntime ? boundRuntime.sessionWork() : singletonSessionWork());
  const scopedChatTarget = (destination: ChatTarget): ChatTarget => {
    if (destination.kind !== 'session') return destination;
    const child = chatSessionWork().identities.get(destination.id);
    const resolved = child?.parentID === target.id
      ? { ...destination, directory: child.directory, title: child.title || destination.title }
      : destination;
    return remote ? { ...resolved, remote, remoteProject: target.remoteProject && { ...target.remoteProject, directory: resolved.directory } } : resolved;
  };
  const chatSubscribeEvents = (handler: RuntimeEventSubscriber) => (boundRuntime ? boundRuntime.subscribeEvents(handler) : subscribeRawRuntimeEvents(handler));
  const isTopChatOwner = () => (boundRuntime ? true : chatOwners().at(-1) === owner);

  const connectionAtOpen = chatConnection(), connectionID = connectionAtOpen?.id ?? `unconnected:${chatEpoch()}`;
  const draftHost = remote ? sessionDraftHost(connectionAtOpen, connectionID, remote) : connectionID;
  const scoped = (suffix: string) => `${sessionPath(target.id, suffix)}?${query(target.directory)}`;
  const inboxPath = (itemID: string) => scoped(`inbox/${encodeURIComponent(itemID)}`);
  const messagePath = (msgID: string) => scoped(`message/${encodeURIComponent(msgID)}`);
  const historyPagePath = (limit: number, cursorValue?: string | null) => isAssistant
    ? `${assistantPath(target.id, 'contact/messages')}?limit=${limit}${cursorValue ? `&before=${encodeURIComponent(cursorValue)}` : ''}`
    : `${scoped('message')}&limit=${limit}${cursorValue ? `&cursor=${encodeURIComponent(cursorValue)}` : '&order=desc'}`;

  type OperationLane = Readonly<{ scope: RuntimeScope | null; generation: number; request: ReturnType<typeof bindRequest>; releaseRequest: ReturnType<typeof bindRequest>; history: ReturnType<typeof openNativeHistoryLane> }>;
  const makeOperationLane = (): OperationLane => {
    const scope = runtimeScopeFrom(chatRuntimeScope()), gen = chatEpoch(), send = remote ? bindRemoteRequest(scope, remote) : bindRequest(scope);
    const historyKey = JSON.stringify([gen, scope?.lease ?? null, target.kind, target.directory, target.id, ...(remote ? [draftHost] : [])]);
    const lane: OperationLane = Object.freeze({
      scope, generation: gen, history: openNativeHistoryLane(historyKey), releaseRequest: send,
      request: remote ? gatedRequest(() => laneCurrent(lane) && runtimeForeground(), 'remote_chat_scope_stale', async (p, m, b) => {
        try { return await send(p, m, b); } catch (f) {
          const code = text(record(f).code) || (f instanceof Error ? f.message : text(record(f).message));
          if (laneCurrent(lane) && REMOTE_RETIRE_CODES.has(code)) { fail(f); retireAuthority(); }
          throw f;
        }
      }) : send,
    });
    return lane;
  };
  let operationLane = makeOperationLane();
  const initialOperationLane = operationLane;

  // A seeded running turn opens in its running presentation; the live root stream already knows it runs.
  const knownRunning = untracked(() => isSession && !remote && chatSessionWork().authoritative && chatSessionWork().running.has(target.id));
  const emptyStreamingIDs: ReadonlySet<string> = new Set<string>();
  const [rawPub, setPub] = createStore({
    title: target.title, historySeedShown: false, compactReceipt: null as NativeCompactReceipt | null, compactionBarrier: false,
    messageReadError: '', messages: [] as Message[], historyGeneration: 0, stagedEdit: null as string | null, committingEdit: null as string | null,
    historyRepairPending: false, inbox: [] as Row[],
    pendingInboxAdmission: null as { id: string; delivery: 'queue'; payload: { text: string; files: Attachment[] }; quotes?: readonly string[] } | null,
    permissions: [] as Row[], forms: [] as Row[], error: '', executionError: '', loading: false, olderLoading: false, historyError: '',
    sending: false, busy: knownRunning, retry: null as Row | null, streamState: 'inactive' as 'inactive' | 'connecting' | 'live' | 'disconnected',
    commands: [] as Row[], more: false, hasGap: false, active: !detached, syncActive: false, queueBusy: '', queueError: '',
  });
  const pub = rawPub as unknown as SignalStore<ReturnType<typeof setPub.peek>>;
  const [rawInt, setInt] = createStore({
    laneRevision: 0, resolvedAuthority: false, streamingIDs: emptyStreamingIDs, initialHistoryReadyGeneration: -1,
    parentAuthority: { parentID: null as string | null, fresh: isSession && dependencies.createdRootSession === true }, syncDemand: !detached,
    revertSource: null as NativeRevert | null, compactionInbox: [] as Row[], goalRevision: 0, taskSnapshot: [] as readonly NativeTask[], activityRevision: 0,
  });
  const priv = rawInt as unknown as SignalStore<ReturnType<typeof setInt.peek>>;

  let titleClock = -Infinity, titleEventRevision = 0;
  function adoptTitle(value: unknown, timestamp: unknown, live = false) {
    if (typeof value !== 'string' || !value.trim()) return;
    const clock = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : titleClock, previous = pub.title();
    if (clock < titleClock || clock === titleClock && value === previous) return;
    titleClock = clock;
    if (live) titleEventRevision++;
    if (previous === value) return;
    pub.title.set(value);
    const scope = operationLane.scope;
    if (scope && !remote && isSession) {
      boundRuntime?.adoptSessionTitle?.(scope, target, value, clock);
    } else if (remote && scope && target.directory) {
      for (const listener of remoteTitleListeners) {
        try { listener(scope, remote, target.directory, target.id, value, clock); } catch { /* A sidebar cannot interrupt chat sync. */ }
      }
    }
  }

  const cacheKey = nativeHistoryCacheKey(chatConnection(), target);
  const cacheCurrent = () => !!cacheKey && cacheKey === nativeHistoryCacheKey(chatConnection(), target) && chatRuntimeReady();
  const historySWR = createReadSWR(() => operationLane), historyMetadataSWR = createReadSWR(() => operationLane);
  let historyMetadataRevision = 0, historyValidatedAt: number | undefined, historyValidationRevision = 0;
  const invalidateHistoryMetadata = () => { historyMetadataRevision++; historyMetadataSWR.invalidate(); };
  const invalidateHistoryValidation = () => { historyValidationRevision++; if (historyValidatedAt !== undefined) { historyValidatedAt = undefined; historySWR.invalidate(); historyCache.invalidateValidation(cacheKey); } };
  const invalidateSessionValidation = () => { if (cacheKey && isSession) invalidateHistoryValidation(); };
  const dropCachedHistory = () => { void historyCache.invalidate(cacheKey).catch(() => {}); rememberedRows = undefined; };

  let rememberedRows: Message[] | undefined, rememberedCursor: string | null | undefined, rememberedRevert: NativeRevert | null | undefined;
  type MessageCommit = { kind: 'snapshot'; error?: string } | { kind: 'patch'; messages: readonly Message[] };
  const messageCommitListeners = new Set<(commit: MessageCommit) => void>();
  const emitMessageCommit = (commit: MessageCommit) => {
    if (!foreground() || !messageCommitListeners.size) return;
    untracked(() => { for (const listener of messageCommitListeners) { try { listener(commit); } catch { /* A reader must never interrupt the authoritative writer or another reader. */ } } });
  };
  const snapshotCommitted = (failure?: string) => { if (messageCommitListeners.size) emitMessageCommit({ kind: 'snapshot', ...(failure ? { error: failure } : {}) }); };
  const observeMessageCommits = (listener: (commit: MessageCommit) => void) => !current() ? () => {} : (messageCommitListeners.add(listener), () => { messageCommitListeners.delete(listener); });
  const sessionObservers = new Map<string, Set<(event: RuntimeEvent) => void>>();
  function observeSessionEvents(types: readonly string[], listener: (event: RuntimeEvent) => void) {
    for (const type of types) {
      let listeners = sessionObservers.get(type);
      if (!listeners) sessionObservers.set(type, listeners = new Set());
      listeners.add(listener);
    }
    return () => {
      for (const type of types) {
        const listeners = sessionObservers.get(type);
        listeners?.delete(listener);
        if (!listeners?.size) sessionObservers.delete(type);
      }
    };
  }
  function notifySessionObservers(event: RuntimeEvent) {
    const listeners = sessionObservers.get(event.type);
    if (listeners) untracked(() => {
      for (const listener of listeners) {
        try { listener(event); } catch { /* Isolate observers from the chat reducer. */ }
      }
    });
  }

  // Hydration/reset authority is independent of request activity and the private read fence.
  const assistantQueue = isAssistant ? signal<AssistantQueue | null>(null) : undefined;
  let assistantQueueRevision = -1, assistantQueueEpoch = 0;
  const queuedAssistantTurn = assistantQueue && ((m: Message) => m.role === 'user' && priv.resolvedAuthority() && queuedAssistantMessage(assistantQueue(), m, target.id));
  const resetAssistantQueue = () => { if (assistantQueue) { assistantQueueEpoch++; assistantQueueRevision = -1; assistantQueue.set(null); } };

  let cancelActivityFill: ((clear?: boolean) => void) | undefined;
  const streamingParts = new Map<string, Set<number>>(), endedParts = new Map<string, Set<number>>();
  const addOrdinal = (map: Map<string, Set<number>>, key: string, ordinal: number) => getOrInsertComputed(map, key, () => new Set<number>()).add(ordinal);
  function clearStreamingSelection(forgetEnded = true) {
    if (forgetEnded) endedParts.clear();
    else for (const [msgID, parts] of streamingParts) parts.forEach(o => addOrdinal(endedParts, msgID, o));
    streamingParts.clear();
    if (priv.streamingIDs().size) priv.streamingIDs.set(emptyStreamingIDs);
  }
  function setStreamingPart(messageID: string, ordinal: number, isActive: boolean) {
    if (!messageID || !isNonNegInt(ordinal) || isActive && endedParts.get(messageID)?.has(ordinal)) return;
    const parts = streamingParts.get(messageID) ?? new Set<number>(), wasStreaming = parts.size > 0;
    if (isActive) parts.add(ordinal); else { parts.delete(ordinal); addOrdinal(endedParts, messageID, ordinal); }
    if (parts.size) streamingParts.set(messageID, parts); else streamingParts.delete(messageID);
    if (wasStreaming === (parts.size > 0)) return;
    const next = new Set(priv.streamingIDs());
    parts.size ? next.add(messageID) : next.delete(messageID);
    priv.streamingIDs.set(next.size ? next : emptyStreamingIDs);
  }

  const initialHistoryTimer = createTimer(), refreshTimer = createTimer(), deltaTimer = createTimer();
  const resetHistoryAuthority = () => {
    invalidateHistoryValidation(); initialHistoryTimer.clear(); pub.historySeedShown.set(false); cancelActivityFill?.(true);
    batch(() => { priv.resolvedAuthority.set(false); assistantQueue?.set(null); clearStreamingSelection(); setPub('historyGeneration', v => v + 1); });
  };
  const suspendHistoryAuthority = (keepDisplayed: boolean) => {
    invalidateHistoryValidation(); initialHistoryTimer.clear(); cancelActivityFill?.(true);
    batch(() => {
      if (keepDisplayed) pub.historySeedShown.set(true);
      priv.resolvedAuthority.set(false); assistantQueue?.set(null); clearStreamingSelection();
    });
  };

  const fillInitialContext = isSession && !!dependencies.loadLatestUser && !dependencies.disableInitialContextFill;
  type InitialHistoryFill = { generation: number; requests: number; hasAuthoredUser: boolean };
  let initialFill: InitialHistoryFill | undefined;
  const durable = openDraft(draftHost, target, {
    ...(dependencies.deviceChatPreferences ? { persistChatDraft: detached ? dependencies.deviceChatPreferences()?.persistChatDraft ?? false : () => dependencies.deviceChatPreferences!()?.persistChatDraft ?? null } : {}),
    discardLocalAttachment: async uri => { const lane = operationLane; if (laneCurrent(lane) && lane.scope) await native('runtime.discardStagedAttachment', { uri, expectedHost: lane.scope }); },
  });
  const { draft, attachments, pendingSend, queueEdit } = durable;
  const persistPending = async (next: Submission | null) => { pendingSend.set(next); await durable.flush(); };
  const clearLocalDraft = async () => { draft.set(''); attachments.set([]); queueEdit.set(null); await durable.flush(); };

  const owner = ++nextChatOwner;
  const makeMessageScope = () => Object.freeze({ hostID: durable.scope.host, generation: operationLane.generation, sessionID: isSession ? target.id : '', directory: target.directory });
  let messageScope = makeMessageScope();
  const historyBusy = Object.assign(() => { priv.laneRevision(); return operationLane.history.historyBusy(); }, {
    set: (v: boolean) => { if (current()) operationLane.history.historyBusy.set(v); },
    update: (work: (v: boolean) => boolean) => { if (current()) operationLane.history.historyBusy.update(work); },
  });
  const clearStagedEdit = () => { pub.stagedEdit.set(null); };
  let historyRevision = 0, historyNeedsReset = false;
  const committedHiddenIDs = new Set<string>();

  function setRevert(value: NativeRevert | null) {
    let changed = false;
    batch(() => {
      if (value) pub.stagedEdit.set(null);
      changed = priv.revertSource()?.messageID !== value?.messageID;
      if (changed) {
        if (historyPresentationListener) presentHistory('reset', { revert: value, historyGeneration: pub.historyGeneration() + 1, resolved: false, repairPending: pub.historyRepairPending() || !!priv.revertSource() && !value });
        resetHistoryAuthority(); dropCachedHistory();
      }
      if (priv.revertSource() && !value) { historyNeedsReset = true; pub.historyRepairPending.set(true); }
      historyRevision++; priv.revertSource.set(value);
      if (changed) updateTasks();
    });
    if (changed) snapshotCommitted();
  }
  const revert = Object.assign(() => priv.revertSource(), { set: setRevert, update: (work: (v: NativeRevert | null) => NativeRevert | null) => setRevert(work(priv.revertSource())) });
  const visibleMessages = () => {
    const rows = pub.messages();
    if (pub.historyRepairPending()) return [];
    const editBoundary = pub.committingEdit(), boundary = editBoundary ?? revert()?.messageID;
    if (!boundary) return rows;
    const index = rows.findIndex(m => m.id === boundary);
    return index < 0 ? (editBoundary ? rows : []) : rows.slice(0, index);
  };
  const historyBoundaryMissing = () => !!revert() && !pub.messages().some(m => m.id === revert()?.messageID);

  let historyPresentationListener = dependencies.beforeHistoryPresentationFlush, previousHistoryPresentation: NativeHistoryPresentation | undefined;
  /** Only the history writers call this, inside their batch and before their writes. */
  function presentHistory(authority: NativeHistoryPresentation['authority'], next: Partial<Omit<NativeHistoryPresentation, 'authority' | 'scope' | 'boundaryMissing'>> & { rows?: readonly Message[]; revert?: NativeRevert | null; historyGeneration?: number } = {}) {
    if (!historyPresentationListener || !foreground() || retiredAuthority) return;
    untracked(() => {
      const boundary = ('revert' in next ? next.revert : priv.revertSource())?.messageID;
      const scope = Object.freeze({ hostID: durable.scope.host, generation: operationLane.generation, owner, historyGeneration: next.historyGeneration ?? pub.historyGeneration(), targetKind: target.kind, targetID: target.id, directory: target.directory });
      const value: NativeHistoryPresentation = Object.freeze({
        authority, scope, more: next.more ?? pub.more(), historyError: next.historyError ?? pub.historyError(),
        boundaryMissing: !!boundary && !(next.rows ?? pub.messages()).some(m => m.id === boundary),
        repairPending: next.repairPending ?? pub.historyRepairPending(), hasGap: next.hasGap ?? pub.hasGap(),
        readError: next.readError ?? pub.messageReadError(), resolved: next.resolved ?? priv.resolvedAuthority(),
      });
      const prev = previousHistoryPresentation;
      if (prev && prev.scope.historyGeneration === scope.historyGeneration && PRESENTATION_KEYS.every(k => prev[k] === value[k])) return;
      previousHistoryPresentation = value;
      try { historyPresentationListener?.(value); } catch { /* Presentation must not interrupt the authoritative writer. */ }
    });
  }

  if (!detached) chatOwners.set([...chatOwners(), owner]);
  let alive = true, flight: Promise<void> | undefined, queued = false, pageDisposed = false;
  let firstSendLease: { inputID: string; current: () => boolean } | undefined, snapshotHistoryFlight: Promise<void> | undefined, olderFlight: Promise<void> | undefined;
  let flightDomains: ChatDomain[] = [], flightActivation = -1, idleConfirmed = false;
  let cursor: string | null = null, contactGeneration: number | undefined, contactRevision = -1, messagesLoaded = false;
  let authorityMessageIDs = new Set<string>();
  /** Seeded display rows that the next newest Host page must confirm or drop. */
  let seedProvisionalIDs = new Set<string>();
  /** A partial durable seed keeps only the newest rows, so the next newest page owns the older cursor. */
  let seedCursorUnknown = false;

  function rememberHistory(validatedAt?: number) {
    if (!cacheKey || !cacheCurrent() || !messagesLoaded || !priv.resolvedAuthority() || pub.hasGap() || pub.historyRepairPending() || historyNeedsReset) return;
    const rows = pub.messages(), writeGeneration = operationLane.generation, unchanged = rows === rememberedRows && cursor === rememberedCursor && priv.revertSource() === rememberedRevert;
    if (unchanged && validatedAt === undefined) return;
    // Live and locally sent rows are kept for display only; they never anchor a merge or skip validation.
    const provisional = rows.filter(m => !authorityMessageIDs.has(m.id) || streaming.has(m.id)).map(m => m.id);
    const snapshot = { messages: rows, cursor, complete: !pub.more(), ...(provisional.length ? { provisional } : {}), ...(contactGeneration === undefined ? {} : { generation: contactGeneration }), ...(contactRevision < 0 ? {} : { revision: contactRevision }), revert: priv.revertSource() };
    if (validatedAt !== undefined && isSession && !provisional.length && idleConfirmed && !pub.busy() && (snapshot.complete || cursor) && !historyBoundaryMissing() && rows.every(isSettledHistoryMessage)) {
      historyValidatedAt = validatedAt; historySWR.markFresh(historyValidatedAt);
    }
    const validation = !provisional.length && historyValidatedAt !== undefined ? { generation: writeGeneration, at: historyValidatedAt } : undefined;
    if (unchanged) { historyCache.markValidated(cacheKey, snapshot, validation); return; }
    rememberedRows = rows; rememberedCursor = cursor; rememberedRevert = priv.revertSource();
    void historyCache.write(cacheKey, snapshot, () => cacheCurrent() && chatEpoch() === writeGeneration, validation).catch(() => {});
  }

  const olderCursors = new Set<string>();
  let catchup: { page: ReturnType<typeof messagesFrom>; anchors: Set<string>; visited: Set<string> } | undefined;
  let liveRevision = 0, blockingRevision = 0, activation = 0, streamRevision = 0, tasksDirty = false;
  const streaming = new Map<string, { message: Message; revision: number }>();
  type ChatDomain = 'messages' | 'status' | 'inbox' | 'permissions' | 'forms' | 'goal';
  const pendingRefresh = new Set<ChatDomain>(), liveChatDomains: ChatDomain[] = ['status', 'inbox', 'permissions', 'forms'], allChatDomains: ChatDomain[] = ['messages', ...liveChatDomains];
  let streamDisconnected = false, nativeStreamReady = false, warmOpening = false, startRelayOpening: (() => void) | undefined;
  const seenEvents = new Set<string>(), namelessToolRecoveries = new Set<string>(), inboxTerminals = new Map<string, 'delivered' | 'cancelled'>();
  let latestStatusClock = -1, queueFlight: Promise<boolean> | undefined, recoveryFlight: Promise<boolean> | undefined;
  let reorderingInbox: OperationLane | undefined;

  const laneCurrent = (lane: OperationLane) => alive && !retiredAuthority && lane === operationLane && chatRuntimeReady() && lane.generation === chatEpoch() && sameRuntimeScope(lane.scope, chatRuntimeScope());
  // The lane and its retirement flag are plain variables. Subscribe before they can short-circuit, or a
  // view computed while suspended (e.g. the send button) never hears that the lane was rebuilt.
  const current = () => { priv.laneRevision(); return laneCurrent(operationLane); };
  const authorityRetired = () => {
    priv.laneRevision();
    if (!alive) return false;
    if (retiredAuthority) return !suspendedOperations;
    if (!chatRuntimeReady()) return false;
    return operationLane.generation !== chatEpoch() || !sameRuntimeScope(operationLane.scope, chatRuntimeScope());
  };
  const foreground = () => current() && (pub.active() || pub.syncActive()) && runtimeForeground() && isTopChatOwner();
  const laneForeground = (lane: OperationLane) => laneCurrent(lane) && foreground();
  const localRelaySession = () => isSession && !remote && chatConnection()?.transport === 'relay';
  const firstSendCurrent = () => firstSendLease?.current() === true && runtimeForeground();
  const referenceCurrent = () => current() && chatConnection()?.id === connectionID;
  const subagentPromptAdmission = () => !priv.parentAuthority().parentID ? 'allowed' : dependencies.deviceChatPreferences?.()?.allowPromptingSubagentSessions === true ? 'allowed' : dependencies.deviceChatPreferences?.() == null ? 'subagent-preference-unknown' : 'subagent-prompting-disabled';
  const subagentPromptReadOnly = () => subagentPromptAdmission() !== 'allowed';
  const resolveSendAdmission = (retained = false) => !current() || (!pub.active() && !retained) || !runtimeForeground() ? 'inactive' : !isSession ? 'allowed' : !priv.parentAuthority().fresh ? 'session-authority-unknown' : subagentPromptAdmission();
  const sendAdmission = () => resolveSendAdmission(), canSend = () => sendAdmission() === 'allowed';
  const checkSendAdmission = (retained = false) => { const a = resolveSendAdmission(retained); if (a === 'allowed') return true; pub.error.set(a); return false; };
  const admitNewInput = async (lane = operationLane, retained = false) => { if (isSession && !priv.parentAuthority().fresh) await refreshHistory(() => laneCurrent(lane), lane); return checkSendAdmission(retained); };
  const historyActionStorageKey = chatConnection() ? nativeSessionActionStorageKey(chatConnection(), target) : null;
  const compactJournalKey = historyActionStorageKey ? `nsh:compact:v1:${historyActionStorageKey}` : null;
  const compactAction = createNativeCompactAction({
    sessionID: target.id, directory: target.directory,
    capture: () => { const lane = operationLane; return { current: () => laneForeground(lane), send: lane.request }; },
    changed: (receipt, barrier) => setPub({ compactReceipt: receipt, compactionBarrier: barrier }),
    admitted: item => { if (!inboxTerminals.has(text(item.id)) && !priv.compactionInbox().some(r => r.id === item.id)) priv.compactionInbox.set([...priv.compactionInbox(), item]); },
    journal: {
      key: compactJournalKey ?? undefined,
      read: async () => {
        if (!compactJournalKey) throw new Error('Compaction storage scope unavailable');
        const raw = await inNativeSessionActionStorageLane(compactJournalKey, () => Storage.getItem(compactJournalKey));
        if (!raw || raw === 'null') return null;
        const v = record(JSON.parse(raw));
        if (!['unknown', 'acknowledged'].includes(text(v.status)) || v.inboxID !== undefined && typeof v.inboxID !== 'string') throw new Error('Invalid compaction receipt');
        return { status: v.status as 'unknown' | 'acknowledged', ...(text(v.inboxID) ? { inboxID: text(v.inboxID) } : {}) };
      },
      write: value => compactJournalKey ? Storage.setItem(compactJournalKey, JSON.stringify(value)) : Promise.reject(new Error('Compaction storage scope unavailable')),
    },
  });

  async function compact() {
    const lane = operationLane;
    if (!isSession || !laneForeground(lane) || pub.sending() || historyBusy() || pendingSend() || queueEdit()) return false;
    try {
      const accepted = await compactAction.compact(pub.busy() && dependencies.followUpBehavior?.() !== 'steer' ? 'queue' : 'steer', async () => {
        if (!await admitNewInput(lane) || !laneForeground(lane)) throw new Error('Compaction source changed');
        // A staged tail must be resolved explicitly; compact cannot commit history as a side effect.
        if (await refreshHistory(() => laneForeground(lane), lane)) throw new Error('Restore or commit reverted history before compaction');
      });
      if (accepted && laneForeground(lane)) schedule(['inbox', 'status']);
      return accepted;
    } catch (failure) { if (laneCurrent(lane)) fail(failure); return false; }
  }
  async function reconcileCompaction(lane: OperationLane) {
    const revision = compactAction.revision(), value = record(await lane.request(`/api/sessions/${encodeURIComponent(target.id)}/delivery?${query(target.directory)}`));
    if (typeof value.compactionRunning !== 'boolean' || !Array.isArray(value.data)) throw new Error('Compaction delivery authority is unknown');
    const items = rowsFrom(value).filter(i => i.type === 'compaction'), running = activeFrom(await lane.request('/api/session/active'), target.id);
    if (!laneForeground(lane)) throw new Error('Compaction source changed');
    if (await compactAction.confirmAuthority({ items, running: value.compactionRunning, idle: !running }, revision) && laneForeground(lane)) priv.compactionInbox.set(items);
  }
  async function readInbox(lane: OperationLane) {
    const payload = await lane.request(scoped('inbox'));
    if (laneForeground(lane) && pub.compactReceipt()?.status !== 'pending' && (compactAction.receipt() || compactAction.barrier() || rowsFrom(payload).some(i => i.type === 'compaction'))) await reconcileCompaction(lane);
    return inboxFrom(payload);
  }

  const cloneDocument = (doc: ScopedReferenceDocument): ScopedReferenceDocument => ({ text: doc.text, scope: { ...doc.scope }, references: doc.references.map(r => ({ ...r, ...(r.scope ? { scope: { ...r.scope } } : {}) })) });
  const referenceSnapshot = () => cloneDocument(durable.document());
  const assertRefScope = (refs: ScopedReferenceDocument, check = referenceCurrent) => { if (refs.references.length && !check()) throw new Error('native-reference-scope-changed'); };
  const assertContactFiles = (files: Attachment[], compiled?: CompiledFile[]) => {
    const owner = { hostID: durable.scope.host, target };
    if (!files.every(f => f.kind === 'contact' || isLocalFile(f))) throw new Error('invalid_contact_attachment');
    const uploadedOriginal = files.filter((f): f is Extract<Attachment, { kind: 'contact' }> => f.kind === 'contact');
    const parts = contactSendParts(uploadedOriginal, owner);
    if (compiled) {
      if (compiled.length !== files.length) throw new Error('contact_attachment_snapshot_changed');
      const uploadedCompiled: CompiledFile[] = [];
      for (let i = 0; i < files.length; i++) {
        const orig = files[i]!, comp = compiled[i]!;
        if (orig.kind === 'contact') {
          if (comp.kind !== 'contact' || !sameAttachment(orig, comp)) throw new Error('contact_attachment_snapshot_changed');
          uploadedCompiled.push(comp);
        } else if (comp.kind === 'contact') {
          uploadedCompiled.push(comp);
        } else if (!isLocalFile(comp) || comp.uri !== orig.uri) {
          throw new Error('contact_attachment_snapshot_changed');
        }
      }
      contactSendParts(uploadedCompiled, owner);
    }
    return parts;
  };
  const validatePayloadFiles = (files: Attachment[], compiled?: CompiledSubmission, refs?: ScopedReferenceDocument) => {
    if (isAssistant) {
      if (refs?.references.some(r => r.kind !== 'session') || compiled?.agents?.length || compiled?.skills?.length) throw new Error('Assistant references are not supported by this client');
      assertContactFiles(files, compiled?.files);
    } else { validateSessionDraftFiles(files); if (compiled?.files) validateSessionDraftFiles(compiled.files); }
  };
  function submissionReferences(submission: Submission): ScopedReferenceDocument {
    const doc = submission.references ?? { text: submission.text, references: [], scope: durable.scope };
    if (doc.text !== submission.text || !sameReferenceScope(doc.scope, durable.scope)) throw new Error('native-reference-scope-mismatch');
    validateNativeReferences(doc);
    if (doc.references.some(r => r.scope && !sameReferenceScope(r.scope, durable.scope))) throw new Error('native-reference-scope-mismatch');
    return cloneDocument(doc);
  }
  const setDraftText = (value: string) => current() ? (durable.setDraftText(value), true) : false;
  const insertReference = (candidate: ReferenceCandidate, start?: number, end?: number) => {
    if (!referenceCurrent()) return false;
    if (!isSession && candidate.kind !== 'session') throw new Error('Assistant references are not supported by this client');
    durable.insertReference(candidate, start, end); return true;
  };
  const setReferenceDocument = (next: ScopedReferenceDocument, expected?: ScopedReferenceDocument) => {
    if (!referenceCurrent() || expected && (!sameReferenceScope(expected.scope, durable.scope) || !durable.matchesDocument(expected.text, expected.references))) return false;
    durable.setDocument(next); return true;
  };
  const applyPastedContent = (next: { text: string; references: NativeReference[]; files: Attachment[] }) => {
    if (!referenceCurrent()) return false;
    durable.applyPastedContent(next); return true;
  };

  let assistantRead: { lane: OperationLane; writing: boolean; confirmed?: AssistantReadPosition; failed?: { position: AssistantReadPosition; retryAt: number } } | undefined;
  async function confirmAssistantRead(lane: OperationLane, page: ReturnType<typeof messagesFrom>, bot: Row) {
    if (!pub.active() || !laneForeground(lane) || !dependencies.canMarkAssistantRead?.() || pub.hasGap() || page.generation === undefined || typeof bot.unreadCount !== 'number' || bot.unreadCount <= 0) return;
    const gen = page.generation;
    let tip: AssistantReadPosition, watermark: AssistantReadPosition;
    try { tip = parseAssistantReadPosition(bot.readTip); watermark = parseAssistantReadPosition(bot.readWatermark); } catch { return; }
    if (gen !== tip.generation || gen !== watermark.generation) return;
    const row = page.messages.findLast(m => {
      const raw = m.contextRaw;
      return raw?.assistantID === target.id && raw.status === 'complete' && (raw.role === 'assistant' || raw.role === 'peer')
        && typeof m.ordinal === 'number' && Number.isSafeInteger(m.ordinal) && m.ordinal > 0 && m.content?.some(p => isContactVisiblePart({ type: text(p.type), text: text(p.text) }));
    });
    if (!row || row.ordinal === undefined) return;
    const position = { generation: gen, ordinal: row.ordinal, messageID: row.id };
    if (compareContactMessageKeyset(watermark, position) >= 0 || compareContactMessageKeyset(position, tip) > 0) return;
    if (assistantRead?.lane !== lane) assistantRead = { lane, writing: false };
    const st = assistantRead;
    if (st.writing || st.confirmed?.generation === gen && compareContactMessageKeyset(st.confirmed, position) >= 0 || st.failed?.position.generation === gen && compareContactMessageKeyset(st.failed.position, position) === 0 && Date.now() < st.failed.retryAt) return;
    st.writing = true;
    try {
      const res = parseAssistantReadResponse(await lane.request(assistantPath(target.id, 'contact/read'), 'POST', position));
      if (res.assistantID !== target.id || res.readWatermark.generation !== gen || compareContactMessageKeyset(res.readWatermark, position) < 0) throw new Error('invalid_response');
      st.confirmed = res.readWatermark; st.failed = undefined;
    } catch { st.failed = { position, retryAt: Date.now() + 15_000 }; /* Let the existing foreground snapshot cycle retry without dropping the Host badge. */ }
    finally { st.writing = false; }
  }

  function captureOperation() {
    priv.laneRevision();
    const lane = operationLane, opCurrent = () => { priv.laneRevision(); return laneForeground(lane) && pub.active(); };
    return Object.freeze({ scope: lane.scope, generation: lane.generation, current: opCurrent, request: gatedRequest(opCurrent, 'page_operation_stale', lane.request) });
  }

  let attachmentOperation = 0;
  /** Capture before native presentation. UI also retires its exact picker port on page retirement. */
  function captureAttachment(page?: Readonly<{ scope: RuntimeScope | null; current: () => boolean }>, selection?: { start: number; end: number }, citationOptions?: { includeIconSlot?: boolean }) {
    const lane = operationLane, expectedHost = lane.scope ? Object.freeze({ ...lane.scope }) : null, capturedTarget = Object.freeze({ ...target });
    const revision = durable.revision(), draftRevision = durable.draftRevision(), capturedGeneration = contactGeneration;
    const pageOperation = `attachment_${owner}_${++attachmentOperation}`, authoritative = !isAssistant || messagesResolved() && isNonNegInt(capturedGeneration);
    let checkpoint: number | undefined, adoptionWrite: Promise<void> | undefined, caret: number | undefined, caretRevision: number | undefined, settled = false, truncated = false;
    const valid = (stagedLocal = false) => !settled && (stagedLocal || authoritative) && !!expectedHost && expectedHost.hostID === connectionID && laneForeground(lane) && pub.active() && !subagentPromptReadOnly() && durable.status() === 'ready'
      && target.kind === capturedTarget.kind && target.id === capturedTarget.id && target.directory === capturedTarget.directory
      && (!page || page.current() && sameRuntimeScope(page.scope, expectedHost)) && durable.revision() === revision && durable.draftRevision() === draftRevision
      && (stagedLocal || !isAssistant || messagesResolved() && contactGeneration === capturedGeneration);
    function adopt(value: unknown, restoringRevision?: number) {
      const unpacked = extractPickedAttachmentBatch(value);
      const payload = unpacked.items;
      const stagedLocal = isAssistant && payload !== null && (
        Array.isArray(payload)
          ? payload.length > 0 && payload.every(v => typeof record(v).uri === 'string' && localAttachmentURI(record(v).uri as string))
          : typeof record(payload).uri === 'string' && localAttachmentURI(record(payload).uri as string)
      );
      if (!valid(stagedLocal) || payload === null) return false;
      let files: Attachment[];
      try { files = pickedAttachmentsFrom(payload, { hostID: durable.scope.host, target: capturedTarget, ...(isAssistant && !stagedLocal ? { contactGeneration: capturedGeneration } : {}) }); } catch { return false; }
      if (restoringRevision !== undefined && restoringRevision !== checkpoint) {
        // An ACK/storage interruption may leave this exact descriptor already
        // persisted. Confirm it without appending a second attachment.
        if (!files.every(f => attachments().some(e => sameAttachment(e, f)))) return false;
      } else {
        const { accepted, dropped, truncated: clamped } = clampAttachmentsToLimit(attachments().length, files);
        truncated = unpacked.truncated || clamped;
        if (dropped.length && expectedHost) {
          discardLocalAttachments(dropped, uri => native('runtime.discardStagedAttachment', { uri, expectedHost }));
        }
        if (!accepted.length) return false;
        caret = durable.addPickedAttachments(accepted, selection, citationOptions);
        caretRevision = durable.draftRevision();
      }
      settled = true; adoptionWrite = durable.flush(); void adoptionWrite.catch(() => {}); return true;
    }
    return {
      expectedHost, target: capturedTarget, current: valid, caret: () => caretRevision === durable.draftRevision() ? caret : undefined,
      truncated: () => truncated,
      retire() { settled = true; }, adopt, recover: (value: unknown, savedRevision: number) => adopt(value, savedRevision),
      async commit() { try { await adoptionWrite; } catch { await durable.retry(); } if (durable.status() !== 'ready') throw new Error('attachment_receipt_storage_failed'); },
      async prepare() {
        if (!valid()) throw new Error('attachment_capture_stale');
        checkpoint = await durable.checkpoint();
        if (!valid()) throw new Error('attachment_capture_stale');
        return { contactGeneration: capturedGeneration, draftIdentity: durable.key, draftRevision: checkpoint, pageOperation };
      },
    };
  }

  let goalObservers = 0, goalNotice = 0, goalArmCapture: { submissionID: string; snapshot: GoalArmSnapshot } | undefined;
  const goalTransport = () => createGoalTransport(operationLane.request);
  const goalCore = createGoalController(
    { sessionID: isSession ? target.id : '', directory: target.directory },
    { get: scope => goalTransport().get(scope), command: (scope, cmd) => goalTransport().command(scope, cmd) },
    () => isSession && !!operationLane.scope && (firstSendCurrent() || pub.active() && foreground()) && referenceCurrent(),
    () => priv.goalRevision.set(++goalNotice),
  );
  const goalState = () => { priv.goalRevision(); const s = goalCore.state(); return current() && (pub.sending() || historyBusy()) ? { ...s, busy: true } : s; };
  const projectTasks = createTasksProjection(), tasks = () => priv.taskSnapshot();
  const updateTasks = () => { if (!isSession) return; const next = projectTasks(visibleMessages()) ?? [], prev = tasks(); if (next !== prev && (next.length || prev.length)) priv.taskSnapshot.set(next); };
  async function goalControl(action: 'pause' | 'resume' | 'clear'): Promise<GoalCommandResult> {
    const lane = operationLane;
    if (!pub.active() || !foreground() || !isSession || pub.sending() || historyBusy() || pendingSend() || queueEdit()) return 'blocked';
    if (await send({}, false, action)) return 'acknowledged';
    if (!laneCurrent(lane)) return 'stale';
    dependencies.onGoalError?.(); return 'failed';
  }
  const goal = {
    state: goalState,
    controller: {
      scope: goalCore.scope, refresh: goalCore.refresh, setArmed: goalCore.setArmed, captureArm: goalCore.captureArm, clear: () => goalControl('clear'),
      toggle: () => !goalCore.state().goal || goalCore.state().goal?.status === 'complete' ? Promise.resolve<GoalCommandResult>('blocked') : goalControl(goalCore.state().goal?.status === 'active' ? 'pause' : 'resume'),
    },
    /** Observe once from the primary Chat; no new effect, socket or safety poll. */
    observe() {
      if (!isSession) return () => {};
      if (++goalObservers === 1) void goalCore.refresh();
      let observing = true;
      return () => { if (observing) { observing = false; if (!--goalObservers) goalCore.invalidateRead(); } };
    },
  };
  const refreshGoalIfObserved = () => { if (isSession && goalObservers) { goalCore.invalidateRead(); schedule(['goal']); } };

  const messagesResolved = () => { chatConnection(); return current() && priv.resolvedAuthority(); };
  const streamingMessageIDs = (): ReadonlySet<string> => foreground() ? priv.streamingIDs() : emptyStreamingIDs;
  let retiredAuthority = false, suspendedOperations = false;
  const clearHostAuthority = () => { historyPresentationListener = undefined; messageCommitListeners.clear(); goalCore.retire(); setInt({ parentAuthority: { parentID: null, fresh: false }, taskSnapshot: [] }); };
  const clearRemoteTranscript = () => {
    // A revoked remote lease must not keep serving its transcript from the display seed.
    dropCachedHistory();
    batch(() => { setPub({ messages: [], inbox: [], permissions: [], forms: [], busy: false, retry: null }); setInt({ resolvedAuthority: false, laneRevision: priv.laneRevision() + 1 }); });
  };
  const retireAuthority = (reason: 'suspend' | 'host' = 'host') => {
    if (retiredAuthority) {
      if (reason === 'host' && suspendedOperations) {
        suspendedOperations = false; clearHostAuthority(); resetHistoryAuthority();
        if (remote) clearRemoteTranscript(); else setInt('laneRevision', v => v + 1);
      }
      return;
    }
    const keepDisplayed = reason === 'suspend' && isSession && (pub.historySeedShown() || priv.resolvedAuthority() && !pub.historyRepairPending() && (!pub.more() || visibleMessages().some(isAuthoredUser)));
    retiredAuthority = true; suspendedOperations = reason === 'suspend'; previousHistoryPresentation = undefined;
    // Keep the confirmed footer and mounted transcript across same-Host suspension; writes still require a fresh read.
    if (suspendedOperations) { priv.parentAuthority.set({ parentID: priv.parentAuthority().parentID, fresh: false }); goalCore.cancel(); suspendHistoryAuthority(keepDisplayed); }
    else { clearHostAuthority(); resetHistoryAuthority(); }
    goalArmCapture = undefined; pub.pendingInboxAdmission.set(null);
    if (remote && !suspendedOperations) clearRemoteTranscript();
    else setInt('laneRevision', v => v + 1);
  };
  function rebuildOperationLane() {
    if (!alive || !suspendedOperations || !chatRuntimeReady() || !runtimeForeground() || chatConnection()?.id !== connectionID) return false;
    const next = makeOperationLane();
    if (next.scope && next.scope.hostID !== connectionID) return false;
    batch(() => {
      operationLane.history.historyBusy.set(false); operationLane.history.close();
      operationLane = next; reorderingInbox = undefined; messageScope = makeMessageScope(); retiredAuthority = false; suspendedOperations = false;
      flight = snapshotHistoryFlight = olderFlight = queueFlight = recoveryFlight = undefined; queued = false;
      setPub({ loading: false, olderLoading: false, sending: false, queueBusy: '' }); setInt('laneRevision', v => v + 1);
    });
    return true;
  }
  if (!boundRuntime) { chatAuthorityRetirements.add(retireAuthority); chatOperationResumptions.add(rebuildOperationLane); }

  const fail = (failure: unknown) => { if (current()) pub.error.set(errMsg(failure)); };
  const activityFill = createActivityMaterializer({
    current: () => isSession && foreground(),
    message: msgID => streaming.has(msgID) || priv.streamingIDs().has(msgID) ? undefined : visibleMessages().find(m => m.id === msgID),
    read: async (msgID, expected) => materializedActivityMessage(await operationLane.request(messagePath(msgID)), expected, target.id),
    apply: (full, expected) => {
      if (!foreground() || streaming.has(expected.id)) return false;
      const rows = pub.messages(), index = rows.findIndex(m => m.id === expected.id);
      if (rows[index] !== expected) return false;
      const next = rows.slice(); next[index] = full; pub.messages.set(next); updateTasks(); snapshotCommitted(); rememberHistory(); return true;
    },
    changed: () => untracked(() => setInt('activityRevision', v => v + 1)),
  });
  cancelActivityFill = activityFill.cancel;
  const retryFailedActivity = () => { if (isSession && activityFill.hasFailed()) void activityFill.retryFailed(); };
  const cancelTransientWork = () => { if (!firstSendCurrent()) goalCore.cancel(); activityFill.cancel(); };
  const activityMaterialization = {
    state: (ids: readonly string[]) => { priv.activityRevision(); return activityFill.state(ids); },
    request: activityFill.request, hasFailed: () => { priv.activityRevision(); return activityFill.hasFailed(); }, retryFailed: activityFill.retryFailed,
  };

  let inFlightSessionRecord: { lane: OperationLane; promise: Promise<Row> } | null = null;
  let lastSessionRecord: { lane: OperationLane; at: number; value: Row } | null = null;
  async function readSessionRecord(lane: OperationLane, valid: () => boolean, opts?: { reuseFreshMs?: number }) {
    if (opts?.reuseFreshMs && lastSessionRecord && lastSessionRecord.lane === lane && Date.now() - lastSessionRecord.at <= opts.reuseFreshMs) {
      if (!laneCurrent(lane) || !valid()) throw new Error('Session history source changed');
      return lastSessionRecord.value;
    }
    const pKey = prefetchScopeKey(lane.scope, target);
    if (opts?.reuseFreshMs && pKey) {
      const prefetchedRecord = prefetchedSessionRecords.get(pKey);
      if (prefetchedRecord && Date.now() - prefetchedRecord.at <= opts.reuseFreshMs) {
        if (!laneCurrent(lane) || !valid()) throw new Error('Session history source changed');
        lastSessionRecord = { lane, at: prefetchedRecord.at, value: prefetchedRecord.value };
        return prefetchedRecord.value;
      }
    }
    if (inFlightSessionRecord && inFlightSessionRecord.lane === lane) {
      const session = await inFlightSessionRecord.promise;
      if (!laneCurrent(lane) || !valid()) throw new Error('Session history source changed');
      return session;
    }
    const prefetchFlight = pKey ? prefetchedSessionFlights.get(pKey) : undefined;
    const promise = (async () => {
      const session = prefetchFlight
        ? await prefetchFlight.session
        : record(unwrap(await lane.request(`/api/session/${encodeURIComponent(target.id)}?${query(target.directory)}`)));
      if (!laneCurrent(lane)) throw new Error('Session history source changed');
      if (session.id !== target.id) throw new Error('Invalid session history authority');
      lastSessionRecord = { lane, at: Date.now(), value: session };
      return session;
    })();
    inFlightSessionRecord = { lane, promise };
    try {
      const session = await promise;
      if (!laneCurrent(lane) || !valid()) throw new Error('Session history source changed');
      return session;
    } finally {
      if (inFlightSessionRecord?.promise === promise) inFlightSessionRecord = null;
    }
  }
  async function refreshHistory(valid: () => boolean = current, lane = operationLane, syncDuringEdit = false) {
    if (!isSession) return null;
    const revision = historyRevision, metadataRevision = historyMetadataRevision, titleAtStart = titleEventRevision;
    const session = await readSessionRecord(lane, valid);
    if (session.parentID !== undefined && session.parentID !== null && typeof session.parentID !== 'string') throw new Error('Invalid session parent authority');
    if (titleAtStart === titleEventRevision) { const time = record(session.time); adoptTitle(session.title, time.updated ?? time.created); }
    const parentID = typeof session.parentID === 'string' && session.parentID ? session.parentID : null, prevParent = priv.parentAuthority();
    if (!prevParent.fresh || prevParent.parentID !== parentID) priv.parentAuthority.set({ parentID, fresh: true });
    const value = session.revert ? nativeRevertFrom(session.revert) : null, canSync = !pub.committingEdit() || syncDuringEdit;
    if (revision === historyRevision && canSync) { setRevert(value); if (metadataRevision === historyMetadataRevision) historyMetadataSWR.markFresh(); }
    return canSync ? revert() : value;
  }

  const historyActionSnapshot = (): NativeSessionHistorySnapshot => ({
    messages: pub.messages(), revert: revert(), more: pub.more(), cursor, revision: historyRevision,
    ready: messagesLoaded && priv.resolvedAuthority() && !pub.hasGap() && !pub.historyRepairPending() && !pub.messageReadError() && !pub.historyError() && pub.messages().every(m => authorityMessageIDs.has(m.id)),
  });
  async function prepareHistoryAction(valid: () => boolean) {
    const lane = operationLane;
    await load(false, ['messages'], lane);
    if (!laneForeground(lane) || !valid()) throw new Error('Session history source changed');
    // load preserves display on failure; a mutation additionally requires a fresh successful marker read.
    await refreshHistory(valid, lane);
    if (pub.historyError()) {
      // An explicit slash retry owns retrying the failed opaque page. Do not
      // require a separate scroll gesture or drop the pages already adopted.
      if (pub.more() && cursor) await loadOlder(false, lane); else if (!pub.more()) pub.historyError.set('');
      if (!laneForeground(lane) || !valid()) throw new Error('Session history source changed');
    }
    if (!historyActionSnapshot().ready) throw new Error('Session history authority is unknown');
  }

  function resetHistoryForRevert(opts: { repairPending: boolean; bumpGen: boolean; clearStream?: boolean; trimIndex?: number }) {
    dropCachedHistory();
    batch(() => {
      if (historyPresentationListener) presentHistory('reset', { revert: null, ...(opts.clearStream ? { hasGap: false } : {}), resolved: false, repairPending: opts.repairPending, historyGeneration: pub.historyGeneration() + (opts.bumpGen ? 1 : 0) });
      if (opts.bumpGen) resetHistoryAuthority();
      if (opts.clearStream) { streaming.clear(); catchup = undefined; pub.hasGap.set(false); }
      if (opts.trimIndex !== undefined && opts.trimIndex >= 0) {
        const rows = pub.messages(); rows.slice(opts.trimIndex).forEach(m => committedHiddenIDs.add(m.id)); pub.messages.set(rows.slice(0, opts.trimIndex));
        authorityMessageIDs = new Set(pub.messages().filter(m => authorityMessageIDs.has(m.id)).map(m => m.id));
      } else { historyNeedsReset = true; pub.historyRepairPending.set(true); if (opts.clearStream) authorityMessageIDs = new Set(pub.messages().filter(m => authorityMessageIDs.has(m.id)).map(m => m.id)); }
      historyRevision++; priv.revertSource.set(null); updateTasks();
    });
    snapshotCommitted();
  }
  function trimCommitted(boundary: string) {
    if (committedHiddenIDs.has(boundary)) return;
    committedHiddenIDs.add(boundary);
    const index = pub.messages().findIndex(m => m.id === boundary);
    resetHistoryForRevert({ repairPending: pub.historyRepairPending() || index < 0, bumpGen: true, clearStream: true, trimIndex: index });
  }
  const recordHistoryReadFailure = (msg: string, older = false) => batch(() => {
    if (historyPresentationListener) presentHistory('failure', { readError: msg, ...(older ? { historyError: msg } : {}) });
    setPub({ messageReadError: msg, ...(older ? { historyError: msg } : {}) });
  });

  function commitHistoryPage(page: ReturnType<typeof messagesFrom>, opts: { older: boolean; reset: boolean; replacing: boolean; streamAtStart: number; historyReadFailed?: boolean; afterCommit?: () => void; laneForInitial?: OperationLane }) {
    const { older, reset, replacing, streamAtStart, historyReadFailed = false } = opts;
    const previous = pub.messages(), coverage = new Set(reset || replacing || !messagesLoaded || !older && page.complete ? [] : authorityMessageIDs);
    page.messages.forEach(m => coverage.add(m.id));
    batch(() => {
      // Preparing rows only reconciles the existing stream overlay; signals are still unchanged.
      if (reset || replacing) { streaming.clear(); if (replacing) catchup = undefined; }
      const rows = mergePageRows(previous, page, reset, replacing, older, streamAtStart);
      const ownsCursor = older || !messagesLoaded || !previous.length || reset || page.complete || seedCursorUnknown || replacing;
      if (historyPresentationListener) presentHistory(historyReadFailed ? 'failure' : 'successful-history', {
        rows, more: ownsCursor ? !page.complete : pub.more(), hasGap: reset || page.complete || !older ? false : pub.hasGap(),
        repairPending: replacing ? false : pub.historyRepairPending(), resolved: true, readError: '',
        historyError: older ? '' : pub.historyError(), historyGeneration: pub.historyGeneration() + (reset ? 1 : 0),
      });
      if (reset) { resetHistoryAuthority(); streaming.clear(); }
      const pendingID = text(pub.pendingInboxAdmission()?.id);
      if (!older && !reset && !replacing && (pendingID || dependencies.beforeInboxDelivery && pub.inbox().length)) {
        const queuedIDs = new Set(pub.inbox().map(i => text(i.id))); if (pendingID) queuedIDs.add(pendingID);
        for (const m of page.messages) if (m.role === 'user' && queuedIDs.has(m.id) && !authorityMessageIDs.has(m.id)) terminalInbox(m.id, 'delivered');
      }
      if (rows !== previous) pub.messages.set(rows);
      if (replacing) { historyNeedsReset = false; pub.historyRepairPending.set(false); }
      if (reset || replacing || !older && (!messagesLoaded || !previous.length || page.complete)) olderCursors.clear();
      else if (older && cursor) olderCursors.add(cursor);
      if (ownsCursor) { cursor = page.cursor; pub.more.set(!page.complete); }
      messagesLoaded = true;
      if (!older) { seedProvisionalIDs.clear(); seedCursorUnknown = false; }
      authorityMessageIDs = new Set(pub.messages().filter(m => coverage.has(m.id)).map(m => m.id));
      if (reset || page.complete || !older) pub.hasGap.set(false);
      priv.resolvedAuthority.set(true); setPub({ messageReadError: '', ...(older ? { historyError: '' } : {}) });
      if (opts.laneForInitial) updateInitialHistory(opts.laneForInitial);
      updateTasks();
    });
    opts.afterCommit?.(); snapshotCommitted();
  }

  async function repairCommittedHistory(lane = operationLane) {
    if (!historyNeedsReset) return;
    const fg = () => laneForeground(lane), revision = historyRevision;
    let page: ReturnType<typeof messagesFrom>;
    try { page = messagesFrom(await lane.request(`${scoped('message')}&limit=20&order=desc`), false); }
    catch (failure) { if (fg() && revision === historyRevision) recordHistoryReadFailure(errMsg(failure)); throw failure; }
    if (!fg() || revision !== historyRevision) throw new Error('Session history source changed');
    commitHistoryPage(page, { older: false, reset: false, replacing: true, streamAtStart: streamRevision });
    rememberHistory();
  }

  const assertFg = (fg: () => boolean) => { if (!fg()) throw new Error('Session history source changed'); };
  async function commitRevertAndRepair(lane: OperationLane, fg: () => boolean, boundaryID: string, onFailure: () => Promise<void>, onCommitted?: () => void) {
    try { await lane.request(scoped('revert/commit'), 'POST'); }
    catch (failure) { if (fg()) { try { await onFailure(); } catch { /* Retain authoritative state and original write failure. */ } } throw failure; }
    assertFg(fg); onCommitted?.(); trimCommitted(boundaryID);
  }
  async function commitStagedRevertBeforeSend(lane: OperationLane, fg = () => laneForeground(lane)) {
    if (!isSession) return;
    const marker = await refreshHistory(fg, lane); assertFg(fg);
    // A lost response may already have committed. Only fresh authority can clear it.
    if (marker) await commitRevertAndRepair(lane, fg, marker.messageID, async () => { await refreshHistory(fg, lane); await repairCommittedHistory(lane); });
    await repairCommittedHistory(lane);
  }
  async function commitStagedEditBeforeSend(messageID: string, lane: OperationLane, fg = () => laneForeground(lane)) {
    if (!isSession) return;
    const session = await readSessionRecord(lane, fg), previousRevert = session.revert ? nativeRevertFrom(session.revert) : null;
    if (previousRevert?.files?.length) throw new Error('The selected user message is unavailable');
    if (pub.busy()) {
      await lane.request(scoped('interrupt'), 'POST', { resume: false }); assertFg(fg);
      await lane.request(`/api/experimental/session/${encodeURIComponent(target.id)}/wait?${query(target.directory)}`, 'POST'); assertFg(fg);
    }
    const staged = nativeRevertFrom(await lane.request(scoped('revert/stage'), 'POST', { messageID, files: false })); assertFg(fg);
    if (staged.messageID !== messageID) throw new Error('Invalid revert acknowledgement');
    await commitRevertAndRepair(lane, fg, messageID, async () => {
      try {
        if (previousRevert) { const restored = nativeRevertFrom(await lane.request(scoped('revert/stage'), 'POST', { messageID: previousRevert.messageID, files: Boolean(previousRevert.files?.length) })); if (fg()) setRevert(restored); }
        else { await lane.request(scoped('revert'), 'DELETE'); if (fg() && priv.revertSource()) setRevert(null); }
      } catch { await refreshHistory(fg, lane, true); await repairCommittedHistory(lane); }
    }, () => pub.stagedEdit.set(null));
    await repairCommittedHistory(lane);
  }

  function publishStream() {
    if (!foreground()) return;
    // Token batches only replace touched rows; unchanged history keeps its identity.
    const replacements = new Map([...streaming].map(([k, e]) => [k, e.message])), previous = pub.messages(), committed: Message[] = [];
    const next = previous.map(m => { const v = replacements.get(m.id); replacements.delete(m.id); if (v && v !== m) committed.push(v); return v ?? m; });
    const added = pub.hasGap() ? [] : [...replacements.values()], rows = added.length ? [...next, ...added] : next;
    committed.push(...added);
    if (rows.length !== previous.length || rows.some((m, i) => m !== previous[i])) batch(() => {
      if (historyPresentationListener && rows.length !== previous.length && priv.revertSource()) presentHistory('presentation', { rows });
      pub.messages.set(rows);
    });
    if (tasksDirty) { tasksDirty = false; updateTasks(); }
    if (committed.length) emitMessageCommit({ kind: 'patch', messages: committed });
  }
  const bufferStream = (message: Message) => { streaming.set(message.id, { message, revision: ++streamRevision }); if (!deltaTimer.active()) deltaTimer.schedule(publishStream, 32); };

  const checkpointPart = (m: Message) => m.role === 'compaction' || m.projectionInfo?.clientRole === 'compaction' ? getSessionCompactionCard(m.content) ?? getSessionCompactionCard(m.cards) : undefined;
  function projectCompactionEvent(event: RuntimeEvent) {
    const { type, body } = event, inputID = text(body.inputID), starting = type === 'session.compaction.started', failed = type === 'session.compaction.failed', ended = type === 'session.compaction.ended';
    // Older gateways replaced the upstream event ID. The scheduled history read supplies the real checkpoint.
    if (starting && !inputID && event.id && /^evt_\d+_[0-9a-f]{8}$/.test(event.id)) return;
    const last = pub.messages().at(-1), resolved = (m: Message | undefined) => m && (streaming.get(m.id)?.message ?? m);
    let previous = resolved(last);
    if (!starting && previous && !checkpointPart(previous)) previous = resolved(pub.messages().findLast(m => inputID ? m.id === inputID : !!checkpointPart(m)));
    const curr = previous && checkpointPart(previous), running = curr?.status === 'running' && (!inputID || inputID === previous?.id);
    const checkpointID = starting ? inputID || messageIDFromEventID(event.id) : inputID || (running ? previous?.id : undefined);
    if (!checkpointID || committedHiddenIDs.has(checkpointID) || !starting && curr?.status === 'running' && !running) return;
    if (starting || failed && !running ? streaming.has(checkpointID) || pub.messages().some(m => m.id === checkpointID) : !running) return;
    if (!starting && !failed && !ended && (type !== 'session.compaction.delta' || !text(body.text))) return;
    const prior = !starting && running ? curr : undefined;
    const summary = starting || failed ? undefined : ended ? (typeof body.text === 'string' ? body.text : prior?.summary) : text(prior?.summary) + text(body.text);
    const message = messageFrom({ type: 'compaction', id: checkpointID, sessionID: target.id, status: failed ? 'failed' : ended ? 'completed' : 'running', reason: body.reason ?? prior?.reason, time: { created: prior ? previous?.time?.created ?? event.created : event.created, ...(failed || ended ? { completed: event.created } : {}) }, summary, recent: typeof body.recent === 'string' ? body.recent : prior?.recent, ...(failed ? { error: body.error } : {}) });
    if (message) { bufferStream(message); if (starting || failed || ended) publishStream(); }
  }

  function projectShellEvent(event: RuntimeEvent) {
    const starting = event.type === 'session.shell.started', ended = event.type === 'session.shell.ended';
    if (!starting && !ended) return;
    const shell = record(event.body.shell), shellID = text(shell.id);
    if (!shellID) return;
    const isMatch = (m: Message) => m.projectionInfo?.nativeType === 'shell' && text(m.projectionInfo.shellID) === shellID;
    const existing = [...streaming.values()].map(e => e.message).find(isMatch) ?? pub.messages().findLast(isMatch);
    const id = existing?.id ?? (starting ? messageIDFromEventID(event.id) : undefined);
    if (!id || committedHiddenIDs.has(id)) return;
    if (starting && existing) return;
    const created = existing?.time?.created ?? event.created;
    const message = messageFrom({
      id,
      type: 'shell',
      sessionID: target.id,
      shellID,
      command: text(shell.command) || existing?.projectionInfo?.command,
      status: text(shell.status) || (starting ? 'running' : 'exited'),
      ...shake({ exit: shell.exit, output: event.body.output !== undefined ? event.body.output : existing?.projectionInfo?.output }),
      time: shake({ created, completed: ended ? event.created : undefined }),
    });
    if (message) {
      invalidateHistoryValidation();
      bufferStream(message);
      publishStream();
    }
  }

  const messageShellID = (message: Message) => message.projectionInfo?.nativeType === 'shell' ? text(message.projectionInfo.shellID) : '';

  function prepareMessages(next: Message[], streamAtStart: number, retainLive = true) {
    const dropped = new Map<string, Message>();
    const streamingShellKeys = new Map<string, string>();
    for (const [key, entry] of streaming) {
      const sid = messageShellID(entry.message);
      if (sid) streamingShellKeys.set(sid, key);
    }
    for (const message of next) {
      let overlayKey = message.id;
      let overlay = streaming.get(overlayKey);
      if (!overlay) {
        const sid = messageShellID(message);
        const matchedKey = sid ? streamingShellKeys.get(sid) : undefined;
        if (matchedKey) {
          overlayKey = matchedKey;
          overlay = streaming.get(matchedKey);
        }
      }
      if (!overlay) continue;
      if (overlay.revision > streamAtStart && overlay.message.role !== 'user') {
        if (isSession) { const merged = reconcileStreamOverlay(message, overlay.message); if (merged !== overlay.message) streaming.set(overlayKey, { message: merged, revision: overlay.revision }); }
        continue;
      }
      if (message.projectionInfo?.nativeType === 'shell' && message.projectionInfo.status === 'running' && overlay.message.projectionInfo?.nativeType === 'shell' && overlay.message.projectionInfo.status !== 'running') {
        if (overlayKey !== message.id) {
          streaming.delete(overlayKey);
          streaming.set(message.id, { ...overlay, message: { ...overlay.message, id: message.id } });
          const sid = messageShellID(message);
          if (sid) streamingShellKeys.set(sid, message.id);
        }
        continue;
      }
      const incoming = checkpointPart(message), live = incoming?.status === 'running' ? checkpointPart(overlay.message) : undefined;
      // A running history snapshot may not contain the already streamed summary or terminal event.
      if (incoming && live && (live.status !== 'running' || text(live.summary).length > text(incoming.summary).length && text(live.summary).startsWith(text(incoming.summary)))) continue;
      dropped.set(message.id, overlay.message); streaming.delete(overlayKey);
      const sid = messageShellID(overlay.message);
      if (sid && streamingShellKeys.get(sid) === overlayKey) streamingShellKeys.delete(sid);
    }
    const previous = pub.messages(), shown = retainLive ? new Map(previous.map(m => [m.id, m])) : undefined;
    const adopted = shown ? next.map(m => retainStreamedBody(dropped.get(m.id) ?? shown.get(m.id), m)) : next;
    return stableHistoryMessages(previous, mergeMessages(adopted, [...streaming.values()].map(e => e.message)));
  }

  function schedule(changed: ChatDomain[] = allChatDomains) {
    if (changed.includes('messages')) invalidateSessionValidation();
    changed.forEach(d => pendingRefresh.add(d));
    if (!foreground() || refreshTimer.active() || isSession && !nativeStreamReady) return;
    refreshTimer.schedule(() => { if (!foreground() || isSession && !nativeStreamReady) return; const sel = [...pendingRefresh]; pendingRefresh.clear(); void load(false, sel); }, 120);
  }

  /** While older history remains, display starts at an authored user. An older page then adds whole turns above
   *  instead of growing the top turn's row from its top, which the native List shows as a jump. */
  const presentedMessages = () => { const rows = visibleMessages(); if (!isSession || !pub.more()) return rows; const start = rows.findIndex(isAuthoredUser); return start > 0 ? rows.slice(start) : rows; };
  const initialHistoryPending = () => fillInitialContext && current() && !pub.messageReadError() && !pub.historyError() && (!messagesResolved() || pub.more() && priv.initialHistoryReadyGeneration() !== pub.historyGeneration());
  /**
   * A window that already starts at an authored user (or has no older history) can be shown while the opening fill
   * keeps paging above it, because an older page then adds whole turns above the reader instead of growing the newest
   * turn from its top. Holding the whole transcript back until the fill finishes is what made a reopen wait on a
   * spinner even though the rows were already there. A window without an authored user still waits, and so does a
   * pending revert repair.
   */
  const historyDisplayable = () => pub.historySeedShown() || messagesResolved() && !pub.historyRepairPending() && (!pub.more() || visibleMessages().some(isAuthoredUser));
  const maxInitialFillRequests = () => {
    if (remote) return 1;
    const transport = chatConnection()?.transport;
    return transport === 'relay' || transport === 'ssh' ? 1 : 3;
  };
  const finishInitialHistory = () => { initialHistoryTimer.clear(); priv.initialHistoryReadyGeneration.set(pub.historyGeneration()); };
  function updateInitialHistory(lane: OperationLane) {
    const gen = pub.historyGeneration();
    if (!fillInitialContext || priv.initialHistoryReadyGeneration() === gen || pub.historyError()) return;
    if (!pub.more()) { finishInitialHistory(); return; }
    const fill = initialFill?.generation === gen ? initialFill : (initialFill = { generation: gen, requests: 0, hasAuthoredUser: false }), rows = presentedMessages();
    fill.hasAuthoredUser = rows.some(row => isAuthoredUser(row) && authorityMessageIDs.has(row.id));
    if (!fill.hasAuthoredUser) { initialHistoryTimer.clear(); return; }
    if (fill.requests >= maxInitialFillRequests() || hasEnoughInitialContext(rows, { minHeight: 560 })) { finishInitialHistory(); return; }
    if (initialHistoryTimer.active() || !laneForeground(lane)) return;
    const started = activation;
    initialHistoryTimer.schedule(() => { if (started === activation && gen === pub.historyGeneration() && laneCurrent(lane)) finishInitialHistory(); }, 1200);
  }
  const canFillInitialHistory = (fill: InitialHistoryFill, lane: OperationLane) =>
    fillInitialContext && laneForeground(lane) && pub.active() && fill.generation === pub.historyGeneration() && fill.generation !== priv.initialHistoryReadyGeneration()
    && messagesResolved() && !pub.hasGap() && !pub.historyRepairPending() && !pub.messageReadError() && !pub.historyError() && pub.more() && !!cursor && (!fill.hasAuthoredUser || fill.requests < maxInitialFillRequests());
  const loadInitialHistory = (lane: OperationLane) => { if (!olderFlight && initialFill && canFillInitialHistory(initialFill, lane)) void loadOlderPages(true, lane, initialFill); };
  const loadOlder = (automatic = false, lane = operationLane) => loadOlderPages(automatic, lane);

  async function loadOlderPages(automatic: boolean, lane: OperationLane, opening?: InitialHistoryFill): Promise<void> {
    const fg = () => laneForeground(lane), curr = () => laneCurrent(lane);
    if (!fg() || !cursor || automatic && pub.historyError()) return;
    if (olderFlight) return olderFlight;
    const activeAtStart = activation, valid = () => fg() && activeAtStart === activation;
    batch(() => { if (historyPresentationListener && pub.historyError()) presentHistory('presentation', { historyError: '' }); setPub({ olderLoading: true, historyError: '' }); });
    const work = Promise.resolve().then(async () => {
      // Serialize history writes without putting a cursor read behind forms, inbox or permissions.
      if (snapshotHistoryFlight) await snapshotHistoryFlight;
      if (opening) {
        // Searching for the first authored turn can outlast the context fill requests used for a short window.
        while (valid() && canFillInitialHistory(opening, lane)) {
          const at = cursor; await loadSnapshot(true, ['messages'], lane, false, opening);
          if (cursor === at) { if (valid() && opening.generation === pub.historyGeneration() && opening.hasAuthoredUser && opening.requests >= maxInitialFillRequests()) finishInitialHistory(); break; }
        }
        return;
      }
      // A page inside a hidden partial turn reveals nothing, so keep paging until a whole turn appears above.
      const head = () => presentedMessages()[0]?.id, before = head();
      for (let pages = 0; pages < 50 && valid() && cursor; pages++) {
        const at = cursor; await loadSnapshot(true, ['messages'], lane);
        if (!valid() || cursor === at || !pub.more() || head() !== before || visibleMessages().findIndex(isAuthoredUser) <= 0) break;
      }
    });
    olderFlight = work;
    try { await work; }
    finally {
      if (olderFlight === work) olderFlight = undefined;
      if (curr()) pub.olderLoading.set(false);
      if (curr() && queued && !flight) { queued = false; schedule([]); }
      if (valid() && !opening && !automatic) loadInitialHistory(lane);
    }
  }
  const load = (older = false, selected: ChatDomain[] = allChatDomains, lane = operationLane): Promise<void> => older ? loadOlder(false, lane) : loadSnapshot(false, selected, lane);

  async function bridgeHistoryGap(page: ReturnType<typeof messagesFrom>, lane: OperationLane, valid: () => boolean, historyAtStart: number) {
    const known = catchup?.anchors ?? authorityMessageIDs, freshIDs = new Set(page.messages.map(m => m.id));
    let boundary = page, overlap = page.messages.some(m => known.has(m.id)), visited = new Set<string>();
    if (!overlap && catchup && catchup.page.generation === page.generation && catchup.page.messages.some(m => freshIDs.has(m.id))) {
      boundary = catchup.page; visited = new Set(catchup.visited);
      page = { ...page, messages: mergeHistoryMessages(catchup.page.messages, page.messages), cursor: catchup.page.cursor, complete: catchup.page.complete };
      overlap = page.messages.some(m => known.has(m.id));
    }
    for (let count = 0; !overlap && !boundary.complete && boundary.cursor && count < 5; count++) {
      if (visited.has(boundary.cursor)) throw new Error('History cursor did not advance');
      visited.add(boundary.cursor);
      const before = boundary.cursor;
      boundary = messagesFrom(await lane.request(historyPagePath(isAssistant ? 30 : 20, boundary.cursor)), isAssistant);
      if (!valid()) return 'abort' as const;
      if (historyAtStart !== historyRevision || boundary.generation !== page.generation) { catchup = undefined; queued = true; pendingRefresh.add('messages'); return 'abort' as const; }
      if (!boundary.complete && boundary.cursor === before) throw new Error('History cursor did not advance');
      overlap = boundary.messages.some(m => known.has(m.id));
      page = { ...page, messages: mergeHistoryMessages(boundary.messages, page.messages), cursor: boundary.cursor, complete: boundary.complete };
    }
    if (!overlap && !boundary.complete) { catchup = { page, anchors: known, visited }; batch(() => { if (historyPresentationListener) presentHistory('presentation', { hasGap: true }); pub.hasGap.set(true); }); return 'abort' as const; }
    return page;
  }

  function mergePageRows(previous: Message[], page: ReturnType<typeof messagesFrom>, reset: boolean, replacing: boolean, older: boolean, streamAtStart: number) {
    if (replacing || !messagesLoaded || reset || !older && page.complete) return prepareMessages(page.messages, streamAtStart, !reset && !replacing);
    if (older) return prepareMessages(mergeHistoryMessages(previous, page.messages, true), streamAtStart);
    const pageIDs = new Set(page.messages.map(m => m.id));
    if (isAssistant && page.messages.length) {
      const first = page.messages[0]!;
      return prepareMessages([...previous.filter(m => authorityMessageIDs.has(m.id) && !pageIDs.has(m.id) && ((m.ordinal ?? 0) < (first.ordinal ?? 0) || m.ordinal === first.ordinal && m.id < first.id)), ...page.messages], streamAtStart);
    }
    const pageShellIDs = new Map<string, string>();
    for (const m of page.messages) { const sid = messageShellID(m); if (sid) pageShellIDs.set(sid, m.id); }
    const base = previous.filter(m => {
      if (seedProvisionalIDs.has(m.id) && !pageIDs.has(m.id)) return false;
      if (!authorityMessageIDs.has(m.id)) {
        const sid = messageShellID(m);
        if (sid && pageShellIDs.has(sid) && pageShellIDs.get(sid) !== m.id) return false;
      }
      return true;
    });
    const known = new Set(base.map(m => m.id)), first = page.messages.find(m => known.has(m.id)), boundary = first ? base.findIndex(m => m.id === first.id) : -1;
    return prepareMessages(boundary >= 0 ? [...base.slice(0, boundary), ...page.messages] : mergeMessages(base, page.messages), streamAtStart);
  }

  async function loadSnapshot(older = false, selected: ChatDomain[] = allChatDomains, lane = operationLane, passive = false, opening?: InitialHistoryFill): Promise<void> {
    const request = lane.request, curr = () => laneCurrent(lane);
    if (!curr() || older && !cursor) return;
    if (!older && (flight || olderFlight)) {
      const remaining = passive && flight && flightActivation === activation ? selected.filter(d => !flightDomains.includes(d)) : selected;
      if (remaining.length) { queued = true; remaining.forEach(d => pendingRefresh.add(d)); }
      return flight ?? olderFlight;
    }
    const activeAtStart = activation, valid = () => curr() && activeAtStart === activation;
    const statusAtStart = liveRevision, blockingAtStart = blockingRevision, streamAtStart = streamRevision, errorAtStart = pub.error();
    const reuseHistory = !older && passive && historySWR.isFresh();
    if (!older) pub.loading.set(!messagesLoaded && pub.messages().length === 0);
    const errors: unknown[] = [], apply = async (work: () => Promise<void>) => { try { await work(); } catch (f) { errors.push(f); } };
    let historyReadFailed = false, adoptedMessages = false, assistantReadPage: ReturnType<typeof messagesFrom> | undefined, assistantReadSnapshot: Row | undefined;
    let historyFailure: unknown;
    let historyValidation: { revision: number; at: number } | undefined;

    const sessionStatusRead = !older && isSession && selected.includes('status') ? apply(async () => {
      try {
        const peer = peerWork && untracked(peerWork);
        const active = remote ? peer?.readActive(request) : lane.scope && boundRuntime?.readChatActive?.(lane.scope);
        const value = active ? (await active).has(target.id) : activeFrom(await request('/api/session/active'), target.id);
        if (valid() && statusAtStart === liveRevision) { idleConfirmed = !value; pub.busy.set(value); if (!value) pub.retry.set(null); else if (cacheKey) invalidateHistoryValidation(); }
      } catch (failure) { if (valid() && statusAtStart === liveRevision) { idleConfirmed = false; if (cacheKey) invalidateHistoryValidation(); } throw failure; }
    }) : Promise.resolve();

    const historyRead = !older && isSession && (selected.includes('messages') || selected.includes('status'))
      && (!passive || !nativeStreamReady || streamDisconnected || !priv.parentAuthority().fresh || !historyMetadataSWR.isFresh())
      ? apply(async () => {
        try { await refreshHistory(valid, lane); }
        catch (failure) { historyReadFailed = true; historyFailure = failure; if (valid()) { invalidateHistoryMetadata(); if (historyPresentationListener) batch(() => presentHistory('failure')); } throw failure; }
      }) : Promise.resolve();

    const messageRead = selected.includes('messages') ? apply(async () => {
      try {
        // A long tool-only tail hides the latest turn: widen the automatic search pages (40, 80, 100)
        // so the opening fill costs a few round trips instead of one per 20 rows. Remote sessions start
        // at 40 and step by 100 because compact projection keeps payload small while each Relay RTT is costly.
        const coldInitialLimit = remote ? 40 : 20;
        const pageLimit = isAssistant ? 30 : opening ? (remote ? 100 : ([40, 80][opening.requests] ?? 100)) : coldInitialLimit;
        const path = historyPagePath(pageLimit, older ? cursor : null), initialGeneration = pub.historyGeneration();
        // Make metadata and first-page message reads concurrent on cold open, joining any
        // matching in-flight hover prefetch for the same host scope to avoid duplicate HTTP.
        const pKey = !older && !messagesLoaded && !reuseHistory && pageLimit === coldInitialLimit ? prefetchScopeKey(lane.scope, target) : null;
        const prefetchFlight = pKey ? prefetchedSessionFlights.get(pKey) : undefined;
        const initialPage = !older && !messagesLoaded && !reuseHistory
          ? (prefetchFlight ? prefetchFlight.messages : request(path)).then(v => ({ ok: true as const, value: v }), f => ({ ok: false as const, failure: f }))
          : undefined;
        await historyRead;
        if (reuseHistory) await sessionStatusRead;
        if (!valid()) return;
        if (reuseHistory && !historyReadFailed && idleConfirmed && historySWR.isFresh()) {
          if (!priv.resolvedAuthority()) batch(() => { if (historyPresentationListener) presentHistory('successful-history', { resolved: true }); priv.resolvedAuthority.set(true); updateInitialHistory(lane); updateTasks(); adoptedMessages = true; });
          return;
        }
        if (!older) invalidateSessionValidation();
        const validationAtStart = historyValidationRevision, historyAtStart = historyRevision;
        const prefetched = initialPage && initialGeneration === pub.historyGeneration() ? await initialPage : undefined;
        if (prefetched && !prefetched.ok) throw prefetched.failure;
        if (opening) { if (!valid() || !canFillInitialHistory(opening, lane)) return; opening.requests++; }
        let page = messagesFrom(prefetched ? prefetched.value : await request(path), isAssistant, pageLimit);
        if (!valid()) return;
        if (historyAtStart !== historyRevision) { queued = true; pendingRefresh.add('messages'); return; }
        if (page.generation !== undefined && contactGeneration !== undefined && page.generation < contactGeneration) return;
        if (page.generation === contactGeneration && page.revision !== undefined && page.revision < contactRevision) return;
        const reset = page.generation !== undefined && contactGeneration !== undefined && page.generation > contactGeneration;
        if (older && !reset && !page.complete && page.cursor && (page.cursor === cursor || olderCursors.has(page.cursor))) throw new Error('History cursor did not advance');
        if (reset || historyNeedsReset) catchup = undefined;
        // Bridge a sliding tail to the loaded window before presenting it as contiguous.
        if (!older && !reset && messagesLoaded && pub.messages().length && !page.complete) {
          const bridged = await bridgeHistoryGap(page, lane, valid, historyAtStart);
          if (bridged === 'abort') return;
          page = bridged;
        }
        if (!older) catchup = undefined;
        const afterCommit = older ? await dependencies.beforeOlderHistoryCommit?.() : undefined;
        if (!valid()) return;
        if (historyAtStart !== historyRevision) { queued = true; pendingRefresh.add('messages'); return; }
        contactGeneration = page.generation; contactRevision = page.revision ?? contactRevision;
        commitHistoryPage(page, { older, reset, replacing: historyNeedsReset, streamAtStart, historyReadFailed, afterCommit: afterCommit || undefined, laneForInitial: lane });
        adoptedMessages = true;
        if (!older && isAssistant) assistantReadPage = page;
        if (!historyReadFailed) { rememberHistory(); if (!older) historyValidation = { revision: validationAtStart, at: Date.now() }; }
      } catch (failure) {
        if (!passive) historyFailure = failure;
        if (valid()) { const msg = errMsg(failure); batch(() => { recordHistoryReadFailure(msg, older); if (initialFill?.generation === pub.historyGeneration() && initialFill.hasAuthoredUser) finishInitialHistory(); }); snapshotCommitted(msg); }
        throw failure;
      }
    }) : historyRead;

    if (older) { await messageRead; return; }
    snapshotHistoryFlight = messageRead;
    void messageRead.then(() => { if (snapshotHistoryFlight === messageRead) snapshotHistoryFlight = undefined; if (adoptedMessages && valid()) loadInitialHistory(lane); });
    const blockingRead = (domain: 'inbox' | 'permissions' | 'forms', fetchRows: () => Promise<Row[]>) =>
      selected.includes(domain) ? [apply(async () => { const value = await fetchRows(); if (valid() && blockingAtStart === blockingRevision && !(domain === 'inbox' && reorderingInbox)) pub[domain].set(value); })] : [];
    const work = (async () => {
      await Promise.all([
        ...(selected.includes('goal') && goalObservers ? [goalCore.refresh()] : []), messageRead, sessionStatusRead, historyRead,
        ...(isAssistant && selected.includes('status') ? [apply(async () => {
          const queueEpoch = assistantQueueEpoch, queueGeneration = pub.historyGeneration(), value = record(await request('/api/yuri/assistants/snapshot'));
          assertCompleteList(value, 'assistants', () => true, 'Invalid assistants snapshot');
          const bot = list(value.assistants).find(i => i.id === target.id);
          if (!bot) throw new Error('Assistant unavailable');
          if (valid() && statusAtStart === liveRevision) pub.busy.set(bot.working === true || !!bot.activeContactTurn);
          if (!assistantQueue || !valid() || !foreground() || queueEpoch !== assistantQueueEpoch) return;
          if (queueGeneration !== pub.historyGeneration()) { schedule(['status']); return; }
          if (isNonNegInt(value.revision)) { if (value.revision < assistantQueueRevision) return; assistantQueueRevision = value.revision; }
          else if (assistantQueueRevision >= 0 || Array.isArray(bot.activeContactTurns)) return;
          assistantReadSnapshot = bot;
          const prev = assistantQueue(), next = assistantQueueFrom(bot);
          if (next?.head !== prev?.head || next && prev && (next.waiting.size !== prev.waiting.size || [...next.waiting].some(([k, v]) => prev.waiting.get(k) !== v))) assistantQueue.set(next);
        })] : []),
        ...(isSession ? [
          ...blockingRead('inbox', async () => (await readInbox(lane)).filter(i => !inboxTerminals.has(text(i.id)))),
          ...blockingRead('permissions', async () => rowsFrom(await request(`/api/permission/request?${query(target.directory)}`)).filter(i => i.sessionID === target.id)),
          ...blockingRead('forms', async () => rowsFrom(await request(scoped('form')))),
        ] : []),
      ]);
      if (valid() && assistantReadPage && assistantReadSnapshot && assistantReadPage.generation === contactGeneration) void confirmAssistantRead(lane, assistantReadPage, assistantReadSnapshot);
      if (valid() && historyValidation?.revision === historyValidationRevision && laneForeground(lane) && !pub.olderLoading() && !initialHistoryPending() && !pendingRefresh.has('messages')) rememberHistory(historyValidation.at);
      if (valid() && pub.error() === errorAtStart) {
        if (!errors.length) pub.error.set(pub.executionError());
        else if (historyFailure && !pub.executionError() && selected.includes('messages')) fail(historyFailure);
      }
    })();
    flightDomains = selected; flightActivation = activation; flight = work;
    try { await work; }
    finally { if (flight === work) flight = undefined; if (curr()) pub.loading.set(false); if (curr() && queued && !olderFlight) { queued = false; schedule([]); } }
  }

  const readExactMessageID = async (msgID: string, lane: OperationLane) => { const v = record(unwrap(await lane.request(messagePath(msgID)))); return text(record(v.info).id) || text(v.id); };
  async function reconcile(submission: Submission, lane: OperationLane): Promise<boolean> {
    if (inboxTerminals.get(submission.id) === 'delivered') return true;
    if (isAssistant) return messagesFrom(await lane.request(`${assistantPath(target.id, 'contact/messages')}?messageID=${encodeURIComponent(submission.id)}&limit=1`), true, 1).messages.some(m => m.id === submission.id && m.role === 'user');
    try { if (inboxFrom(await lane.request(scoped('inbox'))).some(i => i.id === submission.id)) return true; }
    catch { /* A failed inbox read must still allow exact promoted-message recovery. */ }
    return laneCurrent(lane) && await readExactMessageID(submission.id, lane) === submission.id;
  }
  function terminalInbox(inboxID: string, reason: 'delivered' | 'cancelled') {
    if (inboxTerminals.get(inboxID) === 'delivered') return;
    if (reason === 'cancelled' && reorderingInbox) {
      boundedSet(inboxTerminals, inboxID, reason, 4096); blockingRevision++;
      return;
    }
    const item = reason === 'delivered' && foreground() ? pub.inbox().find(r => r.id === inboxID) : undefined;
    if (item) { try { dependencies.beforeInboxDelivery?.(item); } catch { /* Presentation does not own inbox reconciliation. */ } }
    boundedSet(inboxTerminals, inboxID, reason, 4096); blockingRevision++;
    batch(() => { pub.inbox.set(pub.inbox().filter(r => r.id !== inboxID)); if (pub.pendingInboxAdmission()?.id === inboxID) pub.pendingInboxAdmission.set(null); });
    return item;
  }
  async function queuedAuthority(inboxID: string, lane: OperationLane) {
    const rev = blockingRevision, rows = inboxFrom(await lane.request(scoped('inbox')));
    if (!laneCurrent(lane)) throw new Error('Connection changed');
    if (rev === blockingRevision) pub.inbox.set(rows.filter(i => !inboxTerminals.has(text(i.id))));
    return inboxTerminals.has(inboxID) ? undefined : rows.find(i => i.id === inboxID);
  }
  async function exactDelivered(messageID: string, lane: OperationLane) {
    if (inboxTerminals.get(messageID) === 'delivered') return true;
    try { if (await readExactMessageID(messageID, lane) !== messageID) throw new Error('Invalid exact message authority'); return true; }
    catch (f) { if (record(f).status === 404) return false; throw f; }
  }

  async function recoverQueueEdit(lane = operationLane, silent = false) {
    const curr = () => laneCurrent(lane);
    await durable.whenReady();
    const edit = queueEdit();
    if (!edit || !curr() || !isSession) return false;
    if (await exactDelivered(edit.id, lane)) {
      if (!curr() || queueEdit() !== edit) return false;
      terminalInbox(edit.id, 'delivered');
      // Do not erase text the user changed while this transfer was being checked.
      if (durable.matches(edit.text, edit.files, edit.references)) await clearLocalDraft();
      if (curr()) {
        pub.error.set(t('chat.chatInput.toast.queueOperationFailed'));
        if (!silent) dependencies.onQueueError?.('failed');
      }
      return false;
    }
    if (!curr() || queueEdit() !== edit) return false;
    const pending = await queuedAuthority(edit.id, lane);
    if (!curr() || queueEdit() !== edit) return false;
    if (pending) {
      pub.error.set(t('chat.chatInput.toast.queueOperationStatusUnknown'));
      if (!silent) dependencies.onQueueError?.('unknown');
      return false;
    }
    // DELETE settled and exact message authority confirms it was not consumed.
    terminalInbox(edit.id, 'cancelled'); queueEdit.set(null); await durable.flush(); return true;
  }
  function runInboxMutation(inboxID: string, work: (lane: OperationLane) => Promise<boolean>): Promise<boolean> {
    const lane = operationLane, curr = () => laneCurrent(lane);
    if (!pub.active() || !curr() || !isSession || subagentPromptReadOnly()) return Promise.resolve(false);
    if (queueFlight) return pub.queueBusy() === inboxID ? queueFlight : Promise.resolve(false);
    setPub({ queueBusy: inboxID, queueError: '', error: '' });
    let fl: Promise<boolean> | undefined;
    fl = (async () => {
      try { return await work(lane); }
      catch (f) {
        if (curr()) {
          pub.queueError.set(errMsg(f));
          dependencies.onQueueError?.(queueEdit() ? 'unknown' : 'failed');
        }
        return false;
      }
      finally { if (queueFlight === fl) queueFlight = undefined; if (curr()) pub.queueBusy.set(''); }
    })();
    return queueFlight = fl;
  }
  function mutateInbox(inboxID: string, work: (lane: OperationLane) => Promise<boolean>) {
    return runInboxMutation(inboxID, async lane => {
      await durable.whenReady();
      return laneCurrent(lane) && !subagentPromptReadOnly() ? work(lane) : false;
    });
  }
  const cancelInbox = (inboxID: string) => mutateInbox(inboxID, async lane => {
    if (!await queuedAuthority(inboxID, lane) || subagentPromptReadOnly()) return false;
    await lane.request(inboxPath(inboxID), 'DELETE');
    if (!laneCurrent(lane)) return false;
    terminalInbox(inboxID, 'cancelled'); if (pendingSend()?.id === inboxID) await persistPending(null); return true;
  });
  const steerInbox = (inboxID: string) => mutateInbox(inboxID, async lane => {
    if (!await queuedAuthority(inboxID, lane) || subagentPromptReadOnly()) return false;
    await lane.request(inboxPath(inboxID), 'PATCH', { delivery: 'steer' });
    if (!laneCurrent(lane)) return false;
    if (inboxTerminals.has(inboxID)) return inboxTerminals.get(inboxID) === 'delivered';
    blockingRevision++; pub.inbox.set(pub.inbox().map(i => i.id === inboxID ? { ...i, delivery: 'steer' } : i)); schedule(['inbox', 'status']); return true;
  });
  const reorderInbox = (activeID: string, overID: string) => runInboxMutation(activeID, async lane => {
    const curr = () => laneCurrent(lane);
    if (queueEdit() || pub.compactionBarrier()) return false;
    let confirmed = pub.inbox();
    const optimistic = planInboxReorder(confirmed, activeID, overID);
    if (!optimistic) return false;
    const pending = (row: Row) => !inboxTerminals.has(text(row.id));
    const readQueue = async () => {
      const read = async () => inboxFrom(await lane.request(scoped('inbox'))).filter(pending);
      const rows = await read();
      // Confirm a contradictory empty snapshot once before collapsing the tray.
      return curr() && !rows.length && confirmed.some(pending) ? read() : rows;
    };
    const rollbackNew = async (newID: string) => {
      try {
        await lane.request(inboxPath(newID), 'DELETE');
        boundedSet(inboxTerminals, newID, 'cancelled', 4096);
      } catch { /* Leave visible on authoritative refresh if rollback failed. */ }
    };
    // Publish in the drag release batch, before draft readiness or network I/O.
    reorderingInbox = lane;
    blockingRevision++;
    pub.inbox.set(optimistic.reorderedAll);
    const replacements: Row[] = [];
    let started = false;
    try {
      await durable.whenReady();
      if (!curr() || subagentPromptReadOnly() || queueEdit() || pub.compactionBarrier()) return false;
      const rows = await readQueue();
      if (!curr() || subagentPromptReadOnly() || pub.compactionBarrier()) return false;
      confirmed = rows;
      const plan = planInboxReorder(rows, activeID, overID);
      if (!plan) return false;
      const moves = plan.toMove.map(item => ({ oldID: text(item.id), body: inboxRequeueBody(item), item }));
      started = true;
      for (const move of moves) {
        if (!curr() || subagentPromptReadOnly()) return false;
        if (inboxTerminals.has(move.oldID)) return false;
        const newID = id();
        await lane.request(scoped('prompt'), 'POST', { id: newID, ...move.body });
        if (inboxTerminals.has(move.oldID)) {
          await rollbackNew(newID);
          return false;
        }
        try {
          await lane.request(inboxPath(move.oldID), 'DELETE');
          boundedSet(inboxTerminals, move.oldID, 'cancelled', 4096);
          replacements.push({ ...move.item, id: newID });
        } catch (deleteError) {
          await rollbackNew(newID);
          throw deleteError;
        }
      }
      return true;
    } finally {
      if (curr() && started) {
        // A failed final read must retain successful replacements with their new IDs.
        confirmed = confirmed.concat(replacements);
        try { confirmed = await readQueue(); }
        catch { if (curr()) schedule(['inbox']); }
      }
      if (reorderingInbox === lane) reorderingInbox = undefined;
      if (curr()) {
        blockingRevision++;
        const visible = pub.inbox();
        const settled = confirmed.filter(pending);
        // A send can finish while the reorder's GET is in flight.
        if (visible !== optimistic.reorderedAll) {
          const known = new Set([...optimistic.reorderedAll, ...settled].map(row => row.id));
          for (const row of visible) if (pending(row) && !known.has(row.id)) settled.push(row);
        }
        pub.inbox.set(settled);
      }
    }
  });
  const editInbox = (inboxID: string) => mutateInbox(inboxID, async lane => {
    const curr = () => laneCurrent(lane), existing = queueEdit();
    if (existing && existing.id !== inboxID) throw new Error('请先确认上一项队列编辑的结果');
    if (existing) {
      if (await recoverQueueEdit(lane)) return true;
      if (!curr() || queueEdit() !== existing || inboxTerminals.get(inboxID) === 'delivered') return false;
      await durable.flush();
      if (!curr() || queueEdit() !== existing) return false;
      pub.error.set('');
    } else {
      if (draft() || attachments().length || pendingSend()) throw new Error('请先处理当前草稿，队列编辑不会覆盖已有输入');
      const rev = durable.revision(), item = await queuedAuthority(inboxID, lane);
      if (subagentPromptReadOnly()) return false;
      if (!item || item.delivery !== 'queue') throw new Error('该项已不在待发送队列中');
      const restored = inboxDraft(item, { directory: durable.scope.directory, sessions: remote ? undefined : singletonApp.sessions() });
      if (!curr() || durable.revision() !== rev) throw new Error('草稿已改变，未覆盖新输入');
      const references = restored.references.map(r => ({ ...r, scope: { ...durable.scope } }));
      batch(() => {
        durable.setDocument({ text: restored.text, references, scope: durable.scope }); attachments.set(restored.files);
        queueEdit.set({ id: inboxID, text: restored.text, files: restored.files, ...(references.length ? { references } : {}) });
      });
      await durable.flush();
    }
    if (!curr()) return false;
    if (inboxTerminals.get(inboxID) !== 'delivered') await lane.request(inboxPath(inboxID), 'DELETE');
    return curr() ? recoverQueueEdit(lane) : false;
  });
  async function discardQueueEdit() {
    const lane = operationLane; await durable.whenReady();
    if (!laneCurrent(lane) || !queueEdit() || queueFlight) return false;
    // Explicit UI action only: discard the recovered composer payload, not the server item.
    await clearLocalDraft(); return true;
  }
  function recoverPendingSend(): Promise<boolean> {
    const lane = operationLane, curr = () => laneCurrent(lane);
    if (recoveryFlight) return recoveryFlight;
    const fl = (async () => {
      await durable.whenReady();
      const pending = pendingSend();
      if (!curr() || !pending || pub.sending()) return false;
      const references = submissionReferences(pending); assertRefScope(references);
      if (pending.command || pending.inputMode === 'shell') { if (pending.uncertain) pub.error.set('上次命令结果未知，请核对会话；不会自动重复执行'); return false; }
      // send() persists uncertain:true before every dispatch, so a certain pending never reached the Host.
      if (!pending.uncertain && inboxTerminals.get(pending.id) !== 'delivered') return false;
      const rev = durable.draftRevision();
      let found = false;
      try { found = await reconcile(pending, lane); } catch (f) { if (record(f).status !== 404) throw f; }
      assertRefScope(references);
      if (!found || !curr() || pendingSend()?.id !== pending.id) return false;
      admitted(pending, rev, lane); await durable.flush(); return true;
    })().finally(() => { if (recoveryFlight === fl) recoveryFlight = undefined; });
    return recoveryFlight = fl;
  }
  const pendingPreview = () => {
    const p = pendingSend();
    if (!p) return null;
    try {
      return isAssistant
        ? { id: p.id, text: p.text, files: contactPreviewFiles(p), draftRevision: durable.draftRevision(), delivery: p.delivery }
        : promptPreview(p, durable.draftRevision());
    } catch { return null; }
  };
  /** Return a failed, never-dispatched prompt to the composer. An unknown result stays pending because the Host may already hold it. */
  async function editPendingSend() {
    const lane = operationLane; await durable.whenReady();
    const pending = pendingSend();
    if (!laneCurrent(lane) || !pending || pending.uncertain || pub.sending() || queueEdit() || pending.command || pending.inputMode === 'shell' || !pending.references) return false;
    const original = pending.references, typed = draft();
    batch(() => {
      if (typed !== pending.text) {
        // Keep anything typed after the failed send below the restored message.
        const extra = typed.trim() && typed.trim() !== original.text.trim() ? `${original.text ? '\n' : ''}${typed}` : '';
        const offset = original.text.length + extra.length - typed.length;
        const later = extra ? durable.references().map(r => ({ ...r, start: r.start + offset, end: r.end + offset })) : [];
        durable.setDocument({ text: original.text + extra, references: [...original.references, ...later].slice(0, 64), scope: durable.scope });
      }
      const present = attachments(), restored = pending.files.filter(f => !present.some(v => sameAttachment(v, f)));
      if (restored.length) attachments.set([...restored, ...present]);
      pendingSend.set(null);
    });
    await durable.flush(); return laneCurrent(lane);
  }
  async function loadCommands(lane = operationLane) {
    if (!laneCurrent(lane) || !isSession) return;
    const rows = rowsFrom(await lane.request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(target.directory)}`));
    if (laneCurrent(lane)) pub.commands.set(rows);
  }
  async function command(name: string, args = '') {
    const lane = operationLane;
    if (!pub.active() || !laneCurrent(lane) || !isSession || pub.sending() || historyBusy()) return false;
    if (pendingSend()) { pub.error.set('上一条发送尚未确认，请先确认其结果'); return false; }
    if (!/^[\w:-]+$/.test(name)) { pub.error.set('无效的命令名称'); return false; }
    try { if (!await admitNewInput(lane) || !laneCurrent(lane) || !pub.active()) return false; } catch (f) { if (laneCurrent(lane)) fail(f); return false; }
    draft.set(`/${name}${args ? ` ${args}` : ''}`); return send();
  }
  function admitted(submission: Submission, expectedDraftRevision: number, lane: OperationLane) {
    if (!laneCurrent(lane)) return;
    batch(() => {
      if (durable.draftRevision() === expectedDraftRevision && durable.matchesDocument(submission.text, submission.references?.references)) durable.setDocument({ text: '', references: [], scope: durable.scope });
      for (const file of attachments()) if (submission.files.some(f => sameAttachment(file, f))) durable.removeAttachment(file);
      pendingSend.set(null);
      if (submission.quotes?.length) dependencies.onQuotesAdmitted?.(submission.quotes);
    });
  }

  async function uploadStagedFiles(submission: Submission, lane: OperationLane, curr: () => boolean, canDispatch: () => boolean, retainedCurrent: () => boolean, onUpdate: (next: Submission) => void): Promise<Submission | null> {
    const prepared = submission.compiled?.files ?? submission.files;
    if (isAssistant) {
      if (!prepared.some(isLocalFile)) return submission;
      if (contactGeneration === undefined) {
        await load(false, ['messages'], lane);
        if (!curr()) return null;
      }
      if (contactGeneration === undefined) throw new Error('contact_attachment_generation_required');
      const generation = contactGeneration;
      const files = [...prepared];
      for (const [index, file] of prepared.entries()) {
        if (!isLocalFile(file)) continue;
        if (!canDispatch() || (!pub.active() && !retainedCurrent())) throw new Error('host_operation_stale');
        const original = submission.files.find(i => i.kind !== 'contact' && i.uri === file.uri);
        if (!original || original.kind === 'contact') throw new Error('invalid_contact_attachment');
        const uploaded = record(await native('runtime.uploadStagedAttachment', {
          uri: file.uri,
          name: original.name,
          mime: original.mime,
          expectedHost: lane.scope,
          assistantID: target.id,
          contactGeneration: generation,
        }));
        if (!curr()) return null;
        const descriptor = pickedAttachmentFrom(uploaded, { hostID: durable.scope.host, target, contactGeneration: generation });
        if (descriptor.kind !== 'contact') throw new Error('invalid_contact_attachment');
        files[index] = descriptor;
        submission = { ...submission, compiled: { ...(submission.compiled ?? { text: submission.text }), files: [...files] } };
        onUpdate(submission);
        await persistPending(submission);
      }
      return submission;
    }
    const needsHostFileStat = (file: CompiledFile) =>
      file.kind !== 'contact'
      && !file.referenceOnly
      && !file.sourceUri
      && !localAttachmentURI(file.uri)
      && file.uri.toLowerCase().startsWith('file://');
    if (!isSession || (!prepared.some(isLocalFile) && !prepared.some(needsHostFileStat))) return submission;
    const files = [...prepared];
    let updated = false;
    for (const [index, file] of prepared.entries()) {
      if (file.kind === 'contact') continue;
      if (localAttachmentURI(file.uri)) {
        if (!canDispatch() || (!pub.active() && !retainedCurrent())) throw new Error('host_operation_stale');
        const original = submission.files.find(i => i.kind !== 'contact' && i.uri === file.uri);
        if (!original || original.kind === 'contact') throw new Error('invalid_session_attachment');
        const uploaded = record(await native('runtime.uploadStagedAttachment', { uri: file.uri, name: original.name, mime: original.mime, expectedHost: lane.scope, ...(remote ? { remoteTarget: remote } : {}) }));
        if (!curr()) return null;
        if (typeof uploaded.uri !== 'string' || !/^file:[/]{3}[^/]/.test(uploaded.uri)) throw new Error('invalid_session_attachment');
        const uploadedName = typeof uploaded.name === 'string' && uploaded.name ? uploaded.name : (file.name ?? original.name);
        const uploadedMime = typeof uploaded.mime === 'string' && uploaded.mime ? uploaded.mime : original.mime;
        const uploadedSize = typeof uploaded.size === 'number' ? uploaded.size : undefined;
        const referenceOnly = isOversizedHostFileReference({ uri: uploaded.uri, name: uploadedName, mime: uploadedMime, size: uploadedSize });
        files[index] = {
          uri: uploaded.uri,
          name: uploadedName,
          sourceUri: file.uri,
          ...(referenceOnly ? { referenceOnly: true } : {}),
        };
        updated = true;
        submission = { ...submission, compiled: { ...(submission.compiled ?? { text: submission.text }), files: [...files] } };
        onUpdate(submission);
        await persistPending(submission);
        continue;
      }
      if (needsHostFileStat(file)) {
        if (!canDispatch() || (!pub.active() && !retainedCurrent())) throw new Error('host_operation_stale');
        try {
          const stat = record(unwrap(await lane.request(`/api/fs/stat?path=${encodeURIComponent(filePathFromUri(file.uri))}`)));
          if (!curr()) return null;
          if (typeof stat.size === 'number' && isOversizedHostFileReference({ uri: file.uri, name: file.name, size: stat.size })) {
            files[index] = { ...file, referenceOnly: true };
            updated = true;
          }
        } catch {
          // Best-effort stat: legacy hosts or unit mocks without /api/fs/stat keep inline image behavior.
        }
      }
    }
    if (updated) {
      submission = { ...submission, compiled: { ...(submission.compiled ?? { text: submission.text }), files: [...files] } };
      onUpdate(submission);
      await persistPending(submission);
    }
    return submission;
  }

  async function send(options: SendOptions = {}, retryPending = false, goalAction?: 'pause' | 'resume' | 'clear', lane = operationLane) {
    const request = lane.request, curr = () => laneCurrent(lane), fg = () => laneForeground(lane), refCurr = () => curr() && chatConnection()?.id === connectionID;
    const retained = retryPending && firstSendLease?.inputID === pendingSend()?.id ? firstSendLease : undefined;
    const retainedCurrent = () => !!retained && retained === firstSendLease && firstSendCurrent();
    const canDispatch = () => retained ? curr() && retainedCurrent() : fg();
    if ((!pub.active() && !retainedCurrent()) || pub.sending() || !curr()) return false;
    if (!lane.scope) { pub.error.set('scope_required'); return false; }
    const releaseHistory = lane.history.acquireSend();
    if (!releaseHistory) return false;
    setPub({ sending: true, error: '' });
    let submission: Submission | null = null, dispatched = false, historyFailed = false, editCommitted = false, editMessageID: string | null = null;
    const goalArm = { ...(options.goalArm ?? goalCore.captureArm()) }, quotes = isSession && options.inputMode !== 'shell' ? options.quotes ?? [] : [];
    const pendingModelWrite = dependencies.pendingModelWrite?.(), rejectSend = (msg: string) => { pub.error.set(msg); return false; };
    try {
      const capturedDraft = options.onDraftCaptured && durable.status() === 'ready' && !retryPending && (!pendingSend() || pendingSend()?.command?.name === 'goal')
        ? { revision: durable.draftRevision(), document: referenceSnapshot(), files: attachments().map(f => ({ ...f })) } : undefined;
      if (durable.status() !== 'ready' || retryPending) await durable.whenReady();
      if (!curr()) return false;
      if (queueEdit()) return rejectSend('队列编辑尚未确认取消，不能重复发送');
      submission = pendingSend();
      // A Goal has no idempotency key. Only a distinct, explicit send may supersede its journal.
      if (!retryPending && !goalAction && submission?.command?.name === 'goal') {
        const next = normalizeSlash(capturedDraft?.document.text ?? draft()).trim();
        if (next && next !== normalizeSlash(submission.text).trim() && !goalArm.armed) {
          submission = null;
          goalArmCapture = undefined;
        }
      }
      if (!retryPending && submission && !submission.uncertain && submission.files.some(isLocalFile) && !durable.matches(submission.text, submission.files, submission.references?.references)) {
        // Attachment preparation can fail before prompt dispatch. An edited draft may start a fresh send.
        pendingSend.set(null); submission = null;
      }
      const newInput = !submission;
      editMessageID = !goalAction && newInput && isSession ? pub.stagedEdit() : null;
      if (newInput && !(isSession && !priv.parentAuthority().fresh ? await admitNewInput(lane) : checkSendAdmission())) return false;
      if (goalAction && submission) return rejectSend('上一条发送尚未确认，请先确认其结果');
      if (!goalAction && !submission && !(capturedDraft?.document.text ?? draft()).trim() && !(capturedDraft?.files ?? attachments()).length && !quotes.length) return false;
      if (submission && !retryPending && !durable.matches(submission.text, submission.files, submission.references?.references)) return rejectSend('上一条发送结果未知，请先重试确认后再发送新草稿');
      const draftAtStart = capturedDraft?.revision ?? durable.draftRevision();
      if (!submission) {
        submission = goalAction
          ? { id: id(), text: '', files: [], delivery: 'steer', uncertain: false, inputMode: 'normal', references: { text: '', references: [], scope: { ...durable.scope } }, command: { name: 'goal', text: goalAction } }
          : { id: id(), text: capturedDraft?.document.text ?? draft(), files: capturedDraft?.files ?? attachments().map(f => ({ ...f })), delivery: editMessageID ? 'steer' : (pub.busy() || pub.compactionBarrier()) && (options.steerAfterAdmit && pub.busy() || dependencies.followUpBehavior?.() !== 'steer') ? 'queue' : 'steer', uncertain: false, inputMode: options.inputMode ?? 'normal', references: capturedDraft?.document ?? referenceSnapshot() };
        const literal = normalizeSlash(submission.text), invocation = slashCommand(literal), tokenEnd = /^\s*\/\u2003?[^\s]+/.exec(submission.text)?.[0].length ?? 0;
        const authoredToken = !submission.references!.references.some(r => r.start < tokenEnd && r.end > submission!.text.indexOf('/'));
        const goalPlan = goalAction || !goalArm.armed && !authoredToken ? null : planGoalSubmission({ text: literal, armed: goalArm.armed, objectiveOverride: goalArm.objectiveOverride, inputMode: submission.inputMode, sessionKind: target.kind });
        if (goalPlan?.kind === 'invalid') return rejectSend(t('chat.goal.toast.actionFailed'));
        if (goalPlan?.kind === 'command' && (goalArm.armed || authoredToken)) {
          submission = { ...submission, command: { name: 'goal', text: goalPlan.command.text }, ...(goalArm.armed && goalArm.objectiveOverride?.trim() ? { preparedText: goalArm.objectiveOverride.trim() } : {}) };
          goalArmCapture = { submissionID: submission.id, snapshot: goalArm };
        }
        if (submission.inputMode === 'shell') { if (!isSession || submission.files.length || submission.references!.references.length) return rejectSend('Shell 仅支持会话中的文本命令'); }
        else if (!submission.command && !options.prepare && !submission.references!.references.length && isSession && invocation) submission = { ...submission, command: invocation };
        if (quotes.length && !submission.command && !literal.trimStart().startsWith('/')) submission = { ...submission, quotes: [...quotes] };
        // Commands have no inbox item to promote afterwards, so they steer directly.
        if (options.steerAfterAdmit && submission.command) submission = { ...submission, delivery: 'steer' };
      }
      const nativeGoal = isSession && submission.inputMode !== 'shell' && submission.command?.name.toLowerCase() === 'goal';
      if (nativeGoal && !refCurr()) throw new Error('Connection changed');
      // Empty owned document is the durable panel-control contract: never consume the composer's unrelated resources.
      const goalPanel = nativeGoal && submission.text === '' && !submission.files.length && !submission.references?.references.length;
      const references = submissionReferences(submission);
      assertRefScope(references, refCurr); validatePayloadFiles(submission.files, submission.compiled, references);
      if (submission.inputMode === 'shell' && references.references.length) throw new Error('Shell references are not supported by this client');
      if (submission.uncertain && (submission.command || submission.inputMode === 'shell')) return rejectSend('命令结果未知；服务端不支持命令幂等重试，请先核对会话状态');
      const queuePrompt = isSession && submission.delivery === 'queue' && submission.inputMode !== 'shell' && !submission.command;
      const queuing = queuePrompt && !submission.uncertain && (newInput || retryPending) && fg(), captured = submission;
      batch(() => {
        if (capturedDraft) options.onDraftCaptured?.(draftAtStart, capturedDraft.document.text, queuing);
        if (queuing) pub.pendingInboxAdmission.set({ id: captured.id, delivery: 'queue', payload: { text: messageWithComposerQuotes(captured.quotes ?? [], captured.text), files: captured.files }, quotes: captured.quotes });
      });
      // A model switch still in flight holds the send button in its loading state; the message leaves once the switch lands.
      if (pendingModelWrite && newInput && !goalPanel && (submission.delivery === 'steer' || options.steerAfterAdmit) && submission.inputMode === 'normal') {
        if (!await pendingModelWrite) throw new Error(t('common.unavailable'));
        if (!curr() || !fg()) return false;
      }
      batch(() => {
        if (editMessageID) pub.committingEdit.set(editMessageID);
        if (options.onPromptPreview && isSession && captured.delivery === 'steer' && captured.inputMode !== 'shell' && !captured.command && !captured.uncertain && (newInput || retryPending) && fg()) {
          // Staged attachments preview from their device copies; upload continues behind the optimistic message.
          try { options.onPromptPreview(promptPreview(captured, draftAtStart)); } catch { /* Presentation cannot prevent send preparation. */ }
        } else if (options.onContactPreview && isAssistant && !captured.uncertain && (newInput || retryPending) && fg()) {
          // Staged contact attachments preview from their device copies; upload continues behind the optimistic bubble.
          const previewText = captured.compiled?.text ?? (references.references.length > 0 ? compileAssistantSessionReferences(references, durable.scope).text : captured.text);
          try { options.onContactPreview(captured.id, previewText, draftAtStart, contactPreviewFiles(captured)); } catch { /* Presentation cannot prevent send preparation. */ }
        }
      });
      const prepareInput = !submission.compiled && (!submission.command || nativeGoal && !goalPanel) && submission.inputMode !== 'shell' && (options.prepare || references.references.length > 0 || retryPending && !!submission.references && !!magicCommand(submission.text));
      const directFirstSessionPrompt = !!retained && isSession && submission.delivery === 'steer' && submission.inputMode !== 'shell' && !submission.command;
      if (!directFirstSessionPrompt || prepareInput || (submission.compiled?.files ?? submission.files).some(isLocalFile) || revert() || pub.historyRepairPending() || !!editMessageID) {
        // Persist the original before preparation or a separate history mutation can change authority.
        await persistPending(submission);
        if (!curr()) return false;
      }
      assertRefScope(references, refCurr);
      if (prepareInput) {
        const input: SendPreparationInput = { text: submission.text, files: submission.files.map(f => ({ ...f })), references, scope: { ...durable.scope }, isCurrentScope: refCurr };
        const compiled = await (options.prepare
          ? options.prepare(input)
          : isAssistant
            ? Promise.resolve(compileAssistantSessionReferences(references, durable.scope))
            : compileNativePrompt(input, request));
        if (!curr()) return false;
        if (nativeGoal && !refCurr()) throw new Error('Connection changed');
        assertRefScope(references, refCurr);
        if (!compiled || typeof compiled.text !== 'string') throw new Error('Invalid compiled submission');
        validatePayloadFiles(submission.files, { ...compiled, files: compiled.files ?? (isAssistant ? submission.files : []) });
        if (nativeGoal) {
          // Only an already captured Goal may reinterpret compiled text. Ordinary compiler output never promotes a command.
          const orig = slashCommand(normalizeSlash(submission.text)), prep = slashCommand(normalizeSlash(compiled.text));
          const typedGoal = orig?.name.toLowerCase() === 'goal' && submission.command?.text === orig.text && submission.preparedText === undefined;
          const plan = planGoalSubmission({ text: typedGoal && prep?.name.toLowerCase() === 'goal' ? prep.text : compiled.text, armed: true, objectiveOverride: submission.preparedText });
          if (plan.kind !== 'command') throw new Error(t('chat.goal.toast.actionFailed'));
          const capturedCompiled = { ...compiled, ...(compiled.files ? { files: compiled.files.map(f => ({ ...f })) } : {}), ...(compiled.agents ? { agents: compiled.agents.map(a => ({ ...a })) } : {}), ...(compiled.skills ? { skills: compiled.skills.map(sk => ({ ...sk })) } : {}) };
          submission = { ...submission, compiled: capturedCompiled, command: { name: 'goal', text: plan.command.text }, preparedText: plan.command.text };
        } else submission = { ...submission, compiled: isAssistant && compiled.files === undefined ? { ...compiled, files: submission.files.map(f => ({ ...f })) } : compiled, preparedText: compiled.text };
        pendingSend.set(submission);
      }
      if (submission.uncertain) {
        if (inboxTerminals.get(submission.id) === 'cancelled') { await persistPending(null); return curr() ? rejectSend('该输入已取消，不会重复投递') : false; }
        // Native command is 204 and has no caller id / admission receipt. Never
        // replay an ambiguous command as if prompt's stable-ID guarantee applied.
        let found = false;
        try { found = await reconcile(submission, lane); } catch { /* Unknown remains retryable with exactly the same input ID. */ }
        if (!curr()) return;
        assertRefScope(references, refCurr);
        if (found) { admitted(submission, draftAtStart, lane); await durable.flush(); await load(false, allChatDomains, lane); return true; }
        if (isAssistant && submission.files.length) return rejectSend('contact_attachment_send_unknown');
      }
      let registeredCommand: Row | undefined;
      if (submission.command && !nativeGoal) {
        await loadCommands(lane); if (!curr()) return false;
        registeredCommand = pub.commands().find(i => text(i.name).toLowerCase() === submission!.command!.name.toLowerCase());
        if (!registeredCommand) { pendingSend.set(null); return rejectSend('当前 Host 未注册此命令'); }
      }
      submission = await uploadStagedFiles(submission, lane, curr, canDispatch, retainedCurrent, next => { submission = next; });
      if (!submission) return false;
      const compiled = submission.compiled, preparedText = compiled?.text ?? submission.text, sendFiles = compiled?.files ?? submission.files;
      const citationFiles = submission.files.map(f => {
        if (!isLocalFile(f)) return f;
        const uploaded = sendFiles.find(i => i.kind !== 'contact' && !localAttachmentURI(i.uri) && (('sourceUri' in i && i.sourceUri === f.uri) || i.name === f.name));
        return uploaded && uploaded.kind !== 'contact' ? { ...f, uri: uploaded.uri } : f;
      });
      const promptFiles = isSession ? partitionSessionPromptFiles(sendFiles) : { files: [], reminders: [] };
      const sendText = isSession
        ? appendPromptAttachmentReminders(
            messageWithComposerQuotes(submission.quotes ?? [], deliverAttachmentCitations(preparedText, citationFiles)),
            promptFiles.reminders,
          )
        : preparedText;
      const writeAhead = async () => {
        if (!await compactAction.waitForAdmission(() => reconcileCompaction(lane))) throw new Error('Compaction admission is unknown; input was not dispatched');
        if (!curr()) throw new Error('Connection changed');
        if (!await admitNewInput(lane, retainedCurrent())) throw new Error(resolveSendAdmission(retainedCurrent()));
        if (nativeGoal && !refCurr()) throw new Error('Connection changed');
        // The retained first prompt uses the newly created session's admission.
        // An explicit local boundary still needs the client commit and transcript repair.
        try {
          if (editMessageID) { if (pub.committingEdit() !== editMessageID) pub.committingEdit.set(editMessageID); await commitStagedEditBeforeSend(editMessageID, lane, canDispatch); editCommitted = true; }
          else if (!goalPanel && (!directFirstSessionPrompt || revert() || pub.historyRepairPending())) await commitStagedRevertBeforeSend(lane, canDispatch);
        } catch (f) { historyFailed = true; throw f; }
        if (!curr()) throw new Error('Connection changed');
        await persistPending({ ...submission!, uncertain: true });
        if (!curr() || isSession && !canDispatch() || (nativeGoal || references.references.length) && !refCurr()) throw new Error('Connection changed');
        const admission = resolveSendAdmission(retainedCurrent());
        if (admission !== 'allowed') throw new Error(admission);
        invalidateSessionValidation(); dispatched = true;
      };
      let acceptedQueueItem: Row | undefined;
      if (nativeGoal) {
        const goalText = appendPromptAttachmentReminders(submission.command!.text, promptFiles.reminders);
        const planned = planGoalSubmission({ text: `/goal${goalText ? ` ${goalText}` : ''}`, armed: false, ...(goalPanel ? {} : { delivery: submission.delivery, ...(promptFiles.files.length ? { files: promptFiles.files } : {}), agents: compiled?.agents, skills: compiled?.skills }) });
        // Panel controls already carry the canonical native command argument, not slash syntax.
        const goalCommand = goalPanel ? { name: 'goal' as const, text: submission.command!.text } : planned.kind === 'command' ? planned.command : null;
        if (!goalCommand) throw new Error(t('chat.goal.toast.actionFailed'));
        await writeAhead(); if (!curr()) return false;
        const capturedArm = goalArmCapture?.submissionID === submission.id ? goalArmCapture.snapshot : undefined;
        if (await goalCore.command(goalCommand, capturedArm?.armed === true, { throwOnFailure: true, refreshAfter: goalObservers ? 'background' : false, ...(capturedArm ? { armSnapshot: capturedArm } : {}) }) !== 'acknowledged') throw new Error('Connection changed');
      } else {
        await writeAhead();
        if (submission.command) {
          const commandText = appendPromptAttachmentReminders(deliverAttachmentCitations(submission.command.text, citationFiles), promptFiles.reminders);
          await request(scoped('command'), 'POST', { name: text(registeredCommand?.name), text: commandText, delivery: submission.delivery, ...(promptFiles.files.length ? { files: promptFiles.files } : {}) });
        }
        else if (submission.inputMode === 'shell') await request(scoped('shell'), 'POST', { command: submission.text });
        else if (isAssistant) {
          const parts = contactSendParts(sendFiles, { hostID: durable.scope.host, target });
          if (newInput && fg()) { try { options.onContactDispatch?.(submission.id, sendText, draftAtStart, parts); } catch { /* Presentation cannot prevent a durably prepared send. */ } }
          const res = record(await request(assistantPath(target.id, 'messages'), 'POST', { messageID: submission.id, parts: [{ type: 'text', text: sendText }, ...parts], language: contactLanguage() }));
          if (res.admitted !== true || res.messageID !== submission.id) throw new Error('Invalid assistant admission');
        } else {
          const files = promptFiles.files;
          if (newInput || retryPending && !submission.uncertain) { try { options.onPromptDispatch?.({ id: submission.id, text: sendText, files, draftRevision: draftAtStart, delivery: submission.delivery }); } catch { /* Presentation cannot prevent a durably prepared send. */ } }
          const item = inboxFrom([unwrap(await request(scoped('prompt'), 'POST', { id: submission.id, text: sendText, delivery: submission.delivery, ...(files.length ? { files } : {}), ...(compiled?.agents?.length ? { agents: compiled.agents } : {}), ...(compiled?.skills?.length ? { skills: compiled.skills } : {}), ...(compiled?.metadata ? { metadata: compiled.metadata } : {}) }))])[0];
          if (item?.id !== submission.id || item.sessionID !== target.id) throw new Error('Invalid prompt admission');
          if (queuePrompt) acceptedQueueItem = item;
        }
      }
      if (!curr()) return false;
      if (goalPanel) pendingSend.set(null);
      else {
        const accepted = submission, item = acceptedQueueItem;
        batch(() => {
          if (item && !inboxTerminals.has(accepted.id) && !authorityMessageIDs.has(accepted.id) && !pub.inbox().some(r => r.id === accepted.id)) { blockingRevision++; pub.inbox.set([...pub.inbox(), item]); }
          if (pub.pendingInboxAdmission()?.id === accepted.id) pub.pendingInboxAdmission.set(null);
          admitted(accepted, draftAtStart, lane);
        });
        if (options.steerAfterAdmit && item && !pub.compactionBarrier()) void steerInbox(accepted.id);
      }
      if (nativeGoal && goalArmCapture?.submissionID === submission.id) goalArmCapture = undefined;
      if (editMessageID && pub.committingEdit() === editMessageID) pub.committingEdit.set(null);
      if (isSession) {
        const sentAt = Date.now();
        if (remote) {
          emitRemoteSessionActivity(remote);
        } else {
          const sessionsSig = boundRuntime ? boundRuntime.sessions : singletonApp.sessions;
          if (isWritableSignal(sessionsSig)) {
            const prev = untracked(sessionsSig);
            const idx = prev.findIndex(s => s.id === target.id);
            if (idx >= 0) {
              const existing = prev[idx]!;
              const prevMeta = record(existing.metadata);
              const prevYuri = record(prevMeta.yuri);
              const prevRefresh = record(prevYuri.titleRefresh);
              const nextActivity = Math.max(sentAt, sessionActivityAt(existing));
              const next = prev.slice();
              next[idx] = {
                ...existing,
                updated: Math.max(existing.updated, nextActivity),
                settledAt: undefined,
                metadata: {
                  ...prevMeta,
                  yuri: {
                    ...prevYuri,
                    titleRefresh: { ...prevRefresh, activityUpdatedAt: nextActivity },
                  },
                },
              };
              sessionsSig.set(next);
            } else if (target.directory) {
              sessionsSig.set([
                {
                  id: target.id,
                  title: untracked(pub.title) || target.title,
                  directory: target.directory,
                  updated: sentAt,
                  metadata: { yuri: { titleRefresh: { activityUpdatedAt: sentAt } } },
                },
                ...prev,
              ]);
            }
          }
        }
      }
      await durable.flush();
      if (!retained || fg()) { if (queuePrompt) void load(false, allChatDomains, lane).catch(f => { if (curr()) fail(f); }); else await load(false, allChatDomains, lane); }
      return true;
    } catch (failure) {
      if (curr()) {
        const status = record(failure).status;
        if (submission && pendingSend()?.id === submission.id) {
          if (editMessageID && !editCommitted && !dispatched) pendingSend.set(null);
          else if (!historyFailed && typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) pendingSend.set(retained ? { ...submission, uncertain: false } : null);
          else pendingSend.set({ ...submission, uncertain: dispatched || submission.uncertain });
        }
        fail(failure); await durable.flush().catch(() => {});
      }
      return false;
    } finally {
      releaseHistory();
      if (alive && lane === operationLane) setPub({ ...(editMessageID && pub.committingEdit() === editMessageID ? { committingEdit: null } : {}), ...(pub.pendingInboxAdmission()?.id === submission?.id ? { pendingInboxAdmission: null } : {}), sending: false });
    }
  }

  /** Retry an unknown result even after the user has edited the visible draft. */
  async function retrySend(options: SendOptions = {}) {
    const lane = operationLane; await durable.whenReady();
    if (!laneCurrent(lane)) return false;
    return pendingSend() && !pub.sending() ? send(options, true, undefined, lane) : undefined;
  }
  async function stop() {
    if (isAssistant) return;
    const lane = operationLane, curr = () => laneCurrent(lane);
    if (!pub.active() || !curr()) return;
    await lane.request(`${scoped('interrupt')}&resume=true`, 'POST', {});
    if (curr()) await load(false, allChatDomains, lane);
  }

  const dropForm = (formID: string) => { blockingRevision++; pub.forms.set(pub.forms().filter(i => i.id !== formID)); };
  async function runSessionMutation(work: (lane: OperationLane, curr: () => boolean) => Promise<void>) {
    const lane = operationLane, curr = () => laneCurrent(lane);
    if (!curr() || !isSession) throw new Error('Session unavailable');
    await work(lane, curr); if (curr()) await load(false, allChatDomains, lane);
  }
  const replyPermission = (requestID: string, decision: 'once' | 'always' | 'reject', message?: string) => runSessionMutation(async (lane, curr) => {
    await lane.request(scoped(`permission/${encodeURIComponent(requestID)}/reply`), 'POST', { decision, ...(message ? { message } : {}) });
    if (curr()) { blockingRevision++; pub.permissions.set(decision === 'reject' ? [] : pub.permissions().filter(i => i.id !== requestID)); }
  });
  const mutateForm = (formID: string, action: string, body?: unknown) => runSessionMutation(async (lane, curr) => { await lane.request(scoped(`form/${encodeURIComponent(formID)}/${action}`), 'POST', body); if (curr()) dropForm(formID); });
  const replyForm = (formID: string, answer: FormAnswer) => mutateForm(formID, 'reply', { answer });
  const cancelForm = (formID: string) => mutateForm(formID, 'cancel');
  const runQuestionAction = (formID: string, work: (lane: OperationLane, curr: () => boolean) => Promise<void>) => runSessionMutation(async (lane, curr) => {
    try { await work(lane, curr); } catch (f) { if (curr() && isQuestionRequestNotFound(f)) dropForm(formID); throw f; }
    if (curr()) dropForm(formID);
  });
  /** Web `respondToQuestion`: read the authoritative schema, then reply with its field keys and value types. */
  const replyQuestion = (formID: string, answers: string[][]) => runQuestionAction(formID, async (lane, curr) => {
    const form = record(unwrap(await lane.request(scoped(`form/${encodeURIComponent(formID)}`))));
    if (curr()) await lane.request(scoped(`form/${encodeURIComponent(formID)}/reply`), 'POST', { answer: answersToFormAnswer(answers, list(form.fields) as unknown as Parameters<typeof answersToFormAnswer>[1]) });
  });
  /** Web `dismissQuestion`: stop the run without resuming; only an idle session needs the form cancelled explicitly. */
  const dismissQuestion = (formID: string) => runQuestionAction(formID, async (lane, curr) => {
    const res = record(await lane.request(scoped('interrupt'), 'POST', { resume: false }));
    if (curr() && res.interrupted !== true) await lane.request(scoped(`form/${encodeURIComponent(formID)}/cancel`), 'POST');
  });

  let streamOwnerID: string | undefined, streamKey = 'chat';
  function acceptsStream(payload: unknown) {
    const env = record(payload);
    try { const received = runtimeScopeFrom(env.expectedHost); if (!received || !sameRuntimeScope(received, operationLane.scope)) return false; } catch { return false; }
    const isGlobalKey = env.key === 'global' || (typeof env.key === 'string' && env.key.startsWith('global:'));
    return isGlobalKey || !remote && env.key === streamKey && isSession && !!streamOwnerID && env.ownerID === streamOwnerID;
  }
  const unsubscribe = remote || detached ? () => {} : chatSubscribeEvents((event, payload) => { if (foreground() && acceptsStream(payload)) receiveEvent(event); });
  function receiveEvent(event: RuntimeEvent) {
    if (event.type === 'reconnected') {
      if (assistantQueue && event.key === 'global') resetAssistantQueue();
      if (isSession && event.key === 'global') invalidateHistoryMetadata();
      if (event.key === (isSession ? 'chat' : 'global')) {
        if (isSession && nativeStreamReady && !streamDisconnected) notifySessionObservers(event);
        const opening = warmOpening && !nativeStreamReady && !streamDisconnected, startOpening = startRelayOpening;
        warmOpening = false; publishStream(); nativeStreamReady = true; streamDisconnected = false; pub.streamState.set('live');
        startOpening?.();
        if (!opening && !startOpening) schedule(); else if (pendingRefresh.size) schedule([]);
        if (isSession && queueEdit() && !queueFlight) void recoverQueueEdit(operationLane, true).catch(() => {});
        retryFailedActivity();
      }
      if (event.key === 'global') retryFailedActivity();
      refreshGoalIfObserved(); return;
    }
    if (event.type === 'server.connected') { if (isAssistant && event.key === 'global') { streamDisconnected = false; pub.streamState.set('live'); schedule(); } return; }
    if (event.type === 'global.disposed') { if (cacheKey && isSession) schedule(['messages']); refreshGoalIfObserved(); return; }
    // A current native ticket admits replay before ready; the barrier above
    // flushes these writes before scheduling authoritative GET compensation.
    if (isSession && goalCore.event(event.directory || event.key !== 'chat' ? event : { ...event, directory: target.directory })) return;
    const titleUpdate = isSession ? sessionTitleUpdate(event) : undefined;
    if (!(isAssistant ? text(event.body.assistantID) === target.id || event.type === 'yuri:assistants-changed' : (titleUpdate?.id || eventSessionID(event)) === target.id)) return;
    if (event.id) { if (seenEvents.has(event.id)) return; boundedAdd(seenEvents, event.id, 4096); }
    // A whole-window Relay connection can receive the Host tip independently of the directory stream.
    const relayPrompt = event.key === 'global' && event.type === 'yuri:session-next-prompt-changed' && localRelaySession();
    if (isSession && (event.key === 'chat' || relayPrompt) && (event.created === undefined || event.created >= latestStatusClock)) notifySessionObservers(event);
    if (titleUpdate) { adoptTitle(titleUpdate.title, titleUpdate.timestamp, true); return; }
    if (isSession && compactAction.observe(event.type, event.body)) schedule(['inbox', 'status']);
    if (event.type === 'session.inbox.delivered' || event.type === 'session.inbox.cancelled') {
      const inboxID = text(event.body.inboxID), delivered = event.type.endsWith('.delivered');
      if (inboxID && delivered && localRelaySession()) {
        let displayed = false;
        batch(() => {
          const item = terminalInbox(inboxID, 'delivered');
          if (!messagesLoaded || pub.hasGap() || pub.historyRepairPending() || revert() || committedHiddenIDs.has(inboxID)) return;
          if (authorityMessageIDs.has(inboxID) || streaming.has(inboxID)) { displayed = true; return; }
          const payload = record(item?.payload), files = list(payload.files);
          if (!item || payload.files !== undefined && !Array.isArray(payload.files) || !text(payload.text) && !files.length || files.some(f => !text(f.uri) && !text(record(f.source).uri))) return;
          const message = messageFrom({ id: inboxID, type: 'user', sessionID: target.id, text: payload.text, files, metadata: payload.metadata, time: { created: event.created ?? item.timeCreated } });
          if (message) { invalidateHistoryValidation(); bufferStream(message); publishStream(); displayed = true; }
        });
        if (displayed) { schedule(['inbox']); return; }
      } else if (inboxID) terminalInbox(inboxID, delivered ? 'delivered' : 'cancelled');
      if (!delivered && pendingSend()?.id === inboxID) pendingSend.set(null);
      if (inboxID && queueEdit()?.id === inboxID && !queueFlight) void recoverQueueEdit(operationLane, true).catch(() => {});
    }
    if (isSession && event.type.startsWith('session.compaction.')) { projectCompactionEvent(event); if (event.type !== 'session.compaction.delta') schedule(['messages']); return; }
    if (isSession && (event.type === 'session.shell.started' || event.type === 'session.shell.ended')) { projectShellEvent(event); if (event.type === 'session.shell.ended') schedule(['messages']); return; }
    if (assistantQueue && event.type === 'yuri:assistants-changed' && isNonNegInt(event.body.revision) && event.body.revision > assistantQueueRevision) assistantQueueRevision = event.body.revision;
    if (assistantQueue && (event.type === 'yuri:contact-turn-start' || event.type === 'yuri:contact-turn-end')) {
      assistantQueueEpoch++;
      if (event.type === 'yuri:contact-turn-end') {
        const turnID = text(event.body.turnID), prev = assistantQueue();
        if (prev && turnID === prev.head) assistantQueue.set(null);
        else if (prev && turnID) {
          const removed = [...prev.waiting].find(([, turn]) => turn === turnID);
          if (removed) { const waiting = new Map(prev.waiting); waiting.delete(removed[0]); assistantQueue.set(waiting.size ? { head: prev.head, waiting } : null); }
        }
      }
      schedule(['messages', 'status']);
    }
    const status = eventBusy(event);
    if (status !== undefined && (event.created === undefined || event.created >= latestStatusClock)) {
      idleConfirmed = !status;
      if (status) { invalidateSessionValidation(); if (cacheKey && isSession && warmOpening) pendingRefresh.add('messages'); }
      latestStatusClock = event.created ?? latestStatusClock; liveRevision++;
      setPub({ busy: status, retry: event.type === 'session.retry.scheduled' ? event.body : null });
      if (event.type === 'session.execution.failed' || event.type === 'session.error') {
        const errorObj = record(event.body.error);
        const msg = text(errorObj.message) || text(record(errorObj.data).message) || text(event.body.error) || text(event.body.message);
        setPub({ executionError: msg, ...(msg ? { error: msg } : {}) });
      } else if (event.type === 'session.execution.started' || event.type === 'session.execution.succeeded') setPub({ ...(pub.executionError() ? { error: '' } : {}), executionError: '' });
      if (isSession && TERMINAL_SESSION_EVENTS.has(event.type)) batch(() => { publishStream(); clearStreamingSelection(false); });
      if (isAssistant && event.type === 'yuri:contact-turn-end') {
        const turnID = text(event.body.turnID);
        batch(() => { publishStream(); for (const msgID of [...streamingParts.keys()]) if (!turnID || msgID.startsWith(`${turnID}:bubble:`)) setStreamingPart(msgID, 0, false); });
      }
    }
    if (isSession && isSessionContentEvent(event)) {
      if (event.type === 'session.text.delta' || event.type === 'session.reasoning.delta') pub.retry.set(null);
      const messageID = text(event.body.assistantMessageID);
      if (committedHiddenIDs.has(messageID)) return;
      const previous = streaming.get(messageID)?.message ?? pub.messages().find(m => m.id === messageID), next = applySessionContent(previous, event);
      if (next && next !== previous && cacheKey) { invalidateHistoryValidation(); if (warmOpening) pendingRefresh.add('messages'); }
      batch(() => {
        if (next && next !== previous) { if (event.type.startsWith('session.tool.')) tasksDirty = true; bufferStream(next); }
        const ordinal = typeof event.body.ordinal === 'number' ? event.body.ordinal : 0;
        if (event.type === 'session.text.started' || event.type === 'session.text.delta' && typeof event.body.delta === 'string') setStreamingPart(messageID, ordinal, true);
        else if (event.type === 'session.text.ended') { publishStream(); setStreamingPart(messageID, ordinal, false); }
      });
      if (next && next !== previous && nativeStreamReady && !streamDisconnected && pub.active()) dependencies.onLiveContent?.(event, previous);
      // Mid-lifecycle tool events in OpenCode v2 omit tool names; if input.started was missed, backfill once per phase.
      if (next && event.type.startsWith('session.tool.')) {
        const toolID = text(event.body.id), toolPart = toolID ? next.tools.find(p => p.id === toolID || p.callID === toolID) : undefined;
        if (toolPart && !text(toolPart.name).trim() && !text(toolPart.tool).trim()) {
          const key = `${messageID}:${toolID}:${event.type === 'session.tool.success' || event.type === 'session.tool.failed' ? 'terminal' : event.type === 'session.tool.called' ? 'called' : 'early'}`;
          if (!namelessToolRecoveries.has(key)) { boundedAdd(namelessToolRecoveries, key, 256); schedule(['messages']); }
        }
      }
      // Full-value end events settle parts locally; only execution boundaries reconcile history.
      return;
    }
    if (isSession && event.type.startsWith('session.revert.')) {
      invalidateHistoryMetadata();
      if (pub.committingEdit()) return;
      if (event.type === 'session.revert.staged' && record(event.body.revert).messageID) { try { setRevert(nativeRevertFrom(event.body.revert)); } catch (f) { fail(f); } }
      else if (event.type === 'session.revert.committed' && text(event.body.to)) trimCommitted(text(event.body.to));
      else if (event.type === 'session.revert.committed') resetHistoryForRevert({ repairPending: true, bumpGen: !historyNeedsReset });
      else if (event.type === 'session.revert.cleared') setRevert(null);
      schedule(['messages', 'status']); return;
    }
    if (isSession && event.type === 'session.metadata.updated') { invalidateHistoryMetadata(); return; }
    if (/inbox|permission|form/.test(event.type)) blockingRevision++;
    if (isAssistant && event.type === 'yuri:contact-bubble-delta') {
      const turnID = text(event.body.turnID), index = event.body.bubbleIndex;
      if (turnID && isNonNegInt(index) && typeof event.body.delta === 'string') {
        const messageID = `${turnID}:bubble:${index + 1}`, prev = streaming.get(messageID)?.message ?? pub.messages().find(m => m.id === messageID);
        const next: Message = { id: messageID, role: 'assistant', text: (prev?.text ?? '') + event.body.delta, reasoning: '', tools: [], cards: [], files: [], error: '', contextRaw: { assistantID: target.id, role: 'assistant', turnID, status: 'streaming', createdAt: prev?.contextRaw?.createdAt ?? event.body.occurredAt } };
        batch(() => { if (event.body.delta || event.body.done !== true) bufferStream(next); if (event.body.done === true) { publishStream(); setStreamingPart(messageID, 0, false); } else if (event.body.done === false) setStreamingPart(messageID, 0, true); });
      }
      if (event.body.done === true) schedule(['messages']);
      return;
    }
    if (event.type.includes('inbox')) schedule(['inbox', 'messages']);
    else if (event.type.includes('permission')) schedule(['permissions']);
    else if (event.type.includes('form')) schedule(['forms']);
    else if (event.type === 'yuri:assistants-changed') schedule(['messages', 'status']);
    else if (isSession && (event.type.startsWith('session.execution.') && event.type !== 'session.execution.started' || event.type === 'session.idle' || event.type === 'session.error'))
      nativeStreamReady ? schedule(['messages', 'inbox']) : void load(false, ['messages', 'inbox', 'status'], operationLane);
    else if (!(isSession && (event.type.startsWith('yuri:session-') || IGNORED_SESSION_REFRESH_EVENTS.has(event.type)))) schedule(['messages']);
  }

  const disconnected = remote ? () => {} : host.on('runtime.disconnected', payload => {
    const disconnectedKey = record(payload).key;
    const matchesKey = isSession
      ? disconnectedKey === streamKey
      : disconnectedKey === 'global' || (typeof disconnectedKey === 'string' && disconnectedKey.startsWith('global:'));
    if (!foreground() || !acceptsStream(payload) || !matchesKey) return;
    streamDisconnected = true; nativeStreamReady = false; idleConfirmed = false;
    invalidateHistoryMetadata(); invalidateSessionValidation(); resetAssistantQueue(); pub.streamState.set('disconnected');
    // Preserve last-known activity, but an older in-flight snapshot cannot settle it.
    liveRevision++; blockingRevision++;
  });

  const historySeedCurrent = historyCache.captureRead(cacheKey);
  function seedHistory(snapshot: ReturnType<typeof historyCache.peek>, fromMemory = false) {
    if (!snapshot || !current() || messagesLoaded || pub.messages().length || historyNeedsReset || !snapshot.messages.length && (!fromMemory || !snapshot.complete) || historyRevision && priv.revertSource()?.messageID !== snapshot.revert?.messageID || !historySeedCurrent()) return false;
    batch(() => {
      cursor = snapshot.cursor; messagesLoaded = true;
      // A seed without the latest authored user makes the opening fill grow the newest turn row from its top,
      // which the native List shows as jumps. Such a seed waits for the fill and appears once.
      seedProvisionalIDs = new Set(snapshot.provisional); seedCursorUnknown = snapshot.partial === true;
      authorityMessageIDs = new Set(snapshot.messages.filter(m => !seedProvisionalIDs.has(m.id)).map(m => m.id));
      contactGeneration = snapshot.generation; contactRevision = snapshot.revision ?? -1;
      setPub({ messages: snapshot.messages, more: !snapshot.complete }); if (!historyRevision) priv.revertSource.set(snapshot.revert);
      if (isSession && (!fillInitialContext || snapshot.complete || visibleMessages().some(isAuthoredUser))) pub.historySeedShown.set(true);
    });
    // Deliberately not resolved, not streaming, and no task/status/auto-read admission.
    return true;
  }
  const memoryHistory = historyCache.peek(cacheKey), memoryValidation = historyCache.validation(cacheKey);
  let retainedOpening = seedHistory(memoryHistory, true) && isSession;
  if (retainedOpening && memoryValidation?.generation === operationLane.generation) {
    rememberedRows = pub.messages(); rememberedCursor = cursor; rememberedRevert = priv.revertSource();
    historyValidatedAt = memoryValidation.at; historySWR.markFresh(historyValidatedAt);
  }
  if (!messagesLoaded) void historyCache.read(cacheKey).then(seedHistory).catch(() => {});

  // Narrow the canonical object subscription to its primitive mode before it
  // reaches the lifetime effect; unrelated appearance changes must not reconnect.
  const readMessageStreamTransport = dependencies.messageStreamTransport;
  const messageStreamMode = signal<NativeMessageStreamTransport | null>(readMessageStreamTransport ? null : 'sse');
  if (!detached && !remote && readMessageStreamTransport) effect(() => { const req = readMessageStreamTransport(); untracked(() => { if (messageStreamMode() !== req) messageStreamMode.set(req); }); });
  // Toggling reconnects the stream; the reopening snapshot restores reasoning dropped while hidden.
  const readIncludeReasoning = dependencies.includeReasoning;
  const streamReasoning = signal(true);
  if (!detached && !remote && readIncludeReasoning) effect(() => { const req = readIncludeReasoning(); untracked(() => { if (streamReasoning() === req) return; if (req) invalidateHistoryValidation(); streamReasoning.set(req); }); });

  let activeRemoteUnread: ReturnType<typeof createProjectsUnread> | undefined;
  let wasRemoteViewed = false;
  const remoteViewedNow = () => runtimeForeground() && (dependencies.canMarkRemoteViewed ? dependencies.canMarkRemoteViewed() : pub.active());
  if (!detached && remote) effect(() => {
    const viewedNow = remoteViewedNow();
    untracked(() => {
      if (viewedNow && !wasRemoteViewed && activeRemoteUnread) {
        activeRemoteUnread.read(target.id);
        void activeRemoteUnread.refresh();
      }
      wasRemoteViewed = viewedNow;
    });
  });

  if (!detached) effect(() => {
    priv.laneRevision();
    // Only the most recently mounted chat owns foreground safety polling.
    const visible = chatRuntimeReady() && priv.syncDemand() && runtimeForeground() && isTopChatOwner(), connection = chatConnection(), mode = messageStreamMode(), reasoning = streamReasoning();
    // Leaving keeps the latest displayed window, including rows that arrived over the live stream.
    if (!visible || !connection || !current()) { untracked(() => rememberHistory()); clearStreamingSelection(); cancelTransientWork(); void durable.flush().catch(() => {}); return; }
    activation++;
    const lane = operationLane, ownerID = `chat-${owner}-${activation}`, useChatStream = !remote && isSession && mode !== null;
    const peer = remote && lane.scope ? acquireRemoteSessionWork(lane.scope, remote) : null;
    peerWork?.set(peer);
    nativeStreamReady = false; idleConfirmed = false;
    warmOpening = !!(retainedOpening || (isSession && messagesLoaded && historySWR.isFresh()));
    retainedOpening = false;
    const path = `/api/event?${query(target.directory)}${reasoning ? '' : '&includeReasoning=false'}`;
    const shared = useChatStream && lane.scope ? boundRuntime?.acquireChatStream?.(lane.scope, path, mode, ownerID) : undefined;
    streamKey = shared?.key ?? 'chat';
    if (useChatStream) streamOwnerID = shared?.ownerID ?? ownerID;
    if (isSession) streamDisconnected = !!remote || mode === null;
    pub.streamState.set(!remote && isSession && mode === null ? 'inactive' : 'connecting');
    const relayOpeningTimer = createTimer();
    const loadOpening = () => {
      relayOpeningTimer.clear(); if (startRelayOpening === loadOpening) startRelayOpening = undefined;
      untracked(() => { if (!laneForeground(lane)) return; void loadSnapshot(false, allChatDomains, lane, warmOpening); if (goalObservers) void goalCore.refresh(); });
    };
    if (connection.transport === 'relay' && useChatStream && !messagesLoaded) {
      // A snapshot dispatched after the first ready needs no second fetch for an initial gap.
      startRelayOpening = loadOpening; relayOpeningTimer.schedule(loadOpening, 100);
    } else loadOpening();
    const remoteViewed = () => laneForeground(lane) && untracked(remoteViewedNow);
    const remoteUnread = remote ? createProjectsUnread({
      request: lane.request,
      current: () => laneForeground(lane),
      viewed: () => remoteViewed() ? target.id : null,
      publish: () => {},
    }) : undefined;
    activeRemoteUnread = remoteUnread;
    if (remoteUnread) {
      const viewedAtStart = remoteViewed();
      wasRemoteViewed = viewedAtStart;
      if (viewedAtStart) remoteUnread.read(target.id);
      void remoteUnread.refresh();
    }
    const remoteLease = remote ? createRemoteChatStream(target, lane.releaseRequest, {
      current: () => laneForeground(lane), receive: receiveEvent,
      failed: f => { fail(f); if (remoteLease?.isRevoked()) retireAuthority(); },
      state: state => untracked(() => {
        nativeStreamReady = state === 'live'; streamDisconnected = !nativeStreamReady; pub.streamState.set(state);
        if (nativeStreamReady) { publishStream(); schedule(); refreshGoalIfObserved(); retryFailedActivity(); } else { liveRevision++; blockingRevision++; }
      }),
    }) : undefined;
    const stopRemoteObservation = remote && lane.scope && remoteLease ? observeRemoteEvents(lane.scope, remote, {
      onEvent: raw => {
        const remoteType = text(raw.payload.type).replace(/\.\d+$/, '');
        if (remoteUnread && (remoteType === 'yuri:session-unread-changed' || remoteType === 'session-unread-changed' || remoteType === 'session.idle' || remoteType.startsWith('session.execution.'))) {
          void remoteUnread.refresh();
        }
        remoteLease.receive(raw);
      },
      onConnected: () => {
        if (remoteUnread && remoteViewed()) void remoteUnread.refresh();
        remoteLease.recover();
      },
      onDisconnected: remoteLease.disconnect,
      onHostStatus: remoteLease.hostStatus,
    }) : undefined;
    const streamActivation = activation;
    const chatStreamGuard = () => useChatStream && laneCurrent(lane) && activation === streamActivation;
    const chatStreamRetry = createBackoffRetry(1000, 30_000, async () => {
      try {
        if (shared) await shared.start();
        else await native('runtime.stream', { path, key: 'chat', ownerID, mode, ...(lane.scope ? { expectedHost: lane.scope } : {}) });
      }
      catch (f) { if (chatStreamGuard()) { streamDisconnected = true; pub.streamState.set('disconnected'); fail(f); } throw f; }
    });
    if (shared?.ready) untracked(() => receiveEvent({ key: 'chat', type: 'reconnected', body: {}, directory: '' }));
    if (useChatStream) void chatStreamRetry.attempt(chatStreamGuard);
    retryFailedActivity();
    let observedRevision = streamRevision, quietPolls = 0;
    const interval = setInterval(() => {
      if (!laneForeground(lane)) return;
      if (remote ? nativeStreamReady : chatOnline() || nativeStreamReady) retryFailedActivity();
      if (flight || olderFlight || refreshTimer.active()) return;
      // A desktop stream can silently stall while status requests still succeed.
      const live = isSession && pub.busy() && nativeStreamReady && !streamDisconnected;
      quietPolls = shared && live && observedRevision === streamRevision ? quietPolls + 1 : 0;
      observedRevision = streamRevision;
      const probe = quietPolls >= 5;
      if (probe) quietPolls = 0;
      void loadSnapshot(false, live && !probe ? liveChatDomains : allChatDomains, lane, !!cacheKey && isSession);
    }, 4000);
    return () => {
      relayOpeningTimer.clear(); chatStreamRetry.clear(); initialHistoryTimer.clear();
      if (startRelayOpening === loadOpening) startRelayOpening = undefined;
      if (activeRemoteUnread === remoteUnread) activeRemoteUnread = undefined;
      remoteUnread?.dispose(); remoteLease?.close(); stopRemoteObservation?.();
      peerWork?.set(null); peer?.release();
      streamOwnerID = undefined;
      nativeStreamReady = false; resetAssistantQueue();
      void durable.flush().catch(() => {}); activation++; pub.streamState.set('inactive');
      cancelTransientWork(); clearStreamingSelection(); clearInterval(interval); refreshTimer.clear(); deltaTimer.clear();
      if (shared) shared.release();
      else if (useChatStream) void native('runtime.stop', { key: 'chat', ownerID, ...(lane.scope ? { expectedHost: lane.scope } : {}) }).catch(f => { if (laneCurrent(lane)) fail(f); });
    };
  });

  // Display→overview changes retain one existing stream/poll owner while UI actions become inactive.
  if (!detached) effect(() => {
    const active = pub.active();
    const req = active || pub.syncActive();
    untracked(() => {
      if (active && !boundRuntime && chatOwners().at(-1) !== owner) {
        chatOwners.set([...chatOwners().filter(v => v !== owner), owner]);
      }
      if (!req) cancelTransientWork();
      if (priv.syncDemand() !== req) priv.syncDemand.set(req);
    });
  });
  if (fillInitialContext) effect(() => { if (pub.active()) untracked(() => { loadInitialHistory(operationLane); }); });
  void durable.ready.then(async () => {
    if (!laneCurrent(initialOperationLane)) return;
    if (queueEdit()) await recoverQueueEdit(initialOperationLane);
    if (laneCurrent(initialOperationLane) && pendingSend()) await recoverPendingSend();
  }).catch(fail);

  function close() {
    initialHistoryTimer.clear(); rememberHistory(); historyCache.flushDurable(cacheKey);
    historyPresentationListener = undefined; previousHistoryPresentation = undefined; messageCommitListeners.clear();
    void durable.close().catch(() => {}); operationLane.history.close(); alive = false; activityFill.cancel(true);
    goalCore.retire(); batch(() => { setPub({ stagedEdit: null, committingEdit: null }); setInt({ taskSnapshot: [], resolvedAuthority: false }); });
    clearStreamingSelection(); chatAuthorityRetirements.delete(retireAuthority); chatOperationResumptions.delete(rebuildOperationLane);
    unsubscribe(); disconnected(); refreshTimer.clear(); deltaTimer.clear();
  }
  function dispose() {
    if (pageDisposed) return;
    pageDisposed = true; setPub({ active: false, syncActive: false });
    if (!detached) chatOwners.set(chatOwners().filter(v => v !== owner));
    if (!firstSendLease) close();
  }
  function retainFirstSend(inputID: string, leaseCurrent: () => boolean) {
    if (firstSendLease || !alive || !isSession || !leaseCurrent()) throw new Error('first_send_scope_unavailable');
    const lease = { inputID, current: leaseCurrent }; firstSendLease = lease;
    return () => { if (firstSendLease !== lease) return; firstSendLease = undefined; if (pageDisposed) close(); else if (!foreground()) goalCore.cancel(); };
  }
  if (!detached) cleanup(dispose);

  return {
    ...pub, sessionWork: chatSessionWork, scopedChatTarget, captureOperation, initialHistoryPending, historyDisplayable, historyActionStorageKey, draftRevision: durable.draftRevision,
    compact, prepareHistoryAction, historyActionSnapshot, captureAttachment, removeAttachment: durable.removeAttachment,
    editAttachmentCitations: durable.editAttachmentCitations, canSend, sendAdmission, subagentPromptReadOnly, authorityRetired, rebuildOperationLane, goal, tasks,
    activityMaterialization, observeMessageCommits, observeSessionEvents, get messageScope() { priv.laneRevision(); return messageScope; },
    messagesResolved, streamingMessageIDs, visibleMessages, presentedMessages, queuedAssistantTurn,
    revert, clearStagedEdit, historyBusy, historyBoundaryMissing, refreshHistory,
    readSessionRecord: (reuseFreshMs?: number) => readSessionRecord(operationLane, current, reuseFreshMs ? { reuseFreshMs } : undefined),
    loadCommands, command, draft, references: durable.references, referenceDocument: durable.document, referenceScope: durable.scope,
    setReferenceDocument, applyPastedContent, setDraftText, insertReference, attachments, pendingSend, queueEdit,
    editInbox, cancelInbox, steerInbox, reorderInbox, recoverQueueEdit, discardQueueEdit, recoverPendingSend, editPendingSend, pendingPreview,
    draftReady: durable.ready, draftStatus: durable.status, draftError: durable.error, flushDraft: durable.flush, restoreDraft: durable.restore, retryDraft: durable.retry,
    load, loadOlder, send, retrySend, stop, replyPermission, replyForm, cancelForm, replyQuestion, dismissQuestion, retainFirstSend, dispose,
  };
}
