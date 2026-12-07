import { batch, cleanup, effect, host, lifecycle, signal, Storage, untracked } from 'nsh';
import { assistantPath, bindRemoteRequest, bindRequest, connectionSnapshotFrom, connections, native, observeRemoteEvents, query, sessionDraftHost, sessionPath, type ConnectionSnapshot, type NativeMessageStreamTransport, type RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { createRemoteChatStream } from './remote-chat-stream';
import { openDraft, sameAttachment } from './drafts';
import { contactSendParts, localAttachmentURI, pickedAttachmentsFrom, sessionFiles, validateSessionDraftFiles } from './attachments';
import { inboxDraft } from './inbox';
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
import type { HistoricalChange } from './chat-changes-model';
import { nativeCatalogCache } from './catalog-cache';
import { flushPersistedCatalog, hydratePersistedCatalog, retirePersistedCatalogAuthorization } from './catalog-persistence';
import { createReadSWR } from './read-swr';
import { sessionCatalogFrom, type SessionCatalogIssues } from './session-catalog';
import type { NativeHistoryPresentation } from './history-presentation';
import { hasEnoughInitialContext, isAuthoredUser } from './history-context';
import { createActivityMaterializer, materializedActivityMessage } from './transcript-materialization';
import { createGoalController, createGoalTransport, planGoalSubmission, type GoalArmSnapshot, type GoalCommandResult } from './chat-goal-model';
import { createTasksProjection, type NativeTask } from './chat-tasks-model';
import { createProjectsAttentionSource, isProjectsAttentionEvent, projectsAttention } from './projects-attention';
import { createSessionWork, emptySessionWork } from './session-work';
import { t } from './i18n';
import { createErrorFeedback, feedbackErrorKey, type ErrorFeedback } from './error-feedback';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { sameReferenceScope, validateNativeReferences, type ReferenceCandidate, type ReferenceScope, type ScopedReferenceDocument } from './composer-references';
import { activeFrom, applySessionContent, eventBusy, eventSessionID, id, inboxFrom, isSessionContentEvent, list, mergeMessages, messageFrom, messagesFrom, projectsFrom, record, rowsFrom, runtimeEventFrom, sessionTitleUpdate, sessionWorkLifecycleEvent, slashCommand, text, unwrap, type Attachment, type ChatTarget, type CompiledSubmission, type Connection, type FormAnswer, type Message, type Project, type Row, type RuntimeEvent, type Session, type Submission } from './model';
import { messageWithComposerQuotes } from '../ui/src/stores/composerQuotes';
import { answersToFormAnswer } from '../ui/src/sync/question-form';
import { isQuestionRequestNotFound } from './question-model';
import { assistantQueueFrom, queuedAssistantMessage, type AssistantQueue } from './assistants-presentation';
import { compareContactMessageKeyset, isContactVisiblePart } from '../ui/src/queries/assistantContactMessages';
import { parseAssistantReadPosition, parseAssistantReadResponse, type AssistantReadPosition } from '../ui/src/queries/assistantDTO';

const notificationCatalogAuthority = signal<NotificationCatalogState>({ scope: null, refreshGeneration: 0, complete: false, domains: { projects: 'unknown', sessions: 'unknown', bots: 'unknown', tasks: 'unknown' }, error: null });
const catalogSources: { projects?: readonly Project[]; sessions?: readonly Session[]; bots?: readonly Row[]; tasks?: readonly Row[] } = {};
function notificationCatalogState(): NotificationCatalogState {
  const receipt = notificationCatalogAuthority();
  if (!receipt.complete) return receipt;
  const changed = { projects: catalogSources.projects !== app.projects(), sessions: catalogSources.sessions !== app.sessions(), bots: catalogSources.bots !== app.bots(), tasks: catalogSources.tasks !== app.tasks() };
  if (!changed.projects && !changed.sessions && !changed.bots && !changed.tasks) return receipt;
  const status = { ...receipt.domains };
  for (const domain of domains) if (changed[domain]) status[domain] = 'unknown';
  return { ...receipt, domains: status, complete: false };
}
export const app = {
  connections: signal<Connection[]>([]), connection: signal<Connection | null>(null),
  runtimeScope: signal<RuntimeScope | null>(null),
  hostDisplayRevision: signal(0),
  notificationCatalog: notificationCatalogState,
  projects: signal<Project[]>([]), activeProjectId: signal<string | null>(null), sessions: signal<Session[]>([]), bots: signal<Row[]>([]), tasks: signal<Row[]>([]),
  botsEnabled: signal(false),
  tab: signal(0), error: signal(''), loading: signal(false), online: signal(false), connectionsReady: signal(false), authExpired: signal(false), relayAuthFailed: signal(false), everConnectedForHost: signal(false),
};
let generation = 0, connectionRead = 0, reconnectPending = false;
let pendingRetirement: 'suspend' | 'host' | undefined;
const chatAuthorityRetirements = new Set<(reason?: 'suspend' | 'host') => void>();
const chatOperationResumptions = new Set<() => boolean>();
const runtimeReady = signal(false);
export const sessionWork = signal(emptySessionWork);
let globalDisconnected = false, connectivityRevision = 0;
function acceptsRootStream(payload: unknown, scope: RuntimeScope | null) {
  try { return sameRuntimeScope(runtimeScopeFrom(record(payload).expectedHost), scope); }
  catch { return false; }
}
let refreshFlight: Promise<void> | undefined;
type Domain = 'projects' | 'sessions' | 'bots' | 'tasks';
export type NotificationCatalogScope = Readonly<{ hostID: string; generation: number }>;
type CatalogAuthorityScope = NotificationCatalogScope & Readonly<{ authorizationID: string | null; runtimeScope: RuntimeScope | null }>;
export type NotificationCatalogState = Readonly<{
  scope: CatalogAuthorityScope | null; refreshGeneration: number; complete: boolean;
  domains: Readonly<Record<Domain, 'unknown' | 'pending' | 'complete' | 'failed'>>; error: string | null;
  sessionIssues?: SessionCatalogIssues;
}>;
let catalogRefreshGeneration = 0;
const catalogDomainRevisions: Record<Domain, number> = { projects: 0, sessions: 0, bots: 0, tasks: 0 };
const dirtyDomains = new Set<Domain>();
const domains: Domain[] = ['projects', 'sessions', 'bots', 'tasks'];
export const epoch = () => generation;
export const isCurrentHostScope = (captured: number, hostID: string) => !switching && captured === generation && app.connection()?.id === hostID;
export const captureHostRequest = () => bindRequest(app.runtimeScope());
/** Replace only a page's operation object after confirmed foreground adoption. */
export function captureHostOperation(remote?: RemoteRuntimeTarget) {
  const scope = runtimeScopeFrom(app.runtimeScope()), captured = generation, connection = app.connection();
  const hostID = connection?.id, origin = connection?.url, authorizationID = connection?.authorizationID;
  const admitted = runtimeReady() && !switching && lifecycle() === 'active' && !!connection;
  const current = () => admitted && runtimeReady() && !switching && lifecycle() === 'active' && captured === generation
    && hostID === app.connection()?.id && origin === app.connection()?.url && authorizationID === app.connection()?.authorizationID && sameRuntimeScope(scope, app.runtimeScope());
  const send = remote ? bindRemoteRequest(scope, remote) : bindRequest(scope);
  return Object.freeze({ scope, generation: captured, current,
    request: async (path: string, method = 'GET', body?: unknown) => {
      if (!current()) throw new Error('host_operation_stale');
      const value = await send(path, method, body);
      if (!current()) throw new Error('host_operation_stale');
      return value;
    },
  });
}
function currentCatalogScope(): CatalogAuthorityScope | null {
  const connection = app.connection();
  return connection ? { hostID: connection.id, generation, authorizationID: typeof connection.authorizationID === 'string' ? connection.authorizationID : null, runtimeScope: app.runtimeScope() } : null;
}
function sameCatalogScope(left: CatalogAuthorityScope | null, right: CatalogAuthorityScope | null) {
  return !!left && !!right && left.hostID === right.hostID && left.generation === right.generation && left.authorizationID === right.authorizationID && sameRuntimeScope(left.runtimeScope, right.runtimeScope);
}
function retireCatalog() {
  catalogRefreshGeneration++;
  for (const domain of domains) catalogDomainRevisions[domain]++;
  notificationCatalogAuthority.set({ scope: null, refreshGeneration: catalogRefreshGeneration, complete: false, domains: { projects: 'unknown', sessions: 'unknown', bots: 'unknown', tasks: 'unknown' }, error: null });
}
function invalidateCatalog(changed: readonly Domain[]) {
  if (!changed.length) return;
  const previous = app.notificationCatalog(), next = { ...previous.domains };
  for (const domain of changed) { catalogDomainRevisions[domain]++; next[domain] = 'unknown'; }
  notificationCatalogAuthority.set({ ...previous, domains: next, complete: false });
}
/** One attempt through the existing root writer; no independent transport, timer or retry loop. */
export async function awaitNotificationCatalogReady(scope: NotificationCatalogScope | null, current: () => boolean): Promise<void> {
  const expected = scope && { ...scope };
  const captured = currentCatalogScope();
  const valid = () => !!expected && !!captured && current() && runtimeReady() && !switching && lifecycle() === 'active'
    && expected.hostID === captured.hostID && expected.generation === captured.generation && sameCatalogScope(captured, currentCatalogScope());
  if (!valid()) throw new Error('notification_catalog_stale');
  if (!captured!.runtimeScope || !captured!.authorizationID || !/^[a-zA-Z0-9_-]{1,128}$/.test(captured!.authorizationID) || captured!.authorizationID === 'legacy') throw new Error('notification_catalog_unsupported');
  const before = app.notificationCatalog();
  const ready = before.complete && sameCatalogScope(before.scope, captured) && before.refreshGeneration === catalogRefreshGeneration && !dirtyDomains.size;
  const pending = refreshFlight ?? (ready ? undefined : refresh());
  if (pending) { try { await pending; } catch { /* The receipt below distinguishes failure from successful empty authority. */ } }
  if (!valid()) throw new Error('notification_catalog_stale');
  const receipt = app.notificationCatalog();
  if (!sameCatalogScope(receipt.scope, captured) || !receipt.complete || receipt.refreshGeneration !== catalogRefreshGeneration || dirtyDomains.size || domains.some(domain => receipt.domains[domain] !== 'complete')) throw new Error('notification_catalog_incomplete');
}
/** Root calls after adopting the foreground snapshot; does not remount Chat/UI/drafts. */
export function resumeChatOperations() { let resumed = 0; for (const resume of chatOperationResumptions) if (resume()) resumed++; return resumed; }
export const rootErrorFeedback = signal<ErrorFeedback | null>(null);
export const rootErrorActions = createErrorFeedback({ read: rootErrorFeedback, write: value => { rootErrorFeedback.set(value); app.error.set(value?.message ?? ''); } });
let captureFeedbackPage: (() => () => boolean) | undefined;
export function registerFeedbackPageOwner(capture: () => () => boolean) {
  captureFeedbackPage = capture;
  return () => { if (captureFeedbackPage === capture) captureFeedbackPage = undefined; };
}
function feedbackOwner() {
  const captured = generation, scope = app.runtimeScope(), connection = app.connection();
  return () => captured === generation && sameRuntimeScope(scope, app.runtimeScope()) && connection === app.connection() && lifecycle() === 'active';
}
export const report = (error: unknown, options: { current?: () => boolean; retry?: () => Promise<unknown> } = {}) => rootErrorActions.publish(t(feedbackErrorKey(error)), options.current ?? feedbackOwner(), options.retry);
/** Cleanup survives its page; admission still belongs to the original native lease and exact retirement owner. */
export function reportOwnedError(error: unknown, owner: Readonly<{ scope: RuntimeScope | null; current: () => boolean; retry?: () => Promise<unknown> }>, messageKey?: I18nKey) {
  const scope = runtimeScopeFrom(owner.scope);
  const current = () => !!scope && sameRuntimeScope(scope, app.runtimeScope()) && lifecycle() === 'active' && owner.current();
  rootErrorActions.publish(t(messageKey ?? feedbackErrorKey(error)), current, owner.retry);
}
export async function run(work: () => Promise<unknown>, options: { retry?: () => Promise<unknown>; current?: () => boolean } = {}) {
  const owner = feedbackOwner(), page = options.current ?? captureFeedbackPage?.() ?? (() => true), current = () => owner() && page();
  const previous = rootErrorFeedback();
  try {
    const result = await work();
    if (current() && previous?.retry === work) rootErrorActions.resolve(previous.id);
    return result;
  } catch (error) {
    rootErrorActions.publish(t(feedbackErrorKey(error)), current, options.retry);
  }
}
/** Call with forceReconnect only after native connection.connect succeeds. */
export async function loadConnections(options: { forceReconnect?: boolean } = {}) {
  if (options.forceReconnect) {
    // Native may have replaced credentials without changing public id/url.
    // Fence old work immediately, even while the public snapshot is loading.
    retireRuntimeAuthority();
  }
  const read = ++connectionRead;
  const saved = await connections();
  if (read !== connectionRead || lifecycle() !== 'active') return;
  adoptConnections(saved);
}
function resetHostDisplay() {
  sessionWork.set(emptySessionWork);
  app.hostDisplayRevision.set(app.hostDisplayRevision() + 1);
}
function retireRuntimeAuthority(reason: 'suspend' | 'host' = 'host') {
  batch(() => {
    rootErrorActions.retire();
    generation++; connectionRead++;
    if (reason === 'host') { historyCache.clearMemory(); nativeCatalogCache.clear(); }
    retireCatalog();
    chatAuthorityRetirements.forEach(retire => retire(reason));
    connectivityRevision++; globalDisconnected = false;
    pendingRetirement = reason;
    reconnectPending = true; refreshFlight = undefined; dirtyDomains.clear();
    runtimeReady.set(false); app.runtimeScope.set(null); app.online.set(false); app.loading.set(false);
    if (reason === 'host') {
      resetHostDisplay();
      app.authExpired.set(false); app.relayAuthFailed.set(false); app.everConnectedForHost.set(false);
    } else if (sessionWork().authoritative) {
      sessionWork.set({ ...sessionWork(), authoritative: false });
    }
  });
}
function adoptConnections(saved: ConnectionSnapshot) {
  const next = saved.connections.find(c => c.id === saved.selected) ?? null;
  const previous = app.connection();
  const changed = previous?.id !== next?.id || previous?.url !== next?.url;
  const authorizationChanged = previous?.authorizationID !== next?.authorizationID;
  const authorityChanged = changed || authorizationChanged || !sameRuntimeScope(saved.runtimeScope, app.runtimeScope());
  const sameHostResume = reconnectPending && pendingRetirement === 'suspend' && !changed && !authorizationChanged;
  batch(() => {
    if (authorityChanged) {
      rootErrorActions.retire();
      if (!sameHostResume) {
        if (pendingRetirement !== 'host') resetHostDisplay();
        historyCache.clearMemory(); nativeCatalogCache.clear();
      }
      if (!reconnectPending) { generation++; retireCatalog(); chatAuthorityRetirements.forEach(retire => retire()); }
      else if (changed || authorizationChanged) chatAuthorityRetirements.forEach(retire => retire('host'));
      connectivityRevision++; globalDisconnected = false; refreshFlight = undefined; dirtyDomains.clear();
      if (changed || authorizationChanged) {
        app.projects.set([]); app.activeProjectId.set(null); app.sessions.set([]); app.bots.set([]); app.botsEnabled.set(false); app.tasks.set([]);
        app.authExpired.set(false); app.relayAuthFailed.set(false); app.everConnectedForHost.set(false);
      }
      app.online.set(false); app.loading.set(false);
    }
    app.connections.set(saved.connections);
    if (!sameRuntimeScope(saved.runtimeScope, app.runtimeScope())) app.runtimeScope.set(saved.runtimeScope);
    if (!sameHostResume && (changed || authorityChanged || reconnectPending)) app.connection.set(next ? { ...next } : null);
    app.connectionsReady.set(true); reconnectPending = false; pendingRetirement = undefined; runtimeReady.set(true);
  });
  void hydratePersistedCatalog(next);
}
let switching = false;
export async function switchConnection(connectionID: string) {
  if (switching) throw new Error('Connection switch in progress');
  // Native select stops every stream, including when selecting the same id.
  if (app.connection()?.id === connectionID) return;
  switching = true;
  const read = ++connectionRead;
  try {
    // Native selection is atomic; failed selection preserves the previous view.
    const saved = connectionSnapshotFrom(await native('connection.select', { id: connectionID }));
    if (read !== connectionRead || lifecycle() !== 'active') throw new Error('Connection changed');
    switching = false;
    adoptConnections(saved);
    await refresh();
  } catch (failure) {
    // Native selection can stop streams before rejecting an invalid saved id.
    // Rebind the preserved connection without discarding its snapshots.
    switching = false;
    // Re-read Native's actual lease; never synthesize one or clone the old
    // connection merely to make subscribers restart after a failed selection.
    if (read === connectionRead && lifecycle() === 'active') await loadConnections().catch(() => {});
    throw failure;
  } finally { switching = false; }
}
export async function disconnectConnection() {
  if (switching) throw new Error('Connection switch in progress');
  switching = true;
  const read = ++connectionRead;
  try {
    const saved = connectionSnapshotFrom(await native('connection.disconnect'));
    if (read !== connectionRead || lifecycle() !== 'active') return;
    switching = false;
    adoptConnections(saved);
  } finally { switching = false; }
}
export async function refresh() {
  if (!runtimeReady() || lifecycle() !== 'active' || !app.connection()) return;
  if (refreshFlight) return refreshFlight;
  const started = generation;
  const request = captureHostRequest();
  const scope = currentCatalogScope(), turn = ++catalogRefreshGeneration;
  const connectivityAtStart = connectivityRevision;
  const selected = dirtyDomains.size ? [...dirtyDomains] : domains;
  dirtyDomains.clear();
  const previousCatalog = app.notificationCatalog();
  const status: Record<Domain, 'unknown' | 'pending' | 'complete' | 'failed'> = sameCatalogScope(scope, previousCatalog.scope) ? { ...previousCatalog.domains } : { projects: 'unknown', sessions: 'unknown', bots: 'unknown', tasks: 'unknown' };
  const revisions = { ...catalogDomainRevisions };
  let sessionIssues = sameCatalogScope(scope, previousCatalog.scope) ? previousCatalog.sessionIssues : undefined;
  selected.forEach(domain => { status[domain] = 'pending'; });
  notificationCatalogAuthority.set({ scope, refreshGeneration: turn, complete: false, domains: { ...status }, error: null, ...(sessionIssues ? { sessionIssues } : {}) });
  const catalogCurrent = () => started === generation && !switching && runtimeReady() && turn === catalogRefreshGeneration && sameCatalogScope(scope, currentCatalogScope());
  const connectivityCurrent = () => catalogCurrent() && connectivityAtStart === connectivityRevision && !globalDisconnected;
  app.loading.set(true);
  const flight = (async () => {
    const results = await Promise.allSettled(selected.map(async domain => {
      try {
      if (domain === 'projects') {
        const raw = record(unwrap(await request('/api/config/settings')));
        if (!Array.isArray(raw.projects) || raw.partial === true || raw.complete === false || raw.projects.some(value => !text(record(value).id) || !text(record(value).path))) throw new Error('Invalid projects catalog');
        const value = projectsFrom(raw);
        if (started === generation && !switching) { app.projects.set(value); app.activeProjectId.set(text(raw.activeProjectId) || null); catalogSources.projects = value; }
        if (connectivityCurrent()) batch(() => {
          app.authExpired.set(false);
          app.relayAuthFailed.set(false);
          app.everConnectedForHost.set(true);
          app.online.set(true);
        });
      } else if (domain === 'sessions') {
        const raw = await request('/api/yuri/session-index');
        if (catalogCurrent()) {
          const value = sessionCatalogFrom(raw, app.sessions());
          app.sessions.set(value.sessions); catalogSources.sessions = value.sessions; sessionIssues = value.issues;
          if (!value.complete) { status.sessions = catalogDomainRevisions.sessions === revisions.sessions ? 'failed' : 'unknown'; return; }
        }
      } else if (domain === 'bots') {
        const value = record(await request('/api/yuri/assistants/snapshot'));
        if (!Array.isArray(value.assistants) || value.partial === true || value.complete === false || value.assistants.some(item => !text(record(item).id))) throw new Error('Invalid assistants snapshot');
        if (started === generation && !switching) {
          const rows = list(value.assistants);
          batch(() => {
            app.bots.set(rows);
            app.botsEnabled.set(value.enabled === true);
            catalogSources.bots = rows;
          });
        }
      } else {
        const value = record(await request('/api/yuri/scheduled-tasks'));
        if (!Array.isArray(value.tasks) || value.partial === true || value.complete === false || value.failedProjectIds !== undefined && !Array.isArray(value.failedProjectIds)
          || value.tasks.some(item => !text(record(item).projectId) || !text(record(record(item).task).id))) throw new Error('Invalid scheduled tasks snapshot');
        if (started === generation && !switching) {
          const failed = new Set(Array.isArray(value.failedProjectIds) ? value.failedProjectIds : []);
          app.tasks.set([...list(value.tasks), ...app.tasks().filter(item => failed.has(item.projectId))]);
          if (failed.size) throw new Error('部分项目的定时任务未能加载');
          catalogSources.tasks = app.tasks();
        }
      }
        status[domain] = catalogDomainRevisions[domain] === revisions[domain] ? 'complete' : 'unknown';
      } catch (failure) { status[domain] = catalogDomainRevisions[domain] === revisions[domain] ? 'failed' : 'unknown'; throw failure; }
    }));
    if (started !== generation) return;
    for (const domain of domains) if (catalogDomainRevisions[domain] !== revisions[domain]) status[domain] = 'unknown';
    if (catalogCurrent()) {
      const failed = results.find(result => result.status === 'rejected');
      notificationCatalogAuthority.set({ scope, refreshGeneration: turn, complete: !dirtyDomains.size && domains.every(domain => status[domain] === 'complete'), domains: { ...status },
        error: failed?.status === 'rejected' ? failed.reason instanceof Error ? failed.reason.message : String(failed.reason) : null,
        ...(sessionIssues ? { sessionIssues } : {}) });
    }
    if (connectivityCurrent()) {
      const anyFulfilled = results.some(result => result.status === 'fulfilled');
      const settings = results[selected.indexOf('projects')];
      const settingsStatus = settings?.status === 'rejected' ? (settings.reason as { status?: unknown } | null)?.status : undefined;
      batch(() => {
        if (settingsStatus === 401 || settingsStatus === 403) {
          app.authExpired.set(true);
          app.relayAuthFailed.set(false);
        }
        const online = anyFulfilled && !app.authExpired() && !app.relayAuthFailed();
        if (online) app.everConnectedForHost.set(true);
        app.online.set(online);
      });
    }
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  })();
  refreshFlight = flight;
  try { await flight; }
  finally {
    if (started === generation) {
      refreshFlight = undefined; app.loading.set(false);
      if (dirtyDomains.size) void run(refresh, { retry: refresh, current: () => true });
    }
  }
}
export async function createSession(project: Project): Promise<ChatTarget> {
  const started = generation;
  const request = captureHostRequest();
  const value = record(unwrap(await request('/api/session', 'POST', { location: { directory: project.path } })));
  if (started !== generation) throw new Error('Connection changed');
  if (!text(value.id)) throw new Error('Server returned no session ID');
  return { kind: 'session', id: text(value.id), title: text(value.title) || project.name, directory: project.path };
}
function catalogDomains(event: RuntimeEvent): Domain[] {
  if (event.key !== 'global') return [];
  if (event.type === 'yuri:assistants-changed') return ['bots'];
  if (event.type === 'yuri:session-index-changed') return ['sessions'];
  if (event.type === 'yuri:project-order-changed' || event.type === 'yuri:worktree-topology-changed') return ['projects'];
  return [];
}
/** Root observer: catalog scheduling excludes token/status traffic; attention has a separate cheap gate. */
export function observeRuntime(onChange: () => void, onEvent?: (event: RuntimeEvent, scope: { hostID: string; generation: number }) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attentionScope: string | undefined;
  const makeAttentionSource = () => createProjectsAttentionSource({ attention: projectsAttention, sessions: () => app.sessions(), request: captureHostRequest(), syncUnread: true,
    workSession: id => sessionWork().identities.get(id),
    onUnreadWriteFailure: failure => report(failure),
    current: key => runtimeReady() && !switching && lifecycle() === 'active' && key === JSON.stringify([generation, app.connection()?.id]),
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
  const stop = host.on('runtime.event', payload => {
    if (!runtimeReady() || switching || lifecycle() !== 'active' || !acceptsRootStream(payload, app.runtimeScope())) return;
    const event = runtimeEventFrom(payload);
    if (!event) return;
    if (onEvent && !switching) {
      const hostID = app.connection()?.id;
      if (hostID) { try { onEvent(event, { hostID, generation }); } catch (error) { report(error); } }
    }
    const attentionEvent = sessionWorkLifecycleEvent(event);
    if (!switching && isProjectsAttentionEvent(attentionEvent)) {
      const key = syncAttentionScope();
      if (key) { attentionSource.setActive(key, true); attentionSource.accept(key, attentionEvent); }
    }
    const changed = catalogDomains(event);
    if (!changed.length) return;
    invalidateCatalog(changed);
    changed.forEach(domain => dirtyDomains.add(domain));
    if (timer) return;
    const started = generation;
    timer = setTimeout(() => { timer = undefined; if (started === generation && lifecycle() === 'active') onChange(); }, 120);
  });
  effect(() => { app.connection(); runtimeReady(); const active = lifecycle() === 'active'; untracked(() => { const key = syncAttentionScope(); attentionSource.setActive(key, active && !switching); }); });
  cleanup(() => { stop(); if (timer) clearTimeout(timer); attentionSource.dispose(); if (attentionScope) projectsAttention.retire(attentionScope); });
}
export function runtimeLifecycle() {
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeDelay = 300;
  const clearResumeTimer = () => { if (resumeTimer !== undefined) { clearTimeout(resumeTimer); resumeTimer = undefined; } };
  cleanup(clearResumeTimer);
  effect(() => {
    const active = lifecycle() === 'active';
    untracked(() => {
      // Pending history disk writes commit before suspension retires their runtime currency.
      if (!active) { clearResumeTimer(); resumeDelay = 300; historyCache.flushDurable(); flushPersistedCatalog(); if (runtimeReady() || !reconnectPending) retireRuntimeAuthority('suspend'); return; }
      if (!runtimeReady()) {
        const scheduleResumeRetry = () => {
          if (runtimeReady() || lifecycle() !== 'active' || resumeTimer !== undefined) return;
          const wait = resumeDelay;
          resumeDelay = Math.min(resumeDelay * 2, 10_000);
          resumeTimer = setTimeout(() => {
            resumeTimer = undefined;
            if (!runtimeReady() && lifecycle() === 'active') void attemptResume();
          }, wait);
        };
        const attemptResume = async () => {
          clearResumeTimer();
          try {
            await loadConnections(); resumeChatOperations();
            if (runtimeReady()) { resumeDelay = 300; return; }
          } catch {
            // Transient foreground handoff failure must keep retrying until runtimeReady recovers.
          }
          // A superseded or failed read returns without adopting; never leave the runtime fenced.
          scheduleResumeRetry();
        };
        void attemptResume();
      }
    });
  });
  // Chat lanes suspended by a background retirement rebuild whenever the runtime
  // becomes ready again, regardless of which load adopted the connection.
  effect(() => {
    const ready = runtimeReady(), active = lifecycle() === 'active';
    if (ready && active) untracked(() => { resumeChatOperations(); });
  });
  effect(() => {
    const active = lifecycle() === 'active';
    const connection = app.connection();
    const ready = runtimeReady(), scope = app.runtimeScope();
    if (!active || !ready || !connection) return;
    const captured = generation;
    let alive = true;
    const current = () => alive && runtimeReady() && captured === generation && sameRuntimeScope(scope, app.runtimeScope()) && !switching && lifecycle() === 'active';
    const work = createSessionWork({ current, request: bindRequest(scope), publish: value => sessionWork.set(value), previous: untracked(sessionWork) });
    effect(() => { const sessions = app.sessions(); untracked(() => work.setCatalog(sessions)); });
    void work.refresh();
    // A mounted home can keep displaying its snapshot while the stream opens.
    // Keep an HTTP fallback in case the event endpoint is slow or unavailable.
    const readCatalog = () => { if (current()) void run(refresh, { retry: refresh, current }); };
    const catalogFallback = untracked(app.everConnectedForHost) ? setTimeout(readCatalog, 250) : undefined;
    let transportOpened = false;
    const disconnected = host.on('runtime.disconnected', payload => {
      const fields = record(payload);
      if (!current() || fields.key !== 'global' || !acceptsRootStream(payload, scope)) return;
      transportOpened = false;
      connectivityRevision++; globalDisconnected = true;
      batch(() => {
        app.online.set(false);
        if (fields.reason === 'unauthorized' || fields.reason === 'relay_auth') {
          app.authExpired.set(fields.reason === 'unauthorized');
          app.relayAuthFailed.set(fields.reason === 'relay_auth');
        }
      });
    });
    const reconnected = host.on('runtime.event', payload => {
      if (!current() || !acceptsRootStream(payload, scope)) return;
      const event = runtimeEventFrom(payload);
      if (event?.key !== 'global') return;
      if (event.type === 'yuri:session-work') {
        work.enableLiveEvents();
        work.event(sessionWorkLifecycleEvent(event));
        return;
      }
      if (event.type === 'yuri:event-stream-ready') {
        if (event.body.sessionWork === true) work.enableLiveEvents();
        // Native emits transport open immediately before this product ready frame.
        if (!transportOpened) void work.refresh();
        return;
      }
      if (event.type === 'yuri:session-work-ready') {
        work.enableLiveEvents();
        void work.refresh();
        return;
      }
      if (event.type !== 'reconnected') { work.event(event); return; }
      clearTimeout(catalogFallback);
      transportOpened = true;
      void work.refresh();
      connectivityRevision++; globalDisconnected = false;
      batch(() => {
        app.authExpired.set(false);
        app.relayAuthFailed.set(false);
        app.online.set(false);
        invalidateCatalog(domains);
      });
      domains.forEach(domain => dirtyDomains.add(domain));
      readCatalog();
    });
    if (catalogFallback === undefined) untracked(readCatalog);
    let streamRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let streamRetryDelay = 1000;
    const clearStreamRetry = () => { if (streamRetryTimer !== undefined) { clearTimeout(streamRetryTimer); streamRetryTimer = undefined; } };
    const connectStream = async () => {
      clearStreamRetry();
      if (!current()) return;
      try {
        await native('runtime.stream', { path: '/api/yuri/events', key: 'global', ...(scope ? { expectedHost: scope } : {}) });
        streamRetryDelay = 1000;
      } catch {
        if (!current()) return;
        const wait = streamRetryDelay;
        streamRetryDelay = Math.min(streamRetryDelay * 2, 30_000);
        streamRetryTimer = setTimeout(() => { streamRetryTimer = undefined; void connectStream(); }, wait);
      }
    };
    void connectStream();
    return () => {
      alive = false; clearTimeout(catalogFallback); clearStreamRetry(); work.dispose(); disconnected(); reconnected();
      connectivityRevision++; app.online.set(false);
      void native('runtime.stop', { key: 'global', ...(scope ? { expectedHost: scope } : {}) }).catch(() => {});
    };
  });
  cleanup(() => sessionWork.set(emptySessionWork));
}

export type SendPreparationInput = { text: string; files: Attachment[]; references: ScopedReferenceDocument; scope: ReferenceScope; isCurrentScope: () => boolean };
type NativePromptDispatch = { id: string; text: string; files: ReturnType<typeof sessionFiles>; draftRevision: number; delivery: 'queue' | 'steer' };
/** Display payload of an unsent prompt; staged attachments keep their device URI until the upload replaces them. */
export function promptPreview(submission: Submission, draftRevision: number): NativePromptDispatch {
  const files = submission.compiled?.files ?? submission.files;
  const body = deliverAttachmentCitations(submission.compiled?.text ?? submission.text, submission.files);
  return { id: submission.id, text: messageWithComposerQuotes(submission.quotes ?? [], body), draftRevision, delivery: submission.delivery,
    files: files.map(file => file.kind !== 'contact' && localAttachmentURI(file.uri)
      ? { uri: file.uri, ...(file.name === undefined ? {} : { name: file.name }) }
      : sessionFiles([file])[0]!) };
}
export type SendOptions = { inputMode?: 'normal' | 'shell'; prepare?: (input: SendPreparationInput) => Promise<CompiledSubmission>; goalArm?: GoalArmSnapshot; quotes?: readonly string[];
  onDraftCaptured?: (revision: number, text: string, queuing: boolean) => void;
  onContactDispatch?: (messageID: string, text: string, draftRevision: number, files: ReturnType<typeof contactSendParts>) => void;
  onPromptPreview?: (input: NativePromptDispatch) => void;
  onPromptDispatch?: (input: NativePromptDispatch) => void };
const chatOwners = signal<number[]>([]);
const historyCache = createNativeHistoryCache(Storage, undefined, { durableDelay: 1000 });
export const clearHistoryCache = async (): Promise<void> => {
  await historyCache.clear();
  try { await native('resources.clearCache'); } catch { /* Headless or older shell without image disk cache. */ }
};
export const invalidateSessionHistoryValidation = (target: ChatTarget) => historyCache.invalidateValidation(nativeHistoryCacheKey(app.connection(), target));
export const retireHistoryAuthorization = async (connectionID: string, authorizationID: string) => {
  await Promise.all([
    historyCache.retireAuthorization(connectionID, authorizationID),
    retirePersistedCatalogAuthorization(connectionID, authorizationID),
  ]);
};
const turnChangeFlights = new Map<string, Promise<readonly HistoricalChange[]>>();
// Legacy connections without an authorization generation have no disk partition. They still keep
// settled turn diffs in memory, which host and authorization changes clear with clearMemory().
const turnChangesKey = (target: ChatTarget) => {
  const connection = app.connection();
  if (target.remote) return connection && JSON.stringify([connection.id, connection.authorizationID ?? null,
    sessionDraftHost(connection, connection.id, target.remote), target.remote.scopeGeneration ?? null, target.directory, target.id]);
  return nativeHistoryCacheKey(connection, target) ?? (connection ? JSON.stringify(['memory', connection.id, target.kind, target.directory, target.id]) : null);
};
/** Synchronous, so a transcript seeded from cache presents its Changes cards in the same frame. */
export const cachedTurnChanges = (target: ChatTarget, turn: string) => historyCache.peekTurnChanges(turnChangesKey(target), turn);
/** One Host read per settled turn signature, shared by every mounted card. */
export function loadTurnChanges(target: ChatTarget, turn: string, read: () => Promise<readonly HistoricalChange[]>): Promise<readonly HistoricalChange[]> {
  const key = turnChangesKey(target);
  const cached = historyCache.peekTurnChanges(key, turn);
  if (cached) return Promise.resolve(cached);
  const flightKey = JSON.stringify([key, turn]);
  const existing = turnChangeFlights.get(flightKey);
  if (existing) return existing;
  const flight = read().then(files => { historyCache.rememberTurnChanges(key, turn, files); return files; })
    .finally(() => { if (turnChangeFlights.get(flightKey) === flight) turnChangeFlights.delete(flightKey); });
  turnChangeFlights.set(flightKey, flight);
  return flight;
}
let nextChatOwner = 0;
export function createChat(target: ChatTarget, dependencies: { messageStreamTransport?: () => NativeMessageStreamTransport | null; followUpBehavior?: () => 'queue' | 'steer' | null; deviceChatPreferences?: () => { allowPromptingSubagentSessions: boolean; persistChatDraft: boolean } | null; beforeHistoryPresentationFlush?: (next: NativeHistoryPresentation) => void; beforeOlderHistoryCommit?: () => Promise<void | (() => void)> | undefined; canMarkAssistantRead?: () => boolean; onLiveContent?: (event: RuntimeEvent, previous: Message | undefined) => void; pendingModelWrite?: () => Promise<boolean> | undefined; beforeInboxDelivery?: (item: Row) => void; onQuotesAdmitted?: (quotes: readonly string[]) => void; onGoalError?: () => void; loadLatestUser?: boolean; disableInitialContextFill?: boolean; detachedFirstSend?: boolean } = {}) {
  const detached = dependencies.detachedFirstSend === true;
  const remote = target.remote === undefined ? undefined : Object.freeze({ ...target.remote });
  if (remote) {
    if (target.kind !== 'session' || ![remote.hubId, remote.hostId, remote.instanceId, ...(remote.scopeGeneration === undefined ? [] : [remote.scopeGeneration])]
      .every(value => typeof value === 'string' && !!value.trim() && value.trim() === value)) throw new Error('remote_chat_scope_required');
    target = Object.freeze({ ...target, remote });
  }
  const connectionAtOpen = app.connection();
  const connectionID = connectionAtOpen?.id ?? `unconnected:${generation}`;
  const draftHost = remote ? sessionDraftHost(connectionAtOpen, connectionID, remote) : connectionID;
  type OperationLane = Readonly<{ scope: RuntimeScope | null; generation: number; request: ReturnType<typeof bindRequest>; releaseRequest: ReturnType<typeof bindRequest>; history: ReturnType<typeof openNativeHistoryLane> }>;
  const makeOperationLane = (): OperationLane => {
    const scope = runtimeScopeFrom(app.runtimeScope());
    const send = remote ? bindRemoteRequest(scope, remote) : bindRequest(scope);
    const historyKey = JSON.stringify([generation, scope?.lease ?? null, target.kind, target.directory, target.id, ...(remote ? [draftHost] : [])]);
    const lane: OperationLane = Object.freeze({ scope, generation, history: openNativeHistoryLane(historyKey), releaseRequest: send,
      request: remote ? async (path: string, method?: string, body?: unknown) => {
        if (!laneCurrent(lane) || lifecycle() !== 'active') throw new Error('remote_chat_scope_stale');
        let result: unknown;
        try { result = await send(path, method, body); }
        catch (failure) {
          if (laneCurrent(lane) && ['remote_instance_mismatch', 'stale_host', 'remote_authorization_required'].includes(text(record(failure).code))) {
            fail(failure);
            retireAuthority();
          }
          throw failure;
        }
        if (!laneCurrent(lane) || lifecycle() !== 'active') throw new Error('remote_chat_scope_stale');
        return result;
      } : send });
    return lane;
  };
  let operationLane = makeOperationLane();
  const initialOperationLane = operationLane, laneRevision = signal(0);
  const title = signal(target.title);
  let titleClock = -Infinity, titleEventRevision = 0;
  function adoptTitle(value: unknown, timestamp: unknown, live = false) {
    if (typeof value !== 'string' || !value.trim()) return;
    const clock = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : titleClock;
    const previous = title();
    if (clock < titleClock || (clock === titleClock && value === previous)) return;
    titleClock = clock;
    if (live) titleEventRevision++;
    if (previous !== value) title.set(value);
  }
  const cacheKey = nativeHistoryCacheKey(app.connection(), target);
  const cacheCurrent = () => !!cacheKey && cacheKey === nativeHistoryCacheKey(app.connection(), target) && !switching && runtimeReady();
  const historySWR = createReadSWR(() => operationLane);
  const historyMetadataSWR = createReadSWR(() => operationLane);
  let historyMetadataRevision = 0;
  function invalidateHistoryMetadata() {
    historyMetadataRevision++;
    historyMetadataSWR.invalidate();
  }
  let historyValidatedAt: number | undefined, historyValidationRevision = 0;
  function invalidateHistoryValidation() {
    historyValidationRevision++;
    if (historyValidatedAt === undefined) return;
    historyValidatedAt = undefined;
    historySWR.invalidate();
    historyCache.invalidateValidation(cacheKey);
  }
  let rememberedRows: Message[] | undefined, rememberedCursor: string | null | undefined, rememberedRevert: NativeRevert | null | undefined;
  const messages = signal<Message[]>([]), inbox = signal<Row[]>([]), permissions = signal<Row[]>([]), forms = signal<Row[]>([]), error = signal('');
  type MessageCommit = { kind: 'snapshot'; error?: string } | { kind: 'patch'; messages: readonly Message[] };
  const messageCommitListeners = new Set<(commit: MessageCommit) => void>();
  const messageReadError = signal('');
  function emitMessageCommit(commit: MessageCommit) {
    if (!foreground() || !messageCommitListeners.size) return;
    untracked(() => { for (const listener of messageCommitListeners) { try { listener(commit); } catch { /* A reader must never interrupt the authoritative writer or another reader. */ } } });
  }
  function snapshotCommitted(failure?: string) {
    if (messageCommitListeners.size) emitMessageCommit({ kind: 'snapshot', ...(failure ? { error: failure } : {}) });
  }
  function observeMessageCommits(listener: (commit: MessageCommit) => void) {
    if (!current()) return () => {};
    messageCommitListeners.add(listener);
    return () => { messageCommitListeners.delete(listener); };
  }
  // Hydration/reset authority is independent of request activity and the private read fence.
  const resolvedAuthority = signal(false), historyGeneration = signal(0);
  const assistantQueue = target.kind === 'assistant' ? signal<AssistantQueue | null>(null) : undefined;
  let assistantQueueRevision = -1, assistantQueueEpoch = 0;
  const queuedAssistantTurn = assistantQueue && ((message: Message) => message.role === 'user' && resolvedAuthority() && queuedAssistantMessage(assistantQueue(), message, target.id));
  function resetAssistantQueue() {
    if (!assistantQueue) return;
    assistantQueueEpoch++;
    assistantQueueRevision = -1;
    assistantQueue.set(null);
  }
  let cancelActivityFill: ((clear?: boolean) => void) | undefined;
  const emptyStreamingIDs: ReadonlySet<string> = new Set<string>();
  const streamingIDs = signal<ReadonlySet<string>>(emptyStreamingIDs);
  const streamingParts = new Map<string, Set<number>>(), endedParts = new Map<string, Set<number>>();
  function clearStreamingSelection(forgetEnded = true) {
    if (forgetEnded) endedParts.clear();
    else for (const [messageID, parts] of streamingParts) {
      const ended = endedParts.get(messageID) ?? new Set<number>();
      parts.forEach(ordinal => ended.add(ordinal)); endedParts.set(messageID, ended);
    }
    streamingParts.clear();
    if (streamingIDs().size) streamingIDs.set(emptyStreamingIDs);
  }
  function setStreamingPart(messageID: string, ordinal: number, active: boolean) {
    if (!messageID || !Number.isSafeInteger(ordinal) || ordinal < 0 || active && endedParts.get(messageID)?.has(ordinal)) return;
    const parts = streamingParts.get(messageID) ?? new Set<number>();
    const wasStreaming = parts.size > 0;
    if (active) parts.add(ordinal);
    else {
      parts.delete(ordinal);
      const ended = endedParts.get(messageID) ?? new Set<number>();
      ended.add(ordinal); endedParts.set(messageID, ended);
    }
    if (parts.size) streamingParts.set(messageID, parts); else streamingParts.delete(messageID);
    if (wasStreaming === (parts.size > 0)) return;
    const next = new Set(streamingIDs());
    if (parts.size) next.add(messageID); else next.delete(messageID);
    streamingIDs.set(next.size ? next : emptyStreamingIDs);
  }
  function resetHistoryAuthority() {
    invalidateHistoryValidation();
    clearInitialHistoryTimer();
    historySeedShown.set(false);
    cancelActivityFill?.(true);
    batch(() => { resolvedAuthority.set(false); assistantQueue?.set(null); clearStreamingSelection(); historyGeneration.set(historyGeneration() + 1); });
  }
  // A seeded running turn opens in its running presentation; the live root stream already knows it runs.
  const knownRunning = untracked(() => target.kind === 'session' && !remote && sessionWork().authoritative && sessionWork().running.has(target.id));
  const loading = signal(false), sending = signal(false), busy = signal(knownRunning), more = signal(false), hasGap = signal(false);
  const olderLoading = signal(false), historyError = signal('');
  const fillInitialContext = target.kind === 'session' && !!dependencies.loadLatestUser && !dependencies.disableInitialContextFill;
  const initialHistoryReadyGeneration = signal(-1);
  type InitialHistoryFill = { generation: number; requests: number; hasAuthoredUser: boolean };
  let initialFill: InitialHistoryFill | undefined;
  let initialHistoryTimer: ReturnType<typeof setTimeout> | undefined;
  const durable = openDraft(draftHost, target, {
    ...(dependencies.deviceChatPreferences ? { persistChatDraft: detached ? dependencies.deviceChatPreferences()?.persistChatDraft ?? false : () => dependencies.deviceChatPreferences!()?.persistChatDraft ?? null } : {}),
    discardLocalAttachment: async uri => {
      const lane = operationLane;
      if (laneCurrent(lane) && lane.scope) await native('runtime.discardStagedAttachment', { uri, expectedHost: lane.scope });
    },
  });
  const parentAuthority = signal<{ parentID: string | null; fresh: boolean }>({ parentID: null, fresh: false });
  const { draft, attachments, pendingSend, queueEdit } = durable;
  const active = signal(!detached), syncActive = signal(false), syncDemand = signal(!detached);
  const retry = signal<Row | null>(null), streamState = signal<'inactive' | 'connecting' | 'live' | 'disconnected'>('inactive');
  const executionError = signal('');
  const commands = signal<Row[]>([]);
  const queueBusy = signal(''), queueError = signal('');
  const pendingInboxAdmission = signal<{ id: string; delivery: 'queue'; payload: { text: string; files: Attachment[] }; quotes?: readonly string[] } | null>(null);
  const owner = ++nextChatOwner;
  const makeMessageScope = () => Object.freeze({ hostID: durable.scope.host, generation: operationLane.generation, sessionID: target.kind === 'session' ? target.id : '', directory: target.directory });
  let messageScope = makeMessageScope();
  const historyBusy = Object.assign(() => { laneRevision(); return operationLane.history.historyBusy(); }, {
    set: (value: boolean) => { if (current()) operationLane.history.historyBusy.set(value); },
    update: (work: (value: boolean) => boolean) => { if (current()) operationLane.history.historyBusy.update(work); },
  });
  const revertSource = signal<NativeRevert | null>(null), historyRepairPending = signal(false);
  const stagedEdit = signal<string | null>(null), committingEdit = signal<string | null>(null);
  const clearStagedEdit = () => { stagedEdit.set(null); };
  let historyRevision = 0, historyNeedsReset = false;
  const committedHiddenIDs = new Set<string>();
  function setRevert(value: NativeRevert | null) {
    let changed = false;
    batch(() => {
      if (value) stagedEdit.set(null);
      const boundaryChanged = revertSource()?.messageID !== value?.messageID;
      changed = boundaryChanged;
      if (boundaryChanged && historyPresentationListener) presentHistory('reset', { revert: value, historyGeneration: historyGeneration() + 1, resolved: false, repairPending: historyRepairPending() || !!revertSource() && !value });
      if (boundaryChanged) { resetHistoryAuthority(); void historyCache.invalidate(cacheKey).catch(() => {}); rememberedRows = undefined; }
      if (revertSource() && !value) { historyNeedsReset = true; historyRepairPending.set(true); }
      historyRevision++; revertSource.set(value);
      if (boundaryChanged) updateTasks();
    });
    if (changed) snapshotCommitted();
  }
  const revert = Object.assign(() => revertSource(), { set: setRevert, update: (work: (value: NativeRevert | null) => NativeRevert | null) => setRevert(work(revertSource())) });
  const visibleMessages = () => {
    const rows = messages();
    if (historyRepairPending()) return [];
    const editBoundary = committingEdit();
    const boundary = editBoundary ?? revert()?.messageID;
    if (!boundary) return rows;
    const index = rows.findIndex(message => message.id === boundary);
    if (index < 0) return editBoundary ? rows : [];
    return rows.slice(0, index);
  };
  const historyBoundaryMissing = () => !!revert() && !messages().some(message => message.id === revert()?.messageID);
  let historyPresentationListener = dependencies.beforeHistoryPresentationFlush;
  let previousHistoryPresentation: NativeHistoryPresentation | undefined;
  /** Only the history writers call this, inside their batch and before their writes. */
  function presentHistory(authority: NativeHistoryPresentation['authority'], next: Partial<Omit<NativeHistoryPresentation, 'authority' | 'scope' | 'boundaryMissing'>> & { rows?: readonly Message[]; revert?: NativeRevert | null; historyGeneration?: number } = {}) {
    if (!historyPresentationListener || !foreground() || retiredAuthority) return;
    untracked(() => {
      const boundary = ('revert' in next ? next.revert : revertSource())?.messageID;
      const scope = Object.freeze({ hostID: durable.scope.host, generation: operationLane.generation, owner, historyGeneration: next.historyGeneration ?? historyGeneration(), targetKind: target.kind, targetID: target.id, directory: target.directory });
      const value: NativeHistoryPresentation = Object.freeze({ authority, scope, more: next.more ?? more(), historyError: next.historyError ?? historyError(),
        boundaryMissing: !!boundary && !(next.rows ?? messages()).some(message => message.id === boundary), repairPending: next.repairPending ?? historyRepairPending(),
        hasGap: next.hasGap ?? hasGap(), readError: next.readError ?? messageReadError(), resolved: next.resolved ?? resolvedAuthority() });
      const previous = previousHistoryPresentation;
      if (previous && previous.authority === authority && previous.scope.historyGeneration === scope.historyGeneration && previous.more === value.more && previous.historyError === value.historyError && previous.boundaryMissing === value.boundaryMissing && previous.repairPending === value.repairPending && previous.hasGap === value.hasGap && previous.readError === value.readError && previous.resolved === value.resolved) return;
      previousHistoryPresentation = value;
      try { historyPresentationListener?.(value); } catch { /* Presentation must not interrupt the authoritative writer. */ }
    });
  }
  if (!detached) chatOwners.set([...chatOwners(), owner]);
  let alive = true, flight: Promise<void> | undefined, queued = false;
  let firstSendLease: { inputID: string; current: () => boolean } | undefined;
  let pageDisposed = false;
  let snapshotHistoryFlight: Promise<void> | undefined;
  let flightDomains: ChatDomain[] = [], flightActivation = -1;
  let idleConfirmed = false;
  let cursor: string | null = null, contactGeneration: number | undefined, contactRevision = -1;
  let messagesLoaded = false;
  const historySeedShown = signal(false);
  let authorityMessageIDs = new Set<string>();
  /** Seeded display rows that the next newest Host page must confirm or drop. */
  let seedProvisionalIDs = new Set<string>();
  /** A partial durable seed keeps only the newest rows, so the next newest page owns the older cursor. */
  let seedCursorUnknown = false;
  function rememberHistory(validatedAt?: number) {
    if (!cacheKey || !cacheCurrent() || !messagesLoaded || !resolvedAuthority() || hasGap() || historyRepairPending() || historyNeedsReset) return;
    const rows = messages();
    const writeGeneration = operationLane.generation;
    const unchanged = rows === rememberedRows && cursor === rememberedCursor && revertSource() === rememberedRevert;
    if (unchanged && validatedAt === undefined) return;
    // Live and locally sent rows are kept for display only; they never anchor a merge or skip validation.
    const provisional = rows.filter(message => !authorityMessageIDs.has(message.id) || streaming.has(message.id)).map(message => message.id);
    const snapshot = { messages: rows, cursor, complete: !more(), ...(provisional.length ? { provisional } : {}),
      ...(contactGeneration === undefined ? {} : { generation: contactGeneration }), ...(contactRevision < 0 ? {} : { revision: contactRevision }), revert: revertSource() };
    if (validatedAt !== undefined && target.kind === 'session' && !provisional.length && idleConfirmed && !busy() && (snapshot.complete || cursor) && !historyBoundaryMissing()
      && rows.every(isSettledHistoryMessage)) {
      historyValidatedAt = validatedAt;
      historySWR.markFresh(historyValidatedAt);
    }
    const validation = !provisional.length && historyValidatedAt !== undefined ? { generation: writeGeneration, at: historyValidatedAt } : undefined;
    if (unchanged) { historyCache.markValidated(cacheKey, snapshot, validation); return; }
    rememberedRows = rows; rememberedCursor = cursor; rememberedRevert = revertSource();
    void historyCache.write(cacheKey, snapshot, () => cacheCurrent() && generation === writeGeneration, validation).catch(() => {});
  }
  const olderCursors = new Set<string>();
  let olderFlight: Promise<void> | undefined;
  let catchup: { page: ReturnType<typeof messagesFrom>; anchors: Set<string>; visited: Set<string> } | undefined;
  let liveRevision = 0, blockingRevision = 0, activation = 0;
  const streaming = new Map<string, { message: Message; revision: number }>();
  let streamRevision = 0, tasksDirty = false;
  type ChatDomain = 'messages' | 'status' | 'inbox' | 'permissions' | 'forms' | 'goal';
  const pendingRefresh = new Set<ChatDomain>();
  const liveChatDomains: ChatDomain[] = ['status', 'inbox', 'permissions', 'forms'];
  const allChatDomains: ChatDomain[] = ['messages', ...liveChatDomains];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deltaTimer: ReturnType<typeof setTimeout> | undefined;
  let streamDisconnected = false;
  let nativeStreamReady = false;
  let warmOpening = false;
  let startRelayOpening: (() => void) | undefined;
  const seenEvents = new Set<string>();
  const namelessToolRecoveries = new Set<string>();
  let latestStatusClock = -1;
  const inboxTerminals = new Map<string, 'delivered' | 'cancelled'>();
  let queueFlight: Promise<boolean> | undefined, recoveryFlight: Promise<boolean> | undefined;
  const laneCurrent = (lane: OperationLane) => alive && !retiredAuthority && lane === operationLane && runtimeReady() && !switching && lane.generation === generation && sameRuntimeScope(lane.scope, app.runtimeScope());
  const current = () => laneCurrent(operationLane);
  const localRelaySession = () => target.kind === 'session' && !remote && app.connection()?.transport === 'relay';
  const subagentPromptAdmission = () => {
    if (!parentAuthority().parentID) return 'allowed';
    const preference = dependencies.deviceChatPreferences?.();
    return preference?.allowPromptingSubagentSessions === true ? 'allowed' : preference == null ? 'subagent-preference-unknown' : 'subagent-prompting-disabled';
  };
  const subagentPromptReadOnly = () => subagentPromptAdmission() !== 'allowed';
  const resolveSendAdmission = (retained = false) => {
    if (!current() || (!active() && !retained) || lifecycle() !== 'active') return 'inactive';
    if (target.kind !== 'session') return 'allowed';
    if (!parentAuthority().fresh) return 'session-authority-unknown';
    return subagentPromptAdmission();
  };
  const sendAdmission = () => resolveSendAdmission();
  const canSend = () => sendAdmission() === 'allowed';
  const compactReceipt = signal<NativeCompactReceipt | null>(null), compactionBarrier = signal(false), compactionInbox = signal<Row[]>([]);
  const historyActionStorageKey = app.connection() ? nativeSessionActionStorageKey(app.connection(), target) : null;
  const compactJournalKey = historyActionStorageKey ? `nsh:compact:v1:${historyActionStorageKey}` : null;
  const compactAction = createNativeCompactAction({ sessionID: target.id, directory: target.directory,
    capture: () => { const lane = operationLane; return { current: () => laneForeground(lane), send: lane.request }; },
    changed: (receipt, barrier) => batch(() => { compactReceipt.set(receipt); compactionBarrier.set(barrier); }),
    admitted: item => { if (!inboxTerminals.has(text(item.id)) && !compactionInbox().some(row => row.id === item.id)) compactionInbox.set([...compactionInbox(), item]); },
    journal: {
      key: compactJournalKey ?? undefined,
      read: async () => {
        if (!compactJournalKey) throw new Error('Compaction storage scope unavailable');
        const raw = await inNativeSessionActionStorageLane(compactJournalKey, () => Storage.getItem(compactJournalKey));
        if (!raw || raw === 'null') return null;
        const value = record(JSON.parse(raw));
        if (!['unknown', 'acknowledged'].includes(text(value.status)) || value.inboxID !== undefined && typeof value.inboxID !== 'string') throw new Error('Invalid compaction receipt');
        return { status: value.status as 'unknown' | 'acknowledged', ...(text(value.inboxID) ? { inboxID: text(value.inboxID) } : {}) };
      },
      write: value => compactJournalKey ? Storage.setItem(compactJournalKey, JSON.stringify(value)) : Promise.reject(new Error('Compaction storage scope unavailable')),
    },
  });
  async function compact() {
    const lane = operationLane;
    if (target.kind !== 'session' || !laneForeground(lane) || sending() || historyBusy() || pendingSend() || queueEdit()) return false;
    try {
      const accepted = await compactAction.compact(busy() && dependencies.followUpBehavior?.() !== 'steer' ? 'queue' : 'steer', async () => {
        if (!await admitNewInput(lane) || !laneForeground(lane)) throw new Error('Compaction source changed');
        // A staged tail must be resolved explicitly; compact cannot commit history as a side effect.
        if (await refreshHistory(() => laneForeground(lane), lane)) throw new Error('Restore or commit reverted history before compaction');
      });
      if (accepted && laneForeground(lane)) schedule(['inbox', 'status']);
      return accepted;
    } catch (failure) { if (laneCurrent(lane)) fail(failure); return false; }
  }
  async function reconcileCompaction(lane: OperationLane) {
    const revision = compactAction.revision();
    const value = record(await lane.request(`/api/sessions/${encodeURIComponent(target.id)}/delivery?${query(target.directory)}`));
    if (typeof value.compactionRunning !== 'boolean' || !Array.isArray(value.data)) throw new Error('Compaction delivery authority is unknown');
    const items = rowsFrom(value).filter(item => item.type === 'compaction');
    const running = activeFrom(await lane.request('/api/session/active'), target.id);
    if (!laneForeground(lane)) throw new Error('Compaction source changed');
    if (await compactAction.confirmAuthority({ items, running: value.compactionRunning, idle: !running }, revision) && laneForeground(lane)) compactionInbox.set(items);
  }
  async function readInbox(lane: OperationLane) {
    const payload = await lane.request(scoped('inbox'));
    if (laneForeground(lane) && compactReceipt()?.status !== 'pending' && (compactAction.receipt() || compactAction.barrier() || rowsFrom(payload).some(item => item.type === 'compaction'))) await reconcileCompaction(lane);
    return inboxFrom(payload);
  }
  async function admitNewInput(lane = operationLane, retained = false) {
    if (target.kind === 'session' && !parentAuthority().fresh) await refreshHistory(() => laneCurrent(lane), lane);
    return checkSendAdmission(retained);
  }
  function checkSendAdmission(retained = false) {
    const admission = resolveSendAdmission(retained);
    if (admission === 'allowed') return true;
    error.set(admission); return false;
  }
  const referenceCurrent = () => current() && app.connection()?.id === connectionID;
  const referenceSnapshot = (): ScopedReferenceDocument => {
    const document = durable.document();
    return { text: document.text, scope: { ...document.scope }, references: document.references.map(ref => ({ ...ref, ...(ref.scope ? { scope: { ...ref.scope } } : {}) })) };
  };
  function submissionReferences(submission: Submission): ScopedReferenceDocument {
    const document = submission.references ?? { text: submission.text, references: [], scope: durable.scope };
    if (document.text !== submission.text || !sameReferenceScope(document.scope, durable.scope)) throw new Error('native-reference-scope-mismatch');
    validateNativeReferences(document);
    if (document.references.some(ref => ref.scope && !sameReferenceScope(ref.scope, durable.scope))) throw new Error('native-reference-scope-mismatch');
    return { text: document.text, scope: { ...document.scope }, references: document.references.map(ref => ({ ...ref, ...(ref.scope ? { scope: { ...ref.scope } } : {}) })) };
  }
  function setDraftText(value: string) {
    if (!current()) return false;
    durable.setDraftText(value); return true;
  }
  function insertReference(candidate: ReferenceCandidate, start?: number, end?: number) {
    if (!referenceCurrent()) return false;
    if (target.kind !== 'session') throw new Error('Assistant references are not supported by this client');
    durable.insertReference(candidate, start, end); return true;
  }
  function setReferenceDocument(next: ScopedReferenceDocument, expected?: ScopedReferenceDocument) {
    if (!referenceCurrent()) return false;
    if (expected && (!sameReferenceScope(expected.scope, durable.scope) || !durable.matchesDocument(expected.text, expected.references))) return false;
    durable.setDocument(next); return true;
  }
  const foreground = () => current() && (active() || syncActive()) && lifecycle() === 'active' && chatOwners().at(-1) === owner;
  const laneForeground = (lane: OperationLane) => laneCurrent(lane) && foreground();
  let assistantRead: { lane: OperationLane; writing: boolean; confirmed?: AssistantReadPosition; failed?: { position: AssistantReadPosition; retryAt: number } } | undefined;
  async function confirmAssistantRead(lane: OperationLane, page: ReturnType<typeof messagesFrom>, bot: Row) {
    if (!active() || !laneForeground(lane) || !dependencies.canMarkAssistantRead?.() || hasGap()
      || page.generation === undefined || typeof bot.unreadCount !== 'number' || bot.unreadCount <= 0) return;
    const generation = page.generation;
    let tip: AssistantReadPosition, watermark: AssistantReadPosition;
    try {
      tip = parseAssistantReadPosition(bot.readTip);
      watermark = parseAssistantReadPosition(bot.readWatermark);
    } catch { return; }
    if (generation !== tip.generation || generation !== watermark.generation) return;
    const row = page.messages.findLast(message => {
      const raw = message.contextRaw;
      return raw?.assistantID === target.id && raw.status === 'complete' && (raw.role === 'assistant' || raw.role === 'peer')
        && typeof message.ordinal === 'number' && Number.isSafeInteger(message.ordinal) && message.ordinal > 0
        && message.content?.some(part => isContactVisiblePart({ type: text(part.type), text: text(part.text) }));
    });
    if (!row || row.ordinal === undefined) return;
    const position = { generation, ordinal: row.ordinal, messageID: row.id };
    if (compareContactMessageKeyset(watermark, position) >= 0 || compareContactMessageKeyset(position, tip) > 0) return;
    if (assistantRead?.lane !== lane) assistantRead = { lane, writing: false };
    const state = assistantRead;
    if (state.writing || (state.confirmed?.generation === generation && compareContactMessageKeyset(state.confirmed, position) >= 0)) return;
    if (state.failed?.position.generation === generation && compareContactMessageKeyset(state.failed.position, position) === 0 && Date.now() < state.failed.retryAt) return;
    state.writing = true;
    try {
      const response = parseAssistantReadResponse(await lane.request(assistantPath(target.id, 'contact/read'), 'POST', position));
      if (response.assistantID !== target.id || response.readWatermark.generation !== generation
        || compareContactMessageKeyset(response.readWatermark, position) < 0) throw new Error('invalid_response');
      state.confirmed = response.readWatermark;
      state.failed = undefined;
    } catch {
      // Let the existing foreground snapshot cycle retry without dropping the Host badge.
      state.failed = { position, retryAt: Date.now() + 15_000 };
    } finally { state.writing = false; }
  }
  const firstSendCurrent = () => firstSendLease?.current() === true && lifecycle() === 'active';
  function captureOperation() {
    const lane = operationLane;
    const current = () => laneForeground(lane) && active();
    return Object.freeze({ scope: lane.scope, generation: lane.generation, current,
      request: async (path: string, method?: string, body?: unknown) => {
        if (!current()) throw new Error('page_operation_stale');
        const result = await lane.request(path, method, body);
        if (!current()) throw new Error('page_operation_stale');
        return result;
      } });
  }
  let attachmentOperation = 0;
  /** Capture before native presentation. UI also retires its exact picker port on page retirement. */
  function captureAttachment(page?: Readonly<{ scope: RuntimeScope | null; current: () => boolean }>, selection?: { start: number; end: number }) {
    const lane = operationLane, expectedHost = lane.scope ? Object.freeze({ ...lane.scope }) : null;
    const capturedTarget = Object.freeze({ ...target });
    const revision = durable.revision(), draftRevision = durable.draftRevision(), capturedGeneration = contactGeneration;
    const pageOperation = `attachment_${owner}_${++attachmentOperation}`;
    const authoritative = target.kind !== 'assistant' || messagesResolved() && typeof capturedGeneration === 'number' && Number.isSafeInteger(capturedGeneration) && capturedGeneration >= 0;
    let checkpoint: number | undefined;
    let adoptionWrite: Promise<void> | undefined;
    let caret: number | undefined, caretRevision: number | undefined;
    let settled = false;
    const valid = () => !settled && authoritative && !!expectedHost && expectedHost.hostID === connectionID && laneForeground(lane) && active() && !subagentPromptReadOnly() && durable.status() === 'ready'
      && target.kind === capturedTarget.kind && target.id === capturedTarget.id && target.directory === capturedTarget.directory
      && (!page || page.current() && sameRuntimeScope(page.scope, expectedHost)) && durable.revision() === revision && durable.draftRevision() === draftRevision
      && (target.kind !== 'assistant' || messagesResolved() && contactGeneration === capturedGeneration);
    function adopt(value: unknown, restoringRevision?: number) {
      if (!valid() || value === null) return false;
      let files: Attachment[];
      try { files = pickedAttachmentsFrom(value, { hostID: durable.scope.host, target: capturedTarget, ...(capturedTarget.kind === 'assistant' ? { contactGeneration: capturedGeneration } : {}) }); }
      catch { return false; }
      if (restoringRevision !== undefined && restoringRevision !== checkpoint) {
        // An ACK/storage interruption may leave this exact descriptor already
        // persisted. Confirm it without appending a second attachment.
        if (!files.every(file => attachments().some(existing => sameAttachment(existing, file)))) return false;
        settled = true; adoptionWrite = durable.flush(); void adoptionWrite.catch(() => {}); return true;
      }
      settled = true;
      caret = durable.addPickedAttachments(files, selection);
      caretRevision = durable.draftRevision();
      adoptionWrite = durable.flush(); void adoptionWrite.catch(() => {});
      return true;
    }
    return { expectedHost, target: capturedTarget, current: valid, caret: () => caretRevision === durable.draftRevision() ? caret : undefined, retire() { settled = true; }, adopt,
      recover: (value: unknown, savedRevision: number) => adopt(value, savedRevision),
      async commit() {
        try { await adoptionWrite; } catch { await durable.retry(); }
        if (durable.status() !== 'ready') throw new Error('attachment_receipt_storage_failed');
      },
      async prepare() {
        if (!valid()) throw new Error('attachment_capture_stale');
        checkpoint = await durable.checkpoint();
        if (!valid()) throw new Error('attachment_capture_stale');
        return { contactGeneration: capturedGeneration, draftIdentity: durable.key, draftRevision: checkpoint, pageOperation };
      },
    };
  }
  let goalObservers = 0, goalNotice = 0;
  const goalRevision = signal(0);
  const goalCore = createGoalController({ sessionID: target.kind === 'session' ? target.id : '', directory: target.directory }, {
    get: scope => createGoalTransport(operationLane.request).get(scope),
    command: (scope, command) => createGoalTransport(operationLane.request).command(scope, command),
  }, () => !remote && target.kind === 'session' && !!operationLane.scope && (firstSendCurrent() || active() && foreground()) && referenceCurrent(), () => goalRevision.set(++goalNotice));
  const goalState = () => { goalRevision(); const state = goalCore.state(); return current() && (sending() || historyBusy()) ? { ...state, busy: true } : state; };
  let goalArmCapture: { submissionID: string; snapshot: GoalArmSnapshot } | undefined;
  const projectTasks = createTasksProjection(), taskSnapshot = signal<readonly NativeTask[]>([]);
  const tasks = () => taskSnapshot();
  function updateTasks() {
    if (target.kind !== 'session') return;
    const next = projectTasks(visibleMessages()) ?? [];
    const previous = tasks();
    if (next !== previous && (next.length || previous.length)) taskSnapshot.set(next);
  }
  async function goalControl(action: 'pause' | 'resume' | 'clear'): Promise<GoalCommandResult> {
    const lane = operationLane;
    if (!active() || !foreground() || target.kind !== 'session' || sending() || historyBusy() || pendingSend() || queueEdit()) return 'blocked';
    const result = await send({}, false, action);
    if (result) return 'acknowledged';
    if (!laneCurrent(lane)) return 'stale';
    dependencies.onGoalError?.();
    return 'failed';
  }
  const toggleGoal = () => !goalCore.state().goal || goalCore.state().goal?.status === 'complete'
    ? Promise.resolve<GoalCommandResult>('blocked') : goalControl(goalCore.state().goal?.status === 'active' ? 'pause' : 'resume');
  const goal = {
    state: goalState,
    controller: { scope: goalCore.scope, refresh: goalCore.refresh, setArmed: goalCore.setArmed, captureArm: goalCore.captureArm, toggle: toggleGoal, clear: () => goalControl('clear') },
    /** Observe once from the primary Chat; no new effect, socket or safety poll. */
    observe() {
      if (remote || target.kind !== 'session') return () => {};
      goalObservers++;
      if (goalObservers === 1) void goalCore.refresh();
      let observing = true;
      return () => { if (!observing) return; observing = false; goalObservers--; if (!goalObservers) goalCore.invalidateRead(); };
    },
  };
  const messagesResolved = () => { app.connection(); return current() && resolvedAuthority(); };
  const streamingMessageIDs = (): ReadonlySet<string> => foreground() ? streamingIDs() : emptyStreamingIDs;
  let retiredAuthority = false, suspendedOperations = false;
  const retireAuthority = (reason: 'suspend' | 'host' = 'host') => {
    if (retiredAuthority) {
      if (reason === 'host' && suspendedOperations) { suspendedOperations = false; parentAuthority.set({ parentID: null, fresh: false }); historyPresentationListener = undefined; messageCommitListeners.clear(); goalCore.retire(); taskSnapshot.set([]); }
      return;
    }
    retiredAuthority = true;
    // Keep the confirmed footer across same-Host suspension; writes still require a fresh read.
    parentAuthority.set({ parentID: reason === 'suspend' ? parentAuthority().parentID : null, fresh: false });
    suspendedOperations = reason === 'suspend';
    previousHistoryPresentation = undefined;
    if (!suspendedOperations) { historyPresentationListener = undefined; messageCommitListeners.clear(); }
    resetHistoryAuthority();
    if (suspendedOperations) goalCore.cancel(); else { goalCore.retire(); taskSnapshot.set([]); }
    goalArmCapture = undefined;
    pendingInboxAdmission.set(null);
    if (remote && !suspendedOperations) {
      // A revoked remote lease must not keep serving its transcript from the display seed.
      void historyCache.invalidate(cacheKey).catch(() => {}); rememberedRows = undefined;
      batch(() => {
        messages.set([]); inbox.set([]); permissions.set([]); forms.set([]);
        busy.set(false); retry.set(null); resolvedAuthority.set(false);
        laneRevision.set(laneRevision() + 1);
      });
    }
  };
  function rebuildOperationLane() {
    if (!alive || !suspendedOperations || !runtimeReady() || switching || lifecycle() !== 'active' || app.connection()?.id !== connectionID) return false;
    const next = makeOperationLane();
    if (next.scope && next.scope.hostID !== connectionID) return false;
    batch(() => {
      operationLane.history.historyBusy.set(false);
      operationLane.history.close();
      operationLane = next; messageScope = makeMessageScope(); retiredAuthority = false; suspendedOperations = false;
      flight = undefined; snapshotHistoryFlight = undefined; olderFlight = undefined; queueFlight = undefined; recoveryFlight = undefined; queued = false;
      loading.set(false); olderLoading.set(false); sending.set(false); queueBusy.set('');
      laneRevision.set(laneRevision() + 1);
    });
    return true;
  }
  chatAuthorityRetirements.add(retireAuthority);
  chatOperationResumptions.add(rebuildOperationLane);
  const scoped = (suffix: string) => `${sessionPath(target.id, suffix)}?${query(target.directory)}`;
  const fail = (failure: unknown) => { if (current()) error.set(failure instanceof Error ? failure.message : String(failure)); };
  const activityRevision = signal(0);
  const activityFill = createActivityMaterializer({
    current: () => target.kind === 'session' && foreground(),
    message: id => streaming.has(id) || streamingIDs().has(id) ? undefined : visibleMessages().find(message => message.id === id),
    read: async (id, expected) => { const request = operationLane.request; return materializedActivityMessage(await request(`${sessionPath(target.id, `message/${encodeURIComponent(id)}`)}?${query(target.directory)}`), expected, target.id); },
    apply: (full, expected) => {
      if (!foreground() || streaming.has(expected.id)) return false;
      const rows = messages(), index = rows.findIndex(message => message.id === expected.id);
      if (rows[index] !== expected) return false;
      const next = rows.slice(); next[index] = full; messages.set(next); updateTasks(); snapshotCommitted(); rememberHistory(); return true;
    },
    changed: () => untracked(() => activityRevision.set(activityRevision() + 1)),
  });
  cancelActivityFill = activityFill.cancel;
  const activityMaterialization = {
    state: (ids: readonly string[]) => { activityRevision(); return activityFill.state(ids); },
    request: activityFill.request,
    hasFailed: () => { activityRevision(); return activityFill.hasFailed(); },
    retryFailed: activityFill.retryFailed,
  };
  async function refreshHistory(valid: () => boolean = current, lane = operationLane, syncDuringEdit = false) {
    const request = lane.request;
    if (target.kind !== 'session') return null;
    const revision = historyRevision, metadataRevision = historyMetadataRevision, titleAtStart = titleEventRevision;
    const session = record(unwrap(await request(`/api/session/${encodeURIComponent(target.id)}?${query(target.directory)}`)));
    if (!laneCurrent(lane) || !valid()) throw new Error('Session history source changed');
    if (session.id !== target.id) throw new Error('Invalid session history authority');
    if (session.parentID !== undefined && session.parentID !== null && typeof session.parentID !== 'string') throw new Error('Invalid session parent authority');
    if (titleAtStart === titleEventRevision) {
      const time = record(session.time);
      adoptTitle(session.title, time.updated ?? time.created);
    }
    const parentID = typeof session.parentID === 'string' && session.parentID ? session.parentID : null;
    const previousParent = parentAuthority();
    if (!previousParent.fresh || previousParent.parentID !== parentID) parentAuthority.set({ parentID, fresh: true });
    const value = session.revert ? nativeRevertFrom(session.revert) : null;
    if (revision === historyRevision) {
      if (!committingEdit() || syncDuringEdit) setRevert(value);
      if (metadataRevision === historyMetadataRevision && (!committingEdit() || syncDuringEdit)) historyMetadataSWR.markFresh();
    }
    return !committingEdit() || syncDuringEdit ? revert() : value;
  }
  function historyActionSnapshot(): NativeSessionHistorySnapshot {
    return { messages: messages(), revert: revert(), more: more(), cursor, revision: historyRevision,
      ready: messagesLoaded && resolvedAuthority() && !hasGap() && !historyRepairPending() && !messageReadError() && !historyError() && messages().every(message => authorityMessageIDs.has(message.id)) };
  }
  async function prepareHistoryAction(valid: () => boolean) {
    const lane = operationLane;
    await load(false, ['messages'], lane);
    if (!laneForeground(lane) || !valid()) throw new Error('Session history source changed');
    // load preserves display on failure; a mutation additionally requires a fresh successful marker read.
    await refreshHistory(valid, lane);
    if (historyError()) {
      // An explicit slash retry owns retrying the failed opaque page. Do not
      // require a separate scroll gesture or drop the pages already adopted.
      if (more() && cursor) await loadOlder(false, lane);
      else if (!more()) historyError.set('');
      if (!laneForeground(lane) || !valid()) throw new Error('Session history source changed');
    }
    if (!historyActionSnapshot().ready) throw new Error('Session history authority is unknown');
  }
  function trimCommitted(boundary: string) {
    if (committedHiddenIDs.has(boundary)) return;
    committedHiddenIDs.add(boundary);
    void historyCache.invalidate(cacheKey).catch(() => {}); rememberedRows = undefined;
    const rows = messages(), index = rows.findIndex(message => message.id === boundary);
    batch(() => {
      if (historyPresentationListener) presentHistory('reset', { revert: null, hasGap: false, resolved: false, historyGeneration: historyGeneration() + 1, repairPending: historyRepairPending() || index < 0 });
      resetHistoryAuthority();
      streaming.clear(); catchup = undefined; hasGap.set(false);
      if (index >= 0) { rows.slice(index).forEach(message => committedHiddenIDs.add(message.id)); messages.set(rows.slice(0, index)); }
      else { historyNeedsReset = true; historyRepairPending.set(true); }
      authorityMessageIDs = new Set(messages().filter(message => authorityMessageIDs.has(message.id)).map(message => message.id));
      historyRevision++; revertSource.set(null); updateTasks();
    });
    snapshotCommitted();
  }
  async function repairCommittedHistory(lane = operationLane) {
    const request = lane.request, foreground = () => laneForeground(lane);
    if (!historyNeedsReset) return;
    const revision = historyRevision;
    let page: ReturnType<typeof messagesFrom>;
    try { page = messagesFrom(await request(`${scoped('message')}&limit=20&order=desc`), false); }
    catch (failure) {
      if (foreground() && revision === historyRevision) batch(() => { const message = failure instanceof Error ? failure.message : String(failure); if (historyPresentationListener) presentHistory('failure', { readError: message }); messageReadError.set(message); });
      throw failure;
    }
    if (!foreground()) throw new Error('Session history source changed');
    if (revision !== historyRevision) throw new Error('Session history source changed');
    const rows = stableHistoryMessages(messages(), page.messages);
    batch(() => {
      if (historyPresentationListener) presentHistory('successful-history', { rows, hasGap: false, more: !page.complete, repairPending: false, resolved: true, readError: '' });
      streaming.clear(); catchup = undefined; olderCursors.clear(); hasGap.set(false); messages.set(rows); cursor = page.cursor; more.set(!page.complete); messagesLoaded = true;
      authorityMessageIDs = new Set(page.messages.map(message => message.id)); seedProvisionalIDs.clear(); seedCursorUnknown = false;
      historyNeedsReset = false; historyRepairPending.set(false);
      resolvedAuthority.set(true);
      updateTasks();
      messageReadError.set('');
    });
    snapshotCommitted();
    rememberHistory();
  }
  async function commitStagedRevertBeforeSend(lane: OperationLane, foreground = () => laneForeground(lane)) {
    const request = lane.request;
    if (target.kind !== 'session') return;
    const marker = await refreshHistory(foreground, lane);
    if (!foreground()) throw new Error('Session history source changed');
    if (marker) {
      try { await request(scoped('revert/commit'), 'POST'); }
      catch (failure) {
        // A lost response may already have committed. Only fresh authority can clear it.
        if (foreground()) { try { await refreshHistory(foreground, lane); await repairCommittedHistory(lane); } catch { /* Retain the last valid marker and original write failure. */ } }
        throw failure;
      }
      if (!foreground()) throw new Error('Session history source changed');
      trimCommitted(marker.messageID);
    }
    await repairCommittedHistory(lane);
  }
  async function readSessionRevert(lane: OperationLane, valid: () => boolean) {
    const session = record(unwrap(await lane.request(`/api/session/${encodeURIComponent(target.id)}?${query(target.directory)}`)));
    if (!laneCurrent(lane) || !valid()) throw new Error('Session history source changed');
    if (session.id !== target.id) throw new Error('Invalid session history authority');
    return session.revert ? nativeRevertFrom(session.revert) : null;
  }
  async function commitStagedEditBeforeSend(messageID: string, lane: OperationLane, foreground = () => laneForeground(lane)) {
    const request = lane.request;
    if (target.kind !== 'session') return;
    const previousRevert = await readSessionRevert(lane, foreground);
    if (!foreground()) throw new Error('Session history source changed');
    if (previousRevert?.files?.length) throw new Error('The selected user message is unavailable');
    if (busy()) {
      await request(scoped('interrupt'), 'POST', { resume: false });
      if (!foreground()) throw new Error('Session history source changed');
      await request(`/api/experimental/session/${encodeURIComponent(target.id)}/wait?${query(target.directory)}`, 'POST');
      if (!foreground()) throw new Error('Session history source changed');
    }
    const staged = nativeRevertFrom(await request(scoped('revert/stage'), 'POST', { messageID, files: false }));
    if (!foreground()) throw new Error('Session history source changed');
    if (staged.messageID !== messageID) throw new Error('Invalid revert acknowledgement');
    try {
      await request(scoped('revert/commit'), 'POST');
    } catch (failure) {
      if (foreground()) {
        try {
          if (previousRevert) {
            const restored = nativeRevertFrom(await request(scoped('revert/stage'), 'POST', { messageID: previousRevert.messageID, files: Boolean(previousRevert.files?.length) }));
            if (foreground()) setRevert(restored);
          } else {
            await request(scoped('revert'), 'DELETE');
            if (foreground() && revertSource()) setRevert(null);
          }
        } catch {
          try { await refreshHistory(foreground, lane, true); await repairCommittedHistory(lane); } catch { /* Retain authoritative state and original write failure. */ }
        }
      }
      throw failure;
    }
    if (!foreground()) throw new Error('Session history source changed');
    stagedEdit.set(null);
    trimCommitted(messageID);
    await repairCommittedHistory(lane);
  }
  function publishStream() {
    if (!foreground()) return;
    // Token batches only replace touched rows; unchanged history keeps its identity.
    const replacements = new Map([...streaming].map(([key, entry]) => [key, entry.message]));
    const previous = messages();
    const committed: Message[] | undefined = messageCommitListeners.size ? [] : undefined;
    const replace = (message: Message) => { const value = replacements.get(message.id); replacements.delete(message.id); return value ?? message; };
    const next = previous.map(committed ? message => { const value = replace(message); if (value !== message) committed.push(value); return value; } : replace);
    const rows = hasGap() ? next : [...next, ...replacements.values()];
    if (committed && !hasGap()) for (const value of replacements.values()) committed.push(value);
    if (rows.length !== previous.length || rows.some((message, index) => message !== previous[index])) batch(() => {
      if (historyPresentationListener && rows.length !== previous.length && revertSource()) presentHistory('presentation', { rows });
      messages.set(rows);
    });
    if (tasksDirty) { tasksDirty = false; updateTasks(); }
    if (committed?.length) emitMessageCommit({ kind: 'patch', messages: committed });
  }
  function bufferStream(message: Message) {
    streaming.set(message.id, { message, revision: ++streamRevision });
    if (!deltaTimer) deltaTimer = setTimeout(() => { deltaTimer = undefined; publishStream(); }, 32);
  }
  const checkpointPart = (message: Message) => message.role === 'compaction' || message.projectionInfo?.clientRole === 'compaction'
    ? getSessionCompactionCard(message.content) ?? getSessionCompactionCard(message.cards) : undefined;
  function projectCompactionEvent(event: RuntimeEvent) {
    const { type, body } = event;
    const inputID = text(body.inputID);
    const starting = type === 'session.compaction.started';
    const failed = type === 'session.compaction.failed';
    const ended = type === 'session.compaction.ended';
    const last = messages().at(-1);
    let previous = last && (streaming.get(last.id)?.message ?? last);
    if (!starting && previous && !checkpointPart(previous)) {
      previous = messages().findLast(message => inputID ? message.id === inputID : !!checkpointPart(message));
      if (previous) previous = streaming.get(previous.id)?.message ?? previous;
    }
    const current = previous && checkpointPart(previous);
    const running = current?.status === 'running' && (!inputID || inputID === previous?.id);
    const checkpointID = starting ? inputID || messageIDFromEventID(event.id) : inputID || (running ? previous?.id : undefined);
    if (!checkpointID || committedHiddenIDs.has(checkpointID) || (!starting && current?.status === 'running' && !running)) return;
    if (starting || failed && !running) {
      if (streaming.has(checkpointID) || messages().some(message => message.id === checkpointID)) return;
    } else if (!running) return;
    if (!starting && !failed && !ended && (type !== 'session.compaction.delta' || !text(body.text))) return;
    const prior = !starting && running ? current : undefined;
    const summary = starting ? undefined : ended ? (typeof body.text === 'string' ? body.text : prior?.summary)
      : failed ? undefined : text(prior?.summary) + text(body.text);
    const created = prior ? previous?.time?.created ?? event.created : event.created;
    const message = messageFrom({ type: 'compaction', id: checkpointID, sessionID: target.id,
      status: failed ? 'failed' : ended ? 'completed' : 'running', reason: body.reason ?? prior?.reason,
      time: { created, ...(failed || ended ? { completed: event.created } : {}) }, summary,
      recent: typeof body.recent === 'string' ? body.recent : prior?.recent, ...(failed ? { error: body.error } : {}) });
    if (!message) return;
    bufferStream(message);
    if (starting || failed || ended) publishStream();
  }
  function prepareMessages(next: Message[], streamAtStart: number, retainLive = true) {
    const dropped = new Map<string, Message>();
    for (const message of next) {
      const overlay = streaming.get(message.id);
      if (!overlay) continue;
      if (overlay.revision > streamAtStart && overlay.message.role !== 'user') {
        if (target.kind === 'session') {
          const merged = reconcileStreamOverlay(message, overlay.message);
          if (merged !== overlay.message) streaming.set(message.id, { message: merged, revision: overlay.revision });
        }
        continue;
      }
      const incoming = checkpointPart(message);
      const live = incoming?.status === 'running' ? checkpointPart(overlay.message) : undefined;
      // A running history snapshot may not contain the already streamed summary or terminal event.
      if (incoming && live) {
        const summary = text(live.summary), snapshot = text(incoming.summary);
        if (live.status !== 'running' || summary.length > snapshot.length && summary.startsWith(snapshot)) continue;
      }
      dropped.set(message.id, overlay.message);
      streaming.delete(message.id);
    }
    const previous = messages();
    const shown = retainLive ? new Map(previous.map(message => [message.id, message])) : undefined;
    const adopted = shown ? next.map(message => retainStreamedBody(dropped.get(message.id) ?? shown.get(message.id), message)) : next;
    const rows = stableHistoryMessages(previous, mergeMessages(adopted, [...streaming.values()].map(entry => entry.message)));
    return rows;
  }
  function schedule(changed: ChatDomain[] = allChatDomains) {
    if (cacheKey && target.kind === 'session' && changed.includes('messages')) invalidateHistoryValidation();
    changed.forEach(domain => pendingRefresh.add(domain));
    if (!foreground() || timer || target.kind === 'session' && !nativeStreamReady) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!foreground() || target.kind === 'session' && !nativeStreamReady) return;
      const selected = [...pendingRefresh]; pendingRefresh.clear();
      void load(false, selected);
    }, 120);
  }
  /** While older history remains, display starts at an authored user. An older page then adds whole turns above
   *  instead of growing the top turn's row from its top, which the native List shows as a jump. */
  const presentedMessages = () => {
    const rows = visibleMessages();
    if (target.kind !== 'session' || !more()) return rows;
    const start = rows.findIndex(isAuthoredUser);
    return start > 0 ? rows.slice(start) : rows;
  };
  const initialHistoryPending = () => fillInitialContext && current()
    && !messageReadError() && !historyError() && (!messagesResolved() || more() && initialHistoryReadyGeneration() !== historyGeneration());
  /**
   * A window that already starts at an authored user (or has no older history) can be shown while the opening fill
   * keeps paging above it, because an older page then adds whole turns above the reader instead of growing the newest
   * turn from its top. Holding the whole transcript back until the fill finishes is what made a reopen wait on a
   * spinner even though the rows were already there. A window without an authored user still waits, and so does a
   * pending revert repair.
   */
  const historyDisplayable = () => historySeedShown()
    || (messagesResolved() && !historyRepairPending() && (!more() || visibleMessages().some(isAuthoredUser)));
  function clearInitialHistoryTimer() {
    if (initialHistoryTimer !== undefined) clearTimeout(initialHistoryTimer);
    initialHistoryTimer = undefined;
  }
  function finishInitialHistory() {
    clearInitialHistoryTimer();
    initialHistoryReadyGeneration.set(historyGeneration());
  }
  function updateInitialHistory(lane: OperationLane) {
    const generation = historyGeneration();
    if (!fillInitialContext || initialHistoryReadyGeneration() === generation) return;
    if (!more()) { finishInitialHistory(); return; }
    if (historyError()) return;
    const fill = initialFill?.generation === generation ? initialFill : { generation, requests: 0, hasAuthoredUser: false };
    initialFill = fill;
    const rows = presentedMessages();
    fill.hasAuthoredUser = rows.some(row => isAuthoredUser(row) && authorityMessageIDs.has(row.id));
    if (!fill.hasAuthoredUser) { clearInitialHistoryTimer(); return; }
    if (fill.requests >= 3 || hasEnoughInitialContext(rows, { minHeight: 560 })) { finishInitialHistory(); return; }
    if (initialHistoryTimer !== undefined || !laneForeground(lane)) return;
    const started = activation;
    initialHistoryTimer = setTimeout(() => {
      initialHistoryTimer = undefined;
      if (started === activation && generation === historyGeneration() && laneCurrent(lane)) finishInitialHistory();
    }, 1200);
  }
  function canFillInitialHistory(fill: InitialHistoryFill, lane: OperationLane) {
    return fillInitialContext && laneForeground(lane) && active() && fill.generation === historyGeneration()
      && fill.generation !== initialHistoryReadyGeneration() && messagesResolved() && !hasGap() && !historyRepairPending()
      && !messageReadError() && !historyError() && more() && !!cursor && (!fill.hasAuthoredUser || fill.requests < 3);
  }
  function loadInitialHistory(lane: OperationLane) {
    if (!olderFlight && initialFill && canFillInitialHistory(initialFill, lane)) void loadOlderPages(true, lane, initialFill);
  }
  function loadOlder(automatic = false, lane = operationLane) {
    return loadOlderPages(automatic, lane);
  }
  async function loadOlderPages(automatic: boolean, lane: OperationLane, opening?: InitialHistoryFill): Promise<void> {
    const foreground = () => laneForeground(lane), current = () => laneCurrent(lane);
    if (!foreground() || !cursor || automatic && historyError()) return;
    if (olderFlight) return olderFlight;
    const activeAtStart = activation;
    const valid = () => foreground() && activeAtStart === activation;
    batch(() => { if (historyPresentationListener && historyError()) presentHistory('presentation', { historyError: '' }); olderLoading.set(true); historyError.set(''); });
    const work = Promise.resolve().then(async () => {
      // Serialize history writes without putting a cursor read behind forms, inbox or permissions.
      if (snapshotHistoryFlight) await snapshotHistoryFlight;
      if (opening) {
        // Searching for the first authored turn can outlast the three requests used to fill a short window.
        while (valid() && canFillInitialHistory(opening, lane)) {
          const at = cursor;
          await loadSnapshot(true, ['messages'], lane, false, opening);
          if (cursor === at) {
            if (valid() && opening.generation === historyGeneration() && opening.hasAuthoredUser && opening.requests >= 3) finishInitialHistory();
            break;
          }
        }
        return;
      }
      // A page inside a hidden partial turn reveals nothing, so keep paging until a whole turn appears above.
      const head = () => presentedMessages()[0]?.id, before = head();
      const partialTurnHidden = () => visibleMessages().findIndex(isAuthoredUser) > 0;
      for (let pages = 0; pages < 50 && valid() && cursor; pages++) {
        const at = cursor;
        await loadSnapshot(true, ['messages'], lane);
        if (!valid() || cursor === at || !more() || head() !== before || !partialTurnHidden()) break;
      }
    });
    olderFlight = work;
    try { await work; }
    finally {
      if (olderFlight === work) olderFlight = undefined;
      if (current()) olderLoading.set(false);
      if (current() && queued && !flight) { queued = false; schedule([]); }
      if (valid() && !opening && !automatic) loadInitialHistory(lane);
    }
  }
  function load(older = false, selected: ChatDomain[] = allChatDomains, lane = operationLane): Promise<void> {
    return older ? loadOlder(false, lane) : loadSnapshot(false, selected, lane);
  }
  async function loadSnapshot(older = false, selected: ChatDomain[] = allChatDomains, lane = operationLane, passive = false, opening?: InitialHistoryFill): Promise<void> {
    const request = lane.request, current = () => laneCurrent(lane);
    if (!current() || older && !cursor) return;
    if (!older && (flight || olderFlight)) {
      const remaining = passive && flight && flightActivation === activation ? selected.filter(domain => !flightDomains.includes(domain)) : selected;
      if (remaining.length) { queued = true; remaining.forEach(domain => pendingRefresh.add(domain)); }
      return flight ?? olderFlight;
    }
    const activeAtStart = activation;
    const valid = () => current() && activeAtStart === activation;
    const statusAtStart = liveRevision, blockingAtStart = blockingRevision;
    const streamAtStart = streamRevision;
    const errorAtStart = error();
    const readsMessages = selected.includes('messages');
    const reuseHistory = !older && passive && historySWR.isFresh();
    if (!older) loading.set(!messagesLoaded && messages().length === 0);
    const errors: unknown[] = [];
    const apply = async (work: () => Promise<void>) => { try { await work(); } catch (failure) { errors.push(failure); } };
    const applyMessageRead = async (work: () => Promise<void>) => apply(async () => {
      try { await work(); }
      catch (failure) {
        if (valid()) {
          const message = failure instanceof Error ? failure.message : String(failure);
          batch(() => {
            if (historyPresentationListener) presentHistory('failure', { readError: message, ...(older ? { historyError: message } : {}) });
            messageReadError.set(message);
            if (older) historyError.set(message);
            if (initialFill?.generation === historyGeneration() && initialFill.hasAuthoredUser) finishInitialHistory();
          });
          snapshotCommitted(message);
        }
        throw failure;
      }
    });
    let historyReadFailed = false;
    let adoptedMessages = false;
    let assistantReadPage: ReturnType<typeof messagesFrom> | undefined, assistantReadSnapshot: Row | undefined;
    let historyValidation: { revision: number; at: number } | undefined;
    const sessionStatusRead = !older && target.kind === 'session' && selected.includes('status') ? apply(async () => {
      try {
        const value = activeFrom(await request('/api/session/active'), target.id);
        if (valid() && statusAtStart === liveRevision) {
          idleConfirmed = !value;
          busy.set(value);
          if (!value) retry.set(null);
          else if (cacheKey) invalidateHistoryValidation();
        }
      } catch (failure) {
        if (valid() && statusAtStart === liveRevision) {
          idleConfirmed = false;
          if (cacheKey) invalidateHistoryValidation();
        }
        throw failure;
      }
    }) : Promise.resolve();
    const historyRead = !older && target.kind === 'session' && (selected.includes('messages') || selected.includes('status'))
      && (!passive || !nativeStreamReady || streamDisconnected || !parentAuthority().fresh || !historyMetadataSWR.isFresh())
      ? apply(async () => {
        try { await refreshHistory(valid, lane); }
        catch (failure) {
          historyReadFailed = true;
          if (valid()) {
            invalidateHistoryMetadata();
            if (historyPresentationListener) batch(() => presentHistory('failure'));
          }
          throw failure;
        }
      }) : Promise.resolve();
    const messageRead = readsMessages ? applyMessageRead(async () => {
          // A long tool-only tail hides the latest turn: widen the automatic search pages (40, 80, 100)
          // so the opening fill costs a few round trips instead of one per 20 rows.
          const pageLimit = target.kind === 'assistant' ? 30 : opening ? opening.requests === 0 ? 40 : opening.requests === 1 ? 80 : 100 : 20;
          const path = target.kind === 'assistant'
            ? `${assistantPath(target.id, 'contact/messages')}?limit=30${older && cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`
            : `${scoped('message')}&limit=${pageLimit}${older && cursor ? `&cursor=${encodeURIComponent(cursor)}` : '&order=desc'}`;
          const initialGeneration = historyGeneration();
          // Make the Relay round trips concurrent. Publish only after the metadata fence, and
          // refetch if its revert boundary changed while this first page was in flight.
          const initialPage = !older && !messagesLoaded && localRelaySession()
            ? request(path).then(value => ({ ok: true as const, value }), failure => ({ ok: false as const, failure })) : undefined;
          await historyRead;
          if (reuseHistory) await sessionStatusRead;
          if (!valid()) return;
          if (reuseHistory && !historyReadFailed && idleConfirmed && historySWR.isFresh()) {
            if (!resolvedAuthority()) batch(() => {
              if (historyPresentationListener) presentHistory('successful-history', { resolved: true });
              resolvedAuthority.set(true);
              updateInitialHistory(lane);
              updateTasks();
              adoptedMessages = true;
            });
            return;
          }
          if (!older && cacheKey && target.kind === 'session') invalidateHistoryValidation();
          const validationAtStart = historyValidationRevision;
          const historyAtStart = historyRevision;
          const prefetched = initialPage && initialGeneration === historyGeneration() ? await initialPage : undefined;
          if (prefetched && !prefetched.ok) throw prefetched.failure;
          if (opening) {
            if (!valid() || !canFillInitialHistory(opening, lane)) return;
            opening.requests++;
          }
           let page = messagesFrom(prefetched ? prefetched.value : await request(path), target.kind === 'assistant', pageLimit);
           if (!valid()) return;
          if (historyAtStart !== historyRevision) { queued = true; pendingRefresh.add('messages'); return; }
          if (page.generation !== undefined && contactGeneration !== undefined && page.generation < contactGeneration) return;
          if (page.generation === contactGeneration && page.revision !== undefined && page.revision < contactRevision) return;
           const reset = page.generation !== undefined && contactGeneration !== undefined && page.generation > contactGeneration;
           if (older && !reset && !page.complete && page.cursor && (page.cursor === cursor || olderCursors.has(page.cursor))) throw new Error('History cursor did not advance');
           if (reset || historyNeedsReset) catchup = undefined;
           // Bridge a sliding tail to the loaded window before presenting it as contiguous.
           if (!older && !reset && messagesLoaded && messages().length && !page.complete) {
             const known = catchup?.anchors ?? authorityMessageIDs;
             let boundary = page;
             let overlap = page.messages.some(message => known.has(message.id));
             const freshIDs = new Set(page.messages.map(message => message.id));
             let visited = new Set<string>();
             if (!overlap && catchup && catchup.page.generation === page.generation && catchup.page.messages.some(message => freshIDs.has(message.id))) {
               boundary = catchup.page;
               visited = new Set(catchup.visited);
               page = { ...page, messages: mergeHistoryMessages(catchup.page.messages, page.messages), cursor: catchup.page.cursor, complete: catchup.page.complete };
               overlap = page.messages.some(message => known.has(message.id));
             }
             for (let count = 0; !overlap && !boundary.complete && boundary.cursor && count < 5; count++) {
               if (visited.has(boundary.cursor)) throw new Error('History cursor did not advance');
               visited.add(boundary.cursor);
               const before = boundary.cursor;
               const nextPath = target.kind === 'assistant'
                ? `${assistantPath(target.id, 'contact/messages')}?limit=30&before=${encodeURIComponent(boundary.cursor)}`
                : `${scoped('message')}&limit=20&cursor=${encodeURIComponent(boundary.cursor)}`;
               boundary = messagesFrom(await request(nextPath), target.kind === 'assistant');
               if (!valid()) return;
               if (historyAtStart !== historyRevision) { catchup = undefined; queued = true; pendingRefresh.add('messages'); return; }
               if (boundary.generation !== page.generation) { catchup = undefined; queued = true; pendingRefresh.add('messages'); return; }
               if (!boundary.complete && boundary.cursor === before) throw new Error('History cursor did not advance');
               overlap = boundary.messages.some(message => known.has(message.id));
               page = { ...page, messages: mergeHistoryMessages(boundary.messages, page.messages), cursor: boundary.cursor, complete: boundary.complete };
             }
              if (!overlap && !boundary.complete) { catchup = { page, anchors: known, visited }; batch(() => { if (historyPresentationListener) presentHistory('presentation', { hasGap: true }); hasGap.set(true); }); return; }
           }
           if (!older) catchup = undefined;
          let afterOlderHistoryCommit: void | (() => void) = undefined;
          if (older) {
            const rest = dependencies.beforeOlderHistoryCommit?.();
            if (rest) afterOlderHistoryCommit = await rest;
            if (!valid()) return;
          }
          if (historyAtStart !== historyRevision) { queued = true; pendingRefresh.add('messages'); return; }
           contactGeneration = page.generation;
          contactRevision = page.revision ?? contactRevision;
           const previous = messages();
           const coverage = new Set(reset || historyNeedsReset || !messagesLoaded || !older && page.complete ? [] : authorityMessageIDs);
            page.messages.forEach(message => coverage.add(message.id));
            batch(() => {
              const replacing = historyNeedsReset;
              // Preparing rows only reconciles the existing stream overlay; signals are still unchanged.
              if (reset || replacing) streaming.clear();
              let rows: Message[];
              if (replacing || !messagesLoaded || reset || !older && page.complete) rows = prepareMessages(page.messages, streamAtStart, !reset && !replacing);
              else if (!older && target.kind === 'assistant' && page.messages.length) {
                const first = page.messages[0]!;
                const pageIDs = new Set(page.messages.map(message => message.id));
                const olderHistory = previous.filter(message => authorityMessageIDs.has(message.id) && !pageIDs.has(message.id)
                  && ((message.ordinal ?? 0) < (first.ordinal ?? 0) || message.ordinal === first.ordinal && message.id < first.id));
                rows = prepareMessages([...olderHistory, ...page.messages], streamAtStart);
              } else if (!older) {
                const pageIDs = new Set(page.messages.map(message => message.id));
                const base = seedProvisionalIDs.size ? previous.filter(message => !seedProvisionalIDs.has(message.id) || pageIDs.has(message.id)) : previous;
                const known = new Set(base.map(message => message.id));
                const first = page.messages.find(message => known.has(message.id));
                const boundary = first ? base.findIndex(message => message.id === first.id) : -1;
                rows = prepareMessages(boundary >= 0 ? [...base.slice(0, boundary), ...page.messages] : mergeMessages(base, page.messages), streamAtStart);
              } else rows = prepareMessages(mergeHistoryMessages(previous, page.messages, true), streamAtStart);
              const ownsCursor = older || !messagesLoaded || !previous.length || reset || page.complete || seedCursorUnknown;
              if (historyPresentationListener) presentHistory(historyReadFailed ? 'failure' : 'successful-history', { rows, more: ownsCursor ? !page.complete : more(), hasGap: reset || page.complete || !older ? false : hasGap(),
                repairPending: replacing ? false : historyRepairPending(), resolved: true, readError: '', historyError: older ? '' : historyError(), historyGeneration: historyGeneration() + (reset ? 1 : 0) });
              if (reset) { resetHistoryAuthority(); streaming.clear(); }
              const pendingID = text(pendingInboxAdmission()?.id);
              if (!older && !reset && !replacing && (pendingID || dependencies.beforeInboxDelivery && inbox().length)) {
                const queuedIDs = new Set(inbox().map(item => text(item.id)));
                if (pendingID) queuedIDs.add(pendingID);
                for (const message of page.messages) {
                  if (message.role === 'user' && queuedIDs.has(message.id) && !authorityMessageIDs.has(message.id)) terminalInbox(message.id, 'delivered');
                }
              }
              if (rows !== previous) messages.set(rows);
              if (replacing) { historyNeedsReset = false; historyRepairPending.set(false); }
             if (reset) olderCursors.clear();
             else if (older && cursor) olderCursors.add(cursor);
             else if (!messagesLoaded || !previous.length || page.complete) olderCursors.clear();
             if (ownsCursor) { cursor = page.cursor; more.set(!page.complete); }
             messagesLoaded = true;
             if (!older) { seedProvisionalIDs.clear(); seedCursorUnknown = false; }
              authorityMessageIDs = new Set(messages().filter(message => coverage.has(message.id)).map(message => message.id));
              if (reset || page.complete || !older) hasGap.set(false);
               resolvedAuthority.set(true);
                messageReadError.set('');
                if (older) historyError.set('');
               updateInitialHistory(lane);
              updateTasks();
              adoptedMessages = true;
            });
             afterOlderHistoryCommit?.();
             snapshotCommitted();
             if (!older && target.kind === 'assistant') assistantReadPage = page;
             if (!historyReadFailed) {
               rememberHistory();
               if (!older) historyValidation = { revision: validationAtStart, at: Date.now() };
             }
        }) : historyRead;
    if (older) { await messageRead; return; }
    snapshotHistoryFlight = messageRead;
    void messageRead.then(() => {
      if (snapshotHistoryFlight === messageRead) snapshotHistoryFlight = undefined;
       if (adoptedMessages && valid()) loadInitialHistory(lane);
    });
    const work = (async () => {
      await Promise.all([
        ...(selected.includes('goal') && goalObservers ? [goalCore.refresh()] : []),
        messageRead,
        sessionStatusRead,
        ...(target.kind === 'assistant' && selected.includes('status') ? [apply(async () => {
             const queueEpoch = assistantQueueEpoch, queueGeneration = historyGeneration();
             const value = record(await request('/api/yuri/assistants/snapshot'));
             if (!Array.isArray(value.assistants) || value.partial === true || value.complete === false) throw new Error('Invalid assistants snapshot');
             const bot = list(value.assistants).find(item => item.id === target.id);
             if (!bot) throw new Error('Assistant unavailable');
             if (valid() && statusAtStart === liveRevision) busy.set(bot.working === true || !!bot.activeContactTurn);
             if (!assistantQueue || !valid() || !foreground() || queueEpoch !== assistantQueueEpoch) return;
             if (queueGeneration !== historyGeneration()) { schedule(['status']); return; }
             const revision = value.revision;
             if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) {
               if (revision < assistantQueueRevision) return;
               assistantQueueRevision = revision;
             } else if (assistantQueueRevision >= 0 || Array.isArray(bot.activeContactTurns)) return;
             assistantReadSnapshot = bot;
             const previous = assistantQueue(), next = assistantQueueFrom(bot);
             if (next?.head !== previous?.head || next && previous && (next.waiting.size !== previous.waiting.size
               || [...next.waiting].some(([id, turn]) => previous.waiting.get(id) !== turn))) assistantQueue.set(next);
        })] : []),
        historyRead,
        ...(target.kind === 'session' ? [
           ...(selected.includes('inbox') ? [apply(async () => { const value = await readInbox(lane); if (valid() && blockingAtStart === blockingRevision) inbox.set(value.filter(item => !inboxTerminals.has(text(item.id)))); })] : []),
          ...(selected.includes('permissions') ? [apply(async () => { const value = rowsFrom(await request(`/api/permission/request?${query(target.directory)}`)).filter(item => item.sessionID === target.id); if (valid() && blockingAtStart === blockingRevision) permissions.set(value); })] : []),
          ...(selected.includes('forms') ? [apply(async () => { const value = rowsFrom(await request(scoped('form'))); if (valid() && blockingAtStart === blockingRevision) forms.set(value); })] : []),
        ] : []),
      ]);
      if (valid() && assistantReadPage && assistantReadSnapshot && assistantReadPage.generation === contactGeneration) {
        void confirmAssistantRead(lane, assistantReadPage, assistantReadSnapshot);
      }
        if (valid() && historyValidation?.revision === historyValidationRevision && laneForeground(lane)
           && !olderLoading() && !initialHistoryPending()
          && !pendingRefresh.has('messages')) rememberHistory(historyValidation.at);
       if (valid() && (errors.length || error() === errorAtStart)) error.set(errors.length ? errors.map(failure => failure instanceof Error ? failure.message : String(failure)).join('\n') : executionError());
    })();
    flightDomains = selected;
    flightActivation = activation;
    flight = work;
    try { await work; }
    finally {
      if (flight === work) flight = undefined;
      if (current()) loading.set(false);
      if (current() && queued && !olderFlight) { queued = false; schedule([]); }
    }
  }
  async function reconcile(submission: Submission, lane: OperationLane): Promise<boolean> {
    const request = lane.request, current = () => laneCurrent(lane);
    if (inboxTerminals.get(submission.id) === 'delivered') return true;
    if (target.kind === 'assistant') {
      const page = messagesFrom(await request(`${assistantPath(target.id, 'contact/messages')}?messageID=${encodeURIComponent(submission.id)}&limit=1`), true, 1);
      return page.messages.some(message => message.id === submission.id && message.role === 'user');
    }
    try {
      const pending = inboxFrom(await request(scoped('inbox')));
      if (pending.some(item => item.id === submission.id)) return true;
    } catch { /* A failed inbox read must still allow exact promoted-message recovery. */ }
    if (!current()) return false;
    const value = record(unwrap(await request(scoped(`message/${encodeURIComponent(submission.id)}`))));
    return (record(value.info).id ?? value.id) === submission.id;
  }
  function terminalInbox(inboxID: string, reason: 'delivered' | 'cancelled') {
    if (inboxTerminals.get(inboxID) === 'delivered') return;
    const item = reason === 'delivered' && foreground() ? inbox().find(row => row.id === inboxID) : undefined;
    if (item) { try { dependencies.beforeInboxDelivery?.(item); } catch { /* Presentation does not own inbox reconciliation. */ } }
    inboxTerminals.set(inboxID, reason);
    if (inboxTerminals.size > 4096) inboxTerminals.delete(inboxTerminals.keys().next().value!);
    blockingRevision++;
    batch(() => {
      inbox.set(inbox().filter(item => item.id !== inboxID));
      if (pendingInboxAdmission()?.id === inboxID) pendingInboxAdmission.set(null);
    });
    return item;
  }
  async function queuedAuthority(inboxID: string, lane: OperationLane) {
    const request = lane.request, current = () => laneCurrent(lane);
    const revision = blockingRevision;
    const rows = inboxFrom(await request(scoped('inbox')));
    if (!current()) throw new Error('Connection changed');
    if (revision === blockingRevision) inbox.set(rows.filter(item => !inboxTerminals.has(text(item.id))));
    return inboxTerminals.has(inboxID) ? undefined : rows.find(item => item.id === inboxID);
  }
  async function exactDelivered(messageID: string, lane: OperationLane) {
    const request = lane.request;
    if (inboxTerminals.get(messageID) === 'delivered') return true;
    try {
      const value = record(unwrap(await request(scoped(`message/${encodeURIComponent(messageID)}`))));
      const found = text(record(value.info).id) || text(value.id);
      if (found !== messageID) throw new Error('Invalid exact message authority');
      return true;
    } catch (failure) {
      if (record(failure).status === 404) return false;
      throw failure;
    }
  }
  async function recoverQueueEdit(lane = operationLane) {
    const current = () => laneCurrent(lane);
    await durable.whenReady();
    const edit = queueEdit();
    if (!edit || !current() || target.kind !== 'session') return false;
    const delivered = await exactDelivered(edit.id, lane);
    if (!current() || queueEdit() !== edit) return false;
    if (delivered) {
      terminalInbox(edit.id, 'delivered');
      // Do not erase text the user changed while this transfer was being checked.
      if (durable.matches(edit.text, edit.files)) { draft.set(''); attachments.set([]); queueEdit.set(null); await durable.flush(); }
      if (!current()) return false;
      error.set(t('chat.chatInput.toast.queueOperationFailed'));
      return false;
    }
    const pending = await queuedAuthority(edit.id, lane);
    if (!current() || queueEdit() !== edit) return false;
    if (pending) { error.set(t('chat.chatInput.toast.queueOperationStatusUnknown')); return false; }
    // DELETE settled and exact message authority confirms it was not consumed.
    terminalInbox(edit.id, 'cancelled'); queueEdit.set(null);
    await durable.flush();
    return true;
  }
  function mutateInbox(inboxID: string, work: (lane: OperationLane) => Promise<boolean>): Promise<boolean> {
    const lane = operationLane, current = () => laneCurrent(lane);
    if (!active() || !current() || target.kind !== 'session' || subagentPromptReadOnly()) return Promise.resolve(false);
    if (queueFlight) return queueBusy() === inboxID ? queueFlight : Promise.resolve(false);
    queueBusy.set(inboxID); queueError.set(''); error.set('');
    let flight: Promise<boolean> | undefined;
    flight = (async () => {
      try { await durable.whenReady(); if (!current() || subagentPromptReadOnly()) return false; return await work(lane); }
      catch (failure) { if (current()) queueError.set(failure instanceof Error ? failure.message : String(failure)); return false; }
      finally { if (queueFlight === flight) queueFlight = undefined; if (current()) queueBusy.set(''); }
    })();
    queueFlight = flight;
    return flight;
  }
  const cancelInbox = (inboxID: string) => mutateInbox(inboxID, async lane => {
    const request = lane.request, current = () => laneCurrent(lane);
    if (!await queuedAuthority(inboxID, lane) || subagentPromptReadOnly()) return false;
    await request(scoped(`inbox/${encodeURIComponent(inboxID)}`), 'DELETE');
    if (!current()) return false;
    terminalInbox(inboxID, 'cancelled');
    if (pendingSend()?.id === inboxID) { pendingSend.set(null); await durable.flush(); }
    return true;
  });
  const steerInbox = (inboxID: string) => mutateInbox(inboxID, async lane => {
    const request = lane.request, current = () => laneCurrent(lane);
    if (!await queuedAuthority(inboxID, lane) || subagentPromptReadOnly()) return false;
    await request(scoped(`inbox/${encodeURIComponent(inboxID)}`), 'PATCH', { delivery: 'steer' });
    if (!current()) return false;
    if (inboxTerminals.has(inboxID)) return inboxTerminals.get(inboxID) === 'delivered';
    blockingRevision++;
    inbox.set(inbox().map(item => item.id === inboxID ? { ...item, delivery: 'steer' } : item));
    schedule(['inbox', 'status']);
    return true;
  });
  const editInbox = (inboxID: string) => mutateInbox(inboxID, async lane => {
    const request = lane.request, current = () => laneCurrent(lane);
    const existing = queueEdit();
    if (existing && existing.id !== inboxID) throw new Error('请先确认上一项队列编辑的结果');
    if (existing) {
      if (await recoverQueueEdit(lane)) return true;
      if (!current() || queueEdit() !== existing || inboxTerminals.get(inboxID) === 'delivered') return false;
      await durable.flush();
      if (!current() || queueEdit() !== existing) return false;
      error.set('');
    }
    if (!existing) {
      if (draft() || attachments().length || pendingSend()) throw new Error('请先处理当前草稿，队列编辑不会覆盖已有输入');
      const revision = durable.revision();
      const item = await queuedAuthority(inboxID, lane);
      if (subagentPromptReadOnly()) return false;
      if (!item || item.delivery !== 'queue') throw new Error('该项已不在待发送队列中');
      const restored = inboxDraft(item);
      if (!current() || durable.revision() !== revision) throw new Error('草稿已改变，未覆盖新输入');
      draft.set(restored.text); attachments.set(restored.files);
      queueEdit.set({ id: inboxID, ...restored });
      await durable.flush();
    }
    if (!current()) return false;
    if (inboxTerminals.get(inboxID) !== 'delivered') await request(scoped(`inbox/${encodeURIComponent(inboxID)}`), 'DELETE');
    if (!current()) return false;
    return recoverQueueEdit(lane);
  });
  async function discardQueueEdit() {
    const lane = operationLane, current = () => laneCurrent(lane);
    await durable.whenReady();
    if (!current() || !queueEdit() || queueFlight) return false;
    // Explicit UI action only: discard the recovered composer payload, not the server item.
    draft.set(''); attachments.set([]); queueEdit.set(null);
    await durable.flush(); return true;
  }
  function recoverPendingSend(): Promise<boolean> {
    const lane = operationLane, current = () => laneCurrent(lane);
    if (recoveryFlight) return recoveryFlight;
    const flight = (async () => {
      await durable.whenReady();
      const pending = pendingSend();
      if (!current() || !pending || sending()) return false;
      const references = submissionReferences(pending);
      if (references.references.length && !referenceCurrent()) throw new Error('native-reference-scope-changed');
      if (pending.command || pending.inputMode === 'shell') {
        error.set('上次命令结果未知，请核对会话；不会自动重复执行'); return false;
      }
      const revision = durable.draftRevision();
      let found = false;
      try { found = await reconcile(pending, lane); } catch (failure) { if (record(failure).status !== 404) throw failure; }
      if (references.references.length && !referenceCurrent()) throw new Error('native-reference-scope-changed');
      if (!found || !current() || pendingSend()?.id !== pending.id) return false;
      admitted(pending, revision, lane);
      await durable.flush();
      return true;
    })().finally(() => { if (recoveryFlight === flight) recoveryFlight = undefined; });
    recoveryFlight = flight; return flight;
  }
  function pendingPreview() {
    const pending = pendingSend();
    if (!pending) return null;
    try { return promptPreview(pending, durable.draftRevision()); } catch { return null; }
  }
  /** Return a failed, never-dispatched prompt to the composer. An unknown result stays pending because the Host may already hold it. */
  async function editPendingSend() {
    const lane = operationLane, current = () => laneCurrent(lane);
    await durable.whenReady();
    const pending = pendingSend();
    if (!current() || !pending || pending.uncertain || sending() || queueEdit() || pending.command || pending.inputMode === 'shell') return false;
    const original = pending.references;
    if (!original) return false;
    const typed = draft();
    batch(() => {
      if (typed !== pending.text) {
        // Keep anything typed after the failed send below the restored message.
        const extra = typed.trim() && typed.trim() !== original.text.trim() ? `${original.text ? '\n' : ''}${typed}` : '';
        durable.setDocument({ text: original.text + extra, references: original.references, scope: durable.scope });
      }
      const present = attachments();
      const restored = pending.files.filter(file => !present.some(value => sameAttachment(value, file)));
      if (restored.length) attachments.set([...restored, ...present]);
      pendingSend.set(null);
    });
    await durable.flush();
    return current();
  }
  async function loadCommands(lane = operationLane) {
    const request = lane.request, current = () => laneCurrent(lane);
    if (!current() || target.kind !== 'session') return;
    const rows = rowsFrom(await request(`/api/command?location%5Bdirectory%5D=${encodeURIComponent(target.directory)}`));
    if (current()) commands.set(rows);
  }
  async function command(name: string, args = '') {
    const lane = operationLane;
    if (!active() || !current() || target.kind !== 'session' || sending() || historyBusy()) return false;
    if (pendingSend()) { error.set('上一条发送尚未确认，请先确认其结果'); return false; }
    if (!/^[\w:-]+$/.test(name)) { error.set('无效的命令名称'); return false; }
    try { if (!await admitNewInput(lane) || !laneCurrent(lane) || !active()) return false; } catch (failure) { if (laneCurrent(lane)) fail(failure); return false; }
    draft.set(`/${name}${args ? ` ${args}` : ''}`);
    return send();
  }
  function admitted(submission: Submission, expectedDraftRevision: number, lane: OperationLane) {
    if (!laneCurrent(lane)) return;
    batch(() => {
      if (durable.draftRevision() === expectedDraftRevision && durable.matchesDocument(submission.text, submission.references?.references)) durable.setDocument({ text: '', references: [], scope: durable.scope });
      for (const file of attachments()) if (submission.files.some(capturedFile => sameAttachment(file, capturedFile))) durable.removeAttachment(file);
      pendingSend.set(null);
      if (submission.quotes?.length) dependencies.onQuotesAdmitted?.(submission.quotes);
    });
  }
  async function send(options: SendOptions = {}, retryPending = false, goalAction?: 'pause' | 'resume' | 'clear', lane = operationLane) {
    const request = lane.request, current = () => laneCurrent(lane), foreground = () => laneForeground(lane);
    const referenceCurrent = () => current() && app.connection()?.id === connectionID;
    const retained = retryPending && firstSendLease?.inputID === pendingSend()?.id ? firstSendLease : undefined;
    const retainedCurrent = () => !!retained && retained === firstSendLease && firstSendCurrent();
    const canDispatch = () => retained ? current() && retainedCurrent() : foreground();
    if ((!active() && !retainedCurrent()) || sending() || !current()) return false;
    if (!lane.scope) { error.set('scope_required'); return false; }
    const releaseHistory = lane.history.acquireSend();
    if (!releaseHistory) return false;
    sending.set(true); error.set('');
    let submission: Submission | null = null;
    let dispatched = false;
    let historyFailed = false;
    let editCommitted = false;
    let newInput = false;
    let editMessageID: string | null = null;
    const goalArm = { ...(options.goalArm ?? goalCore.captureArm()) };
    const quotes = target.kind === 'session' && options.inputMode !== 'shell' ? options.quotes ?? [] : [];
    const pendingModelWrite = dependencies.pendingModelWrite?.();
    try {
      const capturedDraft = options.onDraftCaptured && durable.status() === 'ready' && !retryPending && !pendingSend()
        ? { revision: durable.draftRevision(), document: referenceSnapshot(), files: attachments().map(file => ({ ...file })) }
        : undefined;
      if (durable.status() !== 'ready' || retryPending) await durable.whenReady();
      if (!current()) return false;
      if (queueEdit()) { error.set('队列编辑尚未确认取消，不能重复发送'); return false; }
      submission = pendingSend();
      if (!retryPending && submission && !submission.uncertain && submission.files.some(file => file.kind !== 'contact' && localAttachmentURI(file.uri))
        && !durable.matches(submission.text, submission.files, submission.references?.references)) {
        // Attachment preparation can fail before prompt dispatch. An edited draft may start a fresh send.
        pendingSend.set(null);
        submission = null;
      }
      if (remote && goalAction) {
        error.set('remote_chat_action_unavailable');
        return false;
      }
      newInput = !submission;
      editMessageID = !goalAction && newInput && target.kind === 'session' ? stagedEdit() : null;
      if (newInput && !(target.kind === 'session' && !parentAuthority().fresh ? await admitNewInput(lane) : checkSendAdmission())) return false;
      if (goalAction && submission) { error.set('上一条发送尚未确认，请先确认其结果'); return false; }
      if (!goalAction && !submission && !(capturedDraft?.document.text ?? draft()).trim() && !(capturedDraft?.files ?? attachments()).length && !quotes.length) return false;
      if (submission && !retryPending && !durable.matches(submission.text, submission.files, submission.references?.references)) { error.set('上一条发送结果未知，请先重试确认后再发送新草稿'); return false; }
      const draftAtStart = capturedDraft?.revision ?? durable.draftRevision();
      if (!submission) {
        submission = goalAction
          ? { id: id(), text: '', files: [], delivery: 'steer', uncertain: false, inputMode: 'normal', references: { text: '', references: [], scope: { ...durable.scope } }, command: { name: 'goal', text: goalAction } }
          : { id: id(), text: capturedDraft?.document.text ?? draft(), files: capturedDraft?.files ?? attachments().map(file => ({ ...file })), delivery: editMessageID ? 'steer' : (busy() || compactionBarrier()) && dependencies.followUpBehavior?.() !== 'steer' ? 'queue' : 'steer', uncertain: false, inputMode: options.inputMode ?? 'normal', references: capturedDraft?.document ?? referenceSnapshot() };
        const literal = submission.text.replace(/^(\s*)\/\u2003/, '$1/');
        const invocation = slashCommand(literal);
        const tokenEnd = /^\s*\/\u2003?[^\s]+/.exec(submission.text)?.[0].length ?? 0;
        const authoredToken = !submission.references!.references.some(ref => ref.start < tokenEnd && ref.end > submission!.text.indexOf('/'));
        const goalPlan = remote || goalAction || !goalArm.armed && !authoredToken ? null : planGoalSubmission({ text: literal, armed: goalArm.armed, objectiveOverride: goalArm.objectiveOverride,
          inputMode: submission.inputMode, sessionKind: target.kind });
        if (goalPlan?.kind === 'invalid') { error.set(t('chat.goal.toast.actionFailed')); return false; }
        if (goalPlan?.kind === 'command' && (goalArm.armed || authoredToken)) {
          submission = { ...submission, command: { name: 'goal', text: goalPlan.command.text },
            ...(goalArm.armed && goalArm.objectiveOverride?.trim() ? { preparedText: goalArm.objectiveOverride.trim() } : {}) };
          goalArmCapture = { submissionID: submission.id, snapshot: goalArm };
        }
        if (submission.inputMode === 'shell') {
          if (target.kind !== 'session' || submission.files.length || submission.references!.references.length) { error.set('Shell 仅支持会话中的文本命令'); return false; }
        } else if (!submission.command && !options.prepare && !submission.references!.references.length && target.kind === 'session') {
          if (invocation) submission = { ...submission, command: invocation };
        }
        if (quotes.length && !submission.command && !literal.trimStart().startsWith('/')) submission = { ...submission, quotes: [...quotes] };
      }
      const nativeGoal = target.kind === 'session' && submission.inputMode !== 'shell' && submission.command?.name.toLowerCase() === 'goal';
      if (nativeGoal && !referenceCurrent()) throw new Error('Connection changed');
      // Empty owned document is the durable panel-control contract: never consume the composer's unrelated resources.
      const goalPanel = nativeGoal && submission.text === '' && !submission.files.length && !submission.references?.references.length;
      const references = submissionReferences(submission);
      if (references.references.length && !referenceCurrent()) throw new Error('native-reference-scope-changed');
      if (target.kind === 'assistant' && (references.references.length || submission.compiled?.agents?.length || submission.compiled?.skills?.length)) throw new Error('Assistant references are not supported by this client');
      if (target.kind === 'assistant') {
        const files = contactSendParts(submission.files, { hostID: durable.scope.host, target });
        if (submission.compiled?.files && JSON.stringify(files) !== JSON.stringify(contactSendParts(submission.compiled.files, { hostID: durable.scope.host, target }))) throw new Error('contact_attachment_snapshot_changed');
      }
      else {
        validateSessionDraftFiles(submission.files);
        if (submission.compiled?.files) validateSessionDraftFiles(submission.compiled.files);
      }
      if (submission.inputMode === 'shell' && references.references.length) throw new Error('Shell references are not supported by this client');
      if (submission.uncertain && (submission.command || submission.inputMode === 'shell')) { error.set('命令结果未知；服务端不支持命令幂等重试，请先核对会话状态'); return false; }
      const queuePrompt = target.kind === 'session' && submission.delivery === 'queue' && submission.inputMode !== 'shell' && !submission.command;
      const queuing = queuePrompt && !submission.uncertain && (newInput || retryPending) && foreground();
      const captured = submission;
      batch(() => {
        if (capturedDraft) options.onDraftCaptured?.(draftAtStart, capturedDraft.document.text, queuing);
        if (queuing) {
          pendingInboxAdmission.set({ id: captured.id, delivery: 'queue', payload: {
            text: messageWithComposerQuotes(captured.quotes ?? [], captured.text), files: captured.files,
          }, quotes: captured.quotes });
        }
      });
      // A model switch still in flight holds the send button in its loading state; the message leaves once the switch lands.
      if (pendingModelWrite && newInput && !goalPanel && submission.delivery === 'steer' && submission.inputMode === 'normal') {
        if (!await pendingModelWrite) throw new Error(t('common.unavailable'));
        if (!current() || !foreground()) return false;
      }
      batch(() => {
        if (editMessageID) committingEdit.set(editMessageID);
        if (options.onPromptPreview && target.kind === 'session' && captured.delivery === 'steer' && captured.inputMode !== 'shell'
          && !captured.command && !captured.uncertain && (newInput || retryPending) && foreground()) {
          // Staged attachments preview from their device copies; upload continues behind the optimistic message.
          try { options.onPromptPreview(promptPreview(captured, draftAtStart)); } catch { /* Presentation cannot prevent send preparation. */ }
        }
      });
      const prepareInput = !submission.compiled && (!submission.command || nativeGoal && !goalPanel) && submission.inputMode !== 'shell'
        && (options.prepare || references.references.length > 0 || retryPending && !!submission.references && !!magicCommand(submission.text));
      const directFirstSessionPrompt = !!retained && target.kind === 'session' && submission.delivery === 'steer' && submission.inputMode !== 'shell' && !submission.command;
      const needsPreparation = prepareInput || (submission.compiled?.files ?? submission.files).some(file => file.kind !== 'contact' && localAttachmentURI(file.uri));
      if (!directFirstSessionPrompt || needsPreparation || revert() || historyRepairPending() || !!editMessageID) {
        // Persist the original before preparation or a separate history mutation can change authority.
        pendingSend.set(submission);
        await durable.flush();
        if (!current()) return false;
      }
      if (references.references.length && !referenceCurrent()) throw new Error('native-reference-scope-changed');
      if (prepareInput) {
        const input: SendPreparationInput = { text: submission.text, files: submission.files.map(file => ({ ...file })), references, scope: { ...durable.scope }, isCurrentScope: referenceCurrent };
        const compiled = await (options.prepare ? options.prepare(input) : compileNativePrompt(input, request));
        if (!current()) return false;
        if (nativeGoal && !referenceCurrent()) throw new Error('Connection changed');
        if (references.references.length && !referenceCurrent()) throw new Error('native-reference-scope-changed');
        if (!compiled || typeof compiled.text !== 'string') throw new Error('Invalid compiled submission');
        if (target.kind === 'assistant') {
          if (compiled.agents?.length || compiled.skills?.length) throw new Error('Assistant references are not supported by this client');
          const originalParts = contactSendParts(submission.files, { hostID: durable.scope.host, target });
          const compiledParts = contactSendParts(compiled.files ?? submission.files, { hostID: durable.scope.host, target });
          if (JSON.stringify(originalParts) !== JSON.stringify(compiledParts)) throw new Error('contact_attachment_snapshot_changed');
        } else validateSessionDraftFiles(compiled.files ?? []);
        if (nativeGoal) {
          // Only an already captured Goal may reinterpret compiled text. Ordinary compiler output never promotes a command.
          const original = slashCommand(submission.text.replace(/^(\s*)\/\u2003/, '$1/'));
          const typedGoal = original?.name.toLowerCase() === 'goal' && submission.command?.text === original.text && submission.preparedText === undefined;
          const prepared = slashCommand(compiled.text.replace(/^(\s*)\/\u2003/, '$1/'));
          const objective = typedGoal && prepared?.name.toLowerCase() === 'goal' ? prepared.text : compiled.text;
          const plan = planGoalSubmission({ text: objective, armed: true, objectiveOverride: submission.preparedText });
          if (plan.kind !== 'command') throw new Error(t('chat.goal.toast.actionFailed'));
          const capturedCompiled = { ...compiled, ...(compiled.files ? { files: compiled.files.map(file => ({ ...file })) } : {}), ...(compiled.agents ? { agents: compiled.agents.map(agent => ({ ...agent })) } : {}), ...(compiled.skills ? { skills: compiled.skills.map(skill => ({ ...skill })) } : {}) };
          submission = { ...submission, compiled: capturedCompiled, command: { name: 'goal', text: plan.command.text }, preparedText: plan.command.text };
        } else submission = { ...submission, compiled: target.kind === 'assistant' && compiled.files === undefined ? { ...compiled, files: submission.files.map(file => ({ ...file })) } : compiled, preparedText: compiled.text };
        pendingSend.set(submission);
      }
      if (submission.uncertain) {
        if (inboxTerminals.get(submission.id) === 'cancelled') { pendingSend.set(null); await durable.flush(); if (current()) error.set('该输入已取消，不会重复投递'); return false; }
        // Native command is 204 and has no caller id / admission receipt. Never
        // replay an ambiguous command as if prompt's stable-ID guarantee applied.
        if (submission.command || submission.inputMode === 'shell') { error.set('命令结果未知；服务端不支持命令幂等重试，请先核对会话状态'); return false; }
        let found = false;
        try { found = await reconcile(submission, lane); } catch { /* Unknown remains retryable with exactly the same input ID. */ }
        if (!current()) return;
        if (references.references.length && !referenceCurrent()) throw new Error('native-reference-scope-changed');
        if (found) { admitted(submission, draftAtStart, lane); await durable.flush(); await load(false, allChatDomains, lane); return true; }
        if (target.kind === 'assistant' && submission.files.length) { error.set('contact_attachment_send_unknown'); return false; }
      }
      let registeredCommand: Row | undefined;
      if (submission.command && !nativeGoal) {
        await loadCommands(lane);
        if (!current()) return false;
        registeredCommand = commands().find(item => text(item.name).toLowerCase() === submission!.command!.name.toLowerCase());
        if (!registeredCommand) { pendingSend.set(null); error.set('当前 Host 未注册此命令'); return false; }
      }
      if (target.kind === 'session') {
        const prepared = submission.compiled?.files ?? submission.files;
        if (prepared.some(file => file.kind !== 'contact' && localAttachmentURI(file.uri))) {
          const files = [...prepared];
          for (const [index, file] of prepared.entries()) {
            if (file.kind === 'contact' || !localAttachmentURI(file.uri)) continue;
            if (!canDispatch() || (!active() && !retainedCurrent())) throw new Error('host_operation_stale');
            const original = submission.files.find(item => item.kind !== 'contact' && item.uri === file.uri);
            if (!original || original.kind === 'contact') throw new Error('invalid_session_attachment');
            const uploaded = record(await native('runtime.uploadStagedAttachment', { uri: file.uri, name: original.name, mime: original.mime,
              expectedHost: lane.scope, ...(remote ? { remoteTarget: remote } : {}) }));
            if (!current()) return false;
            if (typeof uploaded.uri !== 'string' || !/^file:[/]{3}[^/]/.test(uploaded.uri)) throw new Error('invalid_session_attachment');
            files[index] = { uri: uploaded.uri, name: file.name ?? original.name };
            submission = { ...submission, compiled: { ...(submission.compiled ?? { text: submission.text }), files: [...files] } };
            pendingSend.set(submission);
            await durable.flush();
          }
        }
      }
      const compiled = submission.compiled;
      const preparedText = compiled?.text ?? submission.text;
      const sendFiles = compiled?.files ?? submission.files;
      const citationFiles = submission.files.map(file => {
        if (file.kind === 'contact' || !localAttachmentURI(file.uri)) return file;
        const uploaded = sendFiles.find(item => item.kind !== 'contact' && item.name === file.name && !localAttachmentURI(item.uri));
        return uploaded && uploaded.kind !== 'contact' ? { ...file, uri: uploaded.uri } : file;
      });
      const sendText = target.kind === 'session' ? messageWithComposerQuotes(submission.quotes ?? [], deliverAttachmentCitations(preparedText, citationFiles)) : preparedText;
      const writeAhead = async () => {
        if (!await compactAction.waitForAdmission(() => reconcileCompaction(lane))) throw new Error('Compaction admission is unknown; input was not dispatched');
        if (!current()) throw new Error('Connection changed');
        if (!await admitNewInput(lane, retainedCurrent())) throw new Error(resolveSendAdmission(retainedCurrent()));
        if (nativeGoal && !referenceCurrent()) throw new Error('Connection changed');
        // The retained first prompt uses the newly created session's admission.
        // An explicit local boundary still needs the client commit and transcript repair.
        if (editMessageID) {
          if (committingEdit() !== editMessageID) committingEdit.set(editMessageID);
          try {
            await commitStagedEditBeforeSend(editMessageID, lane, canDispatch);
            editCommitted = true;
          } catch (failure) { historyFailed = true; throw failure; }
        } else {
          try { if (!goalPanel && (!directFirstSessionPrompt || revert() || historyRepairPending())) await commitStagedRevertBeforeSend(lane, canDispatch); }
          catch (failure) { historyFailed = true; throw failure; }
        }
        if (!current()) throw new Error('Connection changed');
        pendingSend.set({ ...submission!, uncertain: true });
        await durable.flush();
        if (!current() || target.kind === 'session' && !canDispatch() || (nativeGoal || references.references.length) && !referenceCurrent()) throw new Error('Connection changed');
        const admission = resolveSendAdmission(retainedCurrent());
        if (admission !== 'allowed') throw new Error(admission);
        if (cacheKey && target.kind === 'session') invalidateHistoryValidation();
        dispatched = true;
      };
      let acceptedQueueItem: Row | undefined;
      if (nativeGoal) {
        const planned = planGoalSubmission({ text: `/goal${submission.command!.text ? ` ${submission.command!.text}` : ''}`, armed: false, ...(goalPanel ? {} : { delivery: submission.delivery }),
          ...(goalPanel ? {} : { files: sessionFiles(sendFiles), agents: compiled?.agents, skills: compiled?.skills }) });
        // Panel controls already carry the canonical native command argument, not slash syntax.
        const goalCommand = goalPanel ? { name: 'goal' as const, text: submission.command!.text } : planned.kind === 'command' ? planned.command : null;
        if (!goalCommand) throw new Error(t('chat.goal.toast.actionFailed'));
        await writeAhead();
        if (!current()) return false;
        const capturedArm = goalArmCapture?.submissionID === submission.id ? goalArmCapture.snapshot : undefined;
        const result = await goalCore.command(goalCommand, capturedArm?.armed === true, { throwOnFailure: true, refreshAfter: goalObservers ? 'background' : false, ...(capturedArm ? { armSnapshot: capturedArm } : {}) });
        if (result !== 'acknowledged') throw new Error('Connection changed');
      } else if (submission.command) {
        await writeAhead();
        await request(scoped('command'), 'POST', { name: text(registeredCommand?.name), text: deliverAttachmentCitations(submission.command.text, citationFiles), delivery: submission.delivery,
          ...(sendFiles.length ? { files: sessionFiles(sendFiles) } : {}),
        });
      } else if (submission.inputMode === 'shell') {
        await writeAhead();
        await request(scoped('shell'), 'POST', { command: submission.text });
      } else if (target.kind === 'assistant') {
        await writeAhead();
        const parts = contactSendParts(sendFiles, { hostID: durable.scope.host, target });
        if (newInput && foreground()) {
          try { options.onContactDispatch?.(submission.id, sendText, draftAtStart, parts); } catch { /* Presentation cannot prevent a durably prepared send. */ }
        }
        const result = record(await request(assistantPath(target.id, 'messages'), 'POST', { messageID: submission.id, parts: [{ type: 'text', text: sendText }, ...parts], language: 'zh-CN' }));
        if (result.admitted !== true || result.messageID !== submission.id) throw new Error('Invalid assistant admission');
      } else {
        await writeAhead();
        const files = sessionFiles(sendFiles);
        if (newInput || retryPending && !submission.uncertain) {
          try { options.onPromptDispatch?.({ id: submission.id, text: sendText, files, draftRevision: draftAtStart, delivery: submission.delivery }); } catch { /* Presentation cannot prevent a durably prepared send. */ }
        }
        const result = inboxFrom([unwrap(await request(scoped('prompt'), 'POST', {
          id: submission.id, text: sendText, delivery: submission.delivery,
          ...(files.length ? { files } : {}),
          ...(compiled?.agents?.length ? { agents: compiled.agents } : {}),
          ...(compiled?.skills?.length ? { skills: compiled.skills } : {}),
          ...(compiled?.metadata ? { metadata: compiled.metadata } : {}),
        }))]);
        const item = result[0];
        if (item?.id !== submission.id || item.sessionID !== target.id) throw new Error('Invalid prompt admission');
        if (queuePrompt) acceptedQueueItem = item;
      }
      if (!current()) return false;
      if (goalPanel) pendingSend.set(null);
      else {
        const accepted = submission;
        const item = acceptedQueueItem;
        batch(() => {
          if (item && !inboxTerminals.has(accepted.id) && !authorityMessageIDs.has(accepted.id) && !inbox().some(row => row.id === accepted.id)) {
            blockingRevision++;
            inbox.set([...inbox(), item]);
          }
          if (pendingInboxAdmission()?.id === accepted.id) pendingInboxAdmission.set(null);
          admitted(accepted, draftAtStart, lane);
        });
      }
      if (nativeGoal && goalArmCapture?.submissionID === submission.id) goalArmCapture = undefined;
      if (editMessageID && committingEdit() === editMessageID) committingEdit.set(null);
      await durable.flush();
      if (!retained || foreground()) {
        if (queuePrompt) void load(false, allChatDomains, lane).catch(failure => { if (current()) fail(failure); });
        else await load(false, allChatDomains, lane);
      }
      return true;
    } catch (failure) {
      if (current()) {
        const status = record(failure).status;
        if (submission && pendingSend()) {
          if (editMessageID && !editCommitted && !dispatched) pendingSend.set(null);
          else if (!historyFailed && typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
            pendingSend.set(retained ? { ...submission, uncertain: false } : null);
          }
          else pendingSend.set({ ...submission, uncertain: dispatched || submission.uncertain });
        }
        fail(failure);
        await durable.flush().catch(() => {});
      }
      return false;
    } finally {
      releaseHistory();
      if (current()) batch(() => {
        if (editMessageID && committingEdit() === editMessageID) committingEdit.set(null);
        if (pendingInboxAdmission()?.id === submission?.id) pendingInboxAdmission.set(null);
        sending.set(false);
      });
    }
  }
  /** Retry an unknown result even after the user has edited the visible draft. */
  async function retrySend(options: SendOptions = {}) {
    const lane = operationLane;
    await durable.whenReady();
    if (!laneCurrent(lane)) return false;
    const pending = pendingSend();
    if (!pending || sending()) return;
    return send(options, true, undefined, lane);
  }
  async function stop() {
    const lane = operationLane, request = lane.request, current = () => laneCurrent(lane);
    if (!active()) return;
    if (!current()) return;
    if (target.kind === 'assistant') {
      const snapshot = record(await request('/api/yuri/assistants/snapshot'));
      const bot = list(snapshot.assistants).find(item => item.id === target.id);
      if (!current()) return;
      if (!bot || typeof bot.sessionGeneration !== 'number') throw new Error('Assistant binding unavailable');
      await request(assistantPath(target.id, 'session/abort'), 'POST', { sessionID: bot.sessionID, sessionGeneration: bot.sessionGeneration });
    } else await request(scoped('interrupt'), 'POST', {});
    if (current()) await load(false, allChatDomains, lane);
  }
  async function replyPermission(requestID: string, decision: 'once' | 'always' | 'reject', message?: string) {
    const lane = operationLane, request = lane.request, current = () => laneCurrent(lane);
    if (!current() || target.kind !== 'session') throw new Error('Session unavailable');
    await request(scoped(`permission/${encodeURIComponent(requestID)}/reply`), 'POST', { decision, ...(message ? { message } : {}) });
    if (!current()) return;
    blockingRevision++;
    permissions.set(decision === 'reject' ? [] : permissions().filter(item => item.id !== requestID));
    await load(false, allChatDomains, lane);
  }
  async function replyForm(formID: string, answer: FormAnswer) { await mutateForm(formID, 'reply', { answer }); }
  async function cancelForm(formID: string) { await mutateForm(formID, 'cancel'); }
  function dropForm(formID: string) { blockingRevision++; forms.set(forms().filter(item => item.id !== formID)); }
  /** Web `respondToQuestion`: read the authoritative schema, then reply with its field keys and value types. */
  async function replyQuestion(formID: string, answers: string[][]) {
    const lane = operationLane, request = lane.request, current = () => laneCurrent(lane);
    if (!current() || target.kind !== 'session') throw new Error('Session unavailable');
    try {
      const form = record(unwrap(await request(scoped(`form/${encodeURIComponent(formID)}`))));
      if (!current()) return;
      const answer = answersToFormAnswer(answers, list(form.fields) as unknown as Parameters<typeof answersToFormAnswer>[1]);
      await request(scoped(`form/${encodeURIComponent(formID)}/reply`), 'POST', { answer });
    } catch (failure) {
      if (current() && isQuestionRequestNotFound(failure)) dropForm(formID);
      throw failure;
    }
    if (!current()) return;
    dropForm(formID);
    await load(false, allChatDomains, lane);
  }
  /** Web `dismissQuestion`: stop the run without resuming; only an idle session needs the form cancelled explicitly. */
  async function dismissQuestion(formID: string) {
    const lane = operationLane, request = lane.request, current = () => laneCurrent(lane);
    if (!current() || target.kind !== 'session') throw new Error('Session unavailable');
    try {
      const result = record(await request(scoped('interrupt'), 'POST', { resume: false }));
      if (!current()) return;
      if (result.interrupted !== true) await request(scoped(`form/${encodeURIComponent(formID)}/cancel`), 'POST');
    } catch (failure) {
      if (current() && isQuestionRequestNotFound(failure)) dropForm(formID);
      throw failure;
    }
    if (!current()) return;
    dropForm(formID);
    await load(false, allChatDomains, lane);
  }
  async function mutateForm(formID: string, action: string, body?: unknown) {
    const lane = operationLane, request = lane.request, current = () => laneCurrent(lane);
    if (!current() || target.kind !== 'session') throw new Error('Session unavailable');
    await request(scoped(`form/${encodeURIComponent(formID)}/${action}`), 'POST', body);
    if (!current()) return;
    blockingRevision++; forms.set(forms().filter(item => item.id !== formID));
    await load(false, allChatDomains, lane);
  }
  let streamOwnerID: string | undefined;
  function acceptsStream(payload: unknown) {
    const envelope = record(payload);
    try {
      const received = runtimeScopeFrom(envelope.expectedHost);
      if (!received || !sameRuntimeScope(received, operationLane.scope)) return false;
    } catch { return false; }
    if (envelope.key === 'global') return true;
    return !remote && envelope.key === 'chat' && target.kind === 'session' && !!streamOwnerID && envelope.ownerID === streamOwnerID;
  }
  const unsubscribe = remote || detached ? () => {} : host.on('runtime.event', payload => {
    if (!foreground()) return;
    if (!acceptsStream(payload)) return;
    const event = runtimeEventFrom(payload);
    if (!event) return;
    receiveEvent(event);
  });
  function receiveEvent(event: RuntimeEvent) {
    if (event.type === 'reconnected') {
      if (assistantQueue && event.key === 'global') resetAssistantQueue();
      if (target.kind === 'session' && event.key === 'global') invalidateHistoryMetadata();
      if (event.key === (target.kind === 'session' ? 'chat' : 'global')) {
        const opening = warmOpening && !nativeStreamReady && !streamDisconnected;
        const startOpening = startRelayOpening;
        warmOpening = false;
        publishStream(); nativeStreamReady = true; streamDisconnected = false; streamState.set('live');
        startOpening?.();
        if (!opening && !startOpening) schedule();
        else if (pendingRefresh.size) schedule([]);
        if (target.kind === 'session' && activityFill.hasFailed()) void activityFill.retryFailed();
      }
      if (target.kind === 'session' && event.key === 'global' && activityFill.hasFailed()) void activityFill.retryFailed();
      if (target.kind === 'session' && goalObservers) { goalCore.invalidateRead(); schedule(['goal']); }
      return;
    }
    if (event.type === 'server.connected') {
      if (target.kind === 'session') return;
      if (event.key === 'global') { streamDisconnected = false; streamState.set('live'); schedule(); }
      return;
    }
    if (event.type === 'global.disposed') {
      if (cacheKey && target.kind === 'session') schedule(['messages']);
      if (target.kind === 'session' && goalObservers) { goalCore.invalidateRead(); schedule(['goal']); }
      return;
    }
    // A current native ticket admits replay before ready; the barrier above
    // flushes these writes before scheduling authoritative GET compensation.
    if (target.kind === 'session' && goalCore.event(event.directory || event.key !== 'chat' ? event : { ...event, directory: target.directory })) return;
    const titleUpdate = target.kind === 'session' ? sessionTitleUpdate(event) : undefined;
    const relevant = target.kind === 'assistant'
      ? text(event.body.assistantID) === target.id || event.type === 'yuri:assistants-changed'
      : (titleUpdate?.id || eventSessionID(event)) === target.id;
    if (!relevant) return;
    if (event.id) {
      if (seenEvents.has(event.id)) return;
      seenEvents.add(event.id);
      if (seenEvents.size > 4096) seenEvents.delete(seenEvents.values().next().value!);
    }
    if (titleUpdate) {
      adoptTitle(titleUpdate.title, titleUpdate.timestamp, true);
      return;
    }
    if (target.kind === 'session' && compactAction.observe(event.type, event.body)) schedule(['inbox', 'status']);
    if (event.type === 'session.inbox.delivered' || event.type === 'session.inbox.cancelled') {
      const inboxID = text(event.body.inboxID);
      if (inboxID && event.type.endsWith('.delivered') && localRelaySession()) {
        let displayed = false;
        batch(() => {
          const item = terminalInbox(inboxID, 'delivered');
          if (!messagesLoaded || hasGap() || historyRepairPending() || revert() || committedHiddenIDs.has(inboxID)) return;
          if (authorityMessageIDs.has(inboxID) || streaming.has(inboxID)) { displayed = true; return; }
          const payload = record(item?.payload);
          const files = list(payload.files);
          if (!item || (payload.files !== undefined && !Array.isArray(payload.files)) || (!text(payload.text) && !files.length)
            || files.some(file => !text(file.uri) && !text(record(file.source).uri))) return;
          const message = messageFrom({ id: inboxID, type: 'user', sessionID: target.id, text: payload.text, files,
            metadata: payload.metadata, time: { created: event.created ?? item.timeCreated } });
          if (!message) return;
          invalidateHistoryValidation();
          bufferStream(message);
          publishStream();
          displayed = true;
        });
        if (displayed) { schedule(['inbox']); return; }
      } else if (inboxID) terminalInbox(inboxID, event.type.endsWith('.delivered') ? 'delivered' : 'cancelled');
      if (event.type.endsWith('.cancelled') && pendingSend()?.id === inboxID) pendingSend.set(null);
    }
    if (target.kind === 'session' && event.type.startsWith('session.compaction.')) {
      projectCompactionEvent(event);
      if (event.type !== 'session.compaction.delta') schedule(['messages']);
      return;
    }
    if (assistantQueue && event.type === 'yuri:assistants-changed') {
      const revision = event.body.revision;
      if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision > assistantQueueRevision) assistantQueueRevision = revision;
    }
    if (assistantQueue && (event.type === 'yuri:contact-turn-start' || event.type === 'yuri:contact-turn-end')) {
      assistantQueueEpoch++;
      if (event.type === 'yuri:contact-turn-end') {
        const turnID = text(event.body.turnID), previous = assistantQueue();
        if (previous && turnID === previous.head) assistantQueue.set(null);
        else if (previous && turnID) {
          const removed = [...previous.waiting].find(([, turn]) => turn === turnID);
          if (removed) {
            const waiting = new Map(previous.waiting);
            waiting.delete(removed[0]);
            assistantQueue.set(waiting.size ? { head: previous.head, waiting } : null);
          }
        }
      }
      schedule(['messages', 'status']);
    }
    const status = eventBusy(event);
    if (status !== undefined && (event.created === undefined || event.created >= latestStatusClock)) {
      idleConfirmed = !status;
      if (status && cacheKey && target.kind === 'session') {
        invalidateHistoryValidation();
        if (warmOpening) pendingRefresh.add('messages');
      }
      latestStatusClock = event.created ?? latestStatusClock;
      liveRevision++; busy.set(status);
      if (event.type === 'session.retry.scheduled') retry.set(event.body);
      else retry.set(null);
      if (event.type === 'session.execution.failed' || event.type === 'session.error') {
        const message = text(record(event.body.error).message) || text(event.body.error) || text(event.body.message);
        executionError.set(message); if (message) error.set(message);
      } else if (event.type === 'session.execution.started' || event.type === 'session.execution.succeeded') {
        if (executionError()) error.set('');
        executionError.set('');
      }
      if (target.kind === 'session' && ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.idle', 'session.error'].includes(event.type)) {
        batch(() => { publishStream(); clearStreamingSelection(false); });
      }
      if (target.kind === 'assistant' && event.type === 'yuri:contact-turn-end') {
        const turnID = text(event.body.turnID);
        batch(() => {
          publishStream();
          for (const messageID of [...streamingParts.keys()]) if (!turnID || messageID.startsWith(`${turnID}:bubble:`)) setStreamingPart(messageID, 0, false);
        });
      }
    }
    if (target.kind === 'session' && isSessionContentEvent(event)) {
      if (event.type === 'session.text.delta' || event.type === 'session.reasoning.delta') retry.set(null);
      const messageID = text(event.body.assistantMessageID);
      if (committedHiddenIDs.has(messageID)) return;
      const previous = streaming.get(messageID)?.message ?? messages().find(message => message.id === messageID);
      const next = applySessionContent(previous, event);
      if (next && next !== previous && cacheKey) {
        invalidateHistoryValidation();
        if (warmOpening) pendingRefresh.add('messages');
      }
      batch(() => {
        if (next && next !== previous) { if (event.type.startsWith('session.tool.')) tasksDirty = true; bufferStream(next); }
        if (event.type === 'session.text.started' || event.type === 'session.text.delta' && typeof event.body.delta === 'string') setStreamingPart(messageID, typeof event.body.ordinal === 'number' ? event.body.ordinal : 0, true);
        else if (event.type === 'session.text.ended') {
          publishStream();
          setStreamingPart(messageID, typeof event.body.ordinal === 'number' ? event.body.ordinal : 0, false);
        }
      });
      if (next && next !== previous && nativeStreamReady && !streamDisconnected && active()) dependencies.onLiveContent?.(event, previous);
      // Mid-lifecycle tool events in OpenCode v2 omit tool names; if input.started was missed, backfill once per phase.
      if (next && event.type.startsWith('session.tool.')) {
        const toolID = text(event.body.id);
        const toolPart = toolID ? next.tools.find(part => part.id === toolID || part.callID === toolID) : undefined;
        if (toolPart && !text(toolPart.name).trim() && !text(toolPart.tool).trim()) {
          const phase = event.type === 'session.tool.success' || event.type === 'session.tool.failed' ? 'terminal'
            : event.type === 'session.tool.called' ? 'called' : 'early';
          const key = `${messageID}:${toolID}:${phase}`;
          if (!namelessToolRecoveries.has(key)) {
            namelessToolRecoveries.add(key);
            if (namelessToolRecoveries.size > 256) namelessToolRecoveries.delete(namelessToolRecoveries.values().next().value!);
            schedule(['messages']);
          }
        }
      }
      // Full-value end events settle parts locally; only execution boundaries reconcile history.
      return;
    }
    if (target.kind === 'session' && event.type.startsWith('session.revert.')) {
      invalidateHistoryMetadata();
      if (committingEdit()) return;
      if (event.type === 'session.revert.staged' && record(event.body.revert).messageID) {
        try { setRevert(nativeRevertFrom(event.body.revert)); } catch (failure) { fail(failure); }
      }
      else if (event.type === 'session.revert.committed' && text(event.body.to)) trimCommitted(text(event.body.to));
      else if (event.type === 'session.revert.committed') {
        void historyCache.invalidate(cacheKey).catch(() => {}); rememberedRows = undefined;
        batch(() => {
          if (historyPresentationListener) presentHistory('reset', { revert: null, repairPending: true, resolved: false, historyGeneration: historyGeneration() + (historyNeedsReset ? 0 : 1) });
          if (!historyNeedsReset) resetHistoryAuthority(); historyNeedsReset = true; historyRepairPending.set(true); historyRevision++; revertSource.set(null); updateTasks();
        });
        snapshotCommitted();
      }
      else if (event.type === 'session.revert.cleared') setRevert(null);
      schedule(['messages', 'status']); return;
    }
    if (target.kind === 'session' && event.type === 'session.metadata.updated') {
      invalidateHistoryMetadata();
      return;
    }
    if (/inbox|permission|form/.test(event.type)) blockingRevision++;
    if (target.kind === 'assistant' && event.type === 'yuri:contact-bubble-delta') {
      const turnID = text(event.body.turnID), index = event.body.bubbleIndex;
      if (turnID && typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && typeof event.body.delta === 'string') {
        const messageID = `${turnID}:bubble:${index + 1}`;
        const previous = streaming.get(messageID)?.message ?? messages().find(message => message.id === messageID);
        const createdAt = previous?.contextRaw?.createdAt ?? event.body.occurredAt;
        const next: Message = { id: messageID, role: 'assistant', text: (previous?.text ?? '') + event.body.delta, reasoning: '', tools: [], cards: [], files: [], error: '',
          contextRaw: { assistantID: target.id, role: 'assistant', turnID, status: 'streaming', createdAt } };
        batch(() => {
          if (event.body.delta || event.body.done !== true) bufferStream(next);
          if (event.body.done === true) { publishStream(); setStreamingPart(messageID, 0, false); }
          else if (event.body.done === false) setStreamingPart(messageID, 0, true);
        });
      }
      if (event.body.done === true) schedule(['messages']);
      return;
    }
    if (event.type.includes('inbox')) schedule(['inbox', 'messages']);
    else if (event.type.includes('permission')) schedule(['permissions']);
    else if (event.type.includes('form')) schedule(['forms']);
    else if (event.type === 'yuri:assistants-changed') schedule(['messages', 'status']);
    else if (target.kind === 'session' && (event.type.startsWith('session.execution.') && event.type !== 'session.execution.started' || event.type === 'session.idle' || event.type === 'session.error')) { if (!nativeStreamReady) void load(false, ['messages', 'inbox', 'status'], operationLane); else schedule(['messages', 'inbox']); }
    else if (target.kind === 'session' && (event.type.startsWith('yuri:session-') || event.type === 'session.execution.started' || event.type === 'session.retry.scheduled' || event.type === 'session.instructions.updated' || event.type === 'session.status' || event.type === 'session.usage.updated')) return;
    else schedule(['messages']);
  }
  const disconnected = remote ? () => {} : host.on('runtime.disconnected', payload => {
    if (!foreground() || !acceptsStream(payload) || record(payload).key !== (target.kind === 'session' ? 'chat' : 'global')) return;
    streamDisconnected = true;
    nativeStreamReady = false;
    idleConfirmed = false;
    invalidateHistoryMetadata();
    if (cacheKey && target.kind === 'session') invalidateHistoryValidation();
    if (assistantQueue) resetAssistantQueue();
    streamState.set('disconnected');
    // Preserve last-known activity, but an older in-flight snapshot cannot settle it.
    liveRevision++; blockingRevision++;
  });
  const historySeedCurrent = historyCache.captureRead(cacheKey);
  function seedHistory(snapshot: ReturnType<typeof historyCache.peek>, fromMemory = false) {
    if (!snapshot || !current() || messagesLoaded || messages().length || historyNeedsReset || !snapshot.messages.length && (!fromMemory || !snapshot.complete)) return false;
    if (historyRevision && revertSource()?.messageID !== snapshot.revert?.messageID) return false;
    if (!historySeedCurrent()) return false;
    batch(() => {
      messages.set(snapshot.messages); cursor = snapshot.cursor; more.set(!snapshot.complete); messagesLoaded = true;
      // A seed without the latest authored user makes the opening fill grow the newest turn row from its top,
      // which the native List shows as jumps. Such a seed waits for the fill and appears once.
      seedProvisionalIDs = new Set(snapshot.provisional); seedCursorUnknown = snapshot.partial === true;
      authorityMessageIDs = new Set(snapshot.messages.filter(message => !seedProvisionalIDs.has(message.id)).map(message => message.id));
      contactGeneration = snapshot.generation; contactRevision = snapshot.revision ?? -1;
      if (!historyRevision) revertSource.set(snapshot.revert);
      if (target.kind === 'session' && (!fillInitialContext || snapshot.complete || visibleMessages().some(isAuthoredUser))) historySeedShown.set(true);
    });
    // Deliberately not resolved, not streaming, and no task/status/auto-read admission.
    return true;
  }
  const memoryHistory = historyCache.peek(cacheKey);
  const memoryValidation = historyCache.validation(cacheKey);
  let retainedOpening = seedHistory(memoryHistory, true) && target.kind === 'session';
  if (retainedOpening && memoryValidation?.generation === operationLane.generation) {
    rememberedRows = messages(); rememberedCursor = cursor; rememberedRevert = revertSource();
    historyValidatedAt = memoryValidation.at;
    historySWR.markFresh(historyValidatedAt);
  }
  if (!messagesLoaded) void historyCache.read(cacheKey).then(seedHistory).catch(() => {});
  // Narrow the canonical object subscription to its primitive mode before it
  // reaches the lifetime effect; unrelated appearance changes must not reconnect.
  const readMessageStreamTransport = dependencies.messageStreamTransport;
  const messageStreamMode = signal<NativeMessageStreamTransport | null>(readMessageStreamTransport ? null : 'sse');
  if (!detached && !remote && readMessageStreamTransport) effect(() => {
    const requested = readMessageStreamTransport();
    untracked(() => { if (messageStreamMode() !== requested) messageStreamMode.set(requested); });
  });
  if (!detached) effect(() => {
    laneRevision();
    // Only the most recently mounted chat owns foreground safety polling.
    const visible = runtimeReady() && syncDemand() && lifecycle() === 'active' && chatOwners().at(-1) === owner;
    const connection = app.connection();
    const mode = messageStreamMode();
    // Leaving keeps the latest displayed window, including rows that arrived over the live stream.
    if (!visible || !connection || !current()) { untracked(() => rememberHistory()); clearStreamingSelection(); if (!firstSendCurrent()) goalCore.cancel(); activityFill.cancel(); void durable.flush().catch(() => {}); return; }
    activation++;
    const lane = operationLane;
    const ownerID = `chat-${owner}-${activation}`;
    nativeStreamReady = false;
    idleConfirmed = false;
    warmOpening = !!retainedOpening;
    retainedOpening = false;
    if (!remote && target.kind === 'session' && mode !== null) streamOwnerID = ownerID;
    if (target.kind === 'session') streamDisconnected = !!remote || mode === null;
    streamState.set(!remote && target.kind === 'session' && mode === null ? 'inactive' : 'connecting');
    let relayOpeningTimer: ReturnType<typeof setTimeout> | undefined;
    const loadOpening = () => {
      clearTimeout(relayOpeningTimer);
      if (startRelayOpening === loadOpening) startRelayOpening = undefined;
      untracked(() => {
        if (!laneForeground(lane)) return;
        void loadSnapshot(false, allChatDomains, lane, warmOpening);
        if (goalObservers) void goalCore.refresh();
      });
    };
    if (connection.transport === 'relay' && !remote && target.kind === 'session' && mode !== null && !messagesLoaded) {
      // A snapshot dispatched after the first ready needs no second fetch for an initial gap.
      startRelayOpening = loadOpening;
      relayOpeningTimer = setTimeout(loadOpening, 100);
    } else loadOpening();
    const remoteLease = remote ? createRemoteChatStream(target, lane.releaseRequest, {
      current: () => laneForeground(lane), receive: receiveEvent, failed: failure => {
        fail(failure);
        if (remoteLease?.isRevoked()) retireAuthority();
      }, state: state => {
        untracked(() => {
          nativeStreamReady = state === 'live';
          streamDisconnected = !nativeStreamReady;
          streamState.set(state);
          if (nativeStreamReady) {
            publishStream(); schedule();
            if (target.kind === 'session' && activityFill.hasFailed()) void activityFill.retryFailed();
          }
          else { liveRevision++; blockingRevision++; }
        });
      },
    }) : undefined;
    const observeOptions = remoteLease && { onEvent: remoteLease.receive, onConnected: remoteLease.recover, onDisconnected: remoteLease.disconnect, onHostStatus: remoteLease.hostStatus };
    const stopRemoteObservation = remote && lane.scope && observeOptions ? observeRemoteEvents(lane.scope, remote, observeOptions) : undefined;
    let chatStreamRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let chatStreamRetryDelay = 1000;
    const clearChatStreamRetry = () => { if (chatStreamRetryTimer !== undefined) { clearTimeout(chatStreamRetryTimer); chatStreamRetryTimer = undefined; } };
    const startChatStream = async () => {
      clearChatStreamRetry();
      if (remote || target.kind !== 'session' || mode === null || !laneCurrent(lane) || streamOwnerID !== ownerID) return;
      try {
        await native('runtime.stream', { path: `/api/event?${query(target.directory)}`, key: 'chat', ownerID, mode, ...(lane.scope ? { expectedHost: lane.scope } : {}) });
        chatStreamRetryDelay = 1000;
      } catch (failure) {
        if (!laneCurrent(lane) || streamOwnerID !== ownerID) return;
        streamDisconnected = true; streamState.set('disconnected'); fail(failure);
        const wait = chatStreamRetryDelay;
        chatStreamRetryDelay = Math.min(chatStreamRetryDelay * 2, 30_000);
        chatStreamRetryTimer = setTimeout(() => { chatStreamRetryTimer = undefined; void startChatStream(); }, wait);
      }
    };
    if (!remote && target.kind === 'session' && mode !== null) void startChatStream();
    if (target.kind === 'session' && activityFill.hasFailed()) void activityFill.retryFailed();
    const interval = setInterval(() => {
      if (!laneForeground(lane)) return;
      if (target.kind === 'session' && activityFill.hasFailed() && (remote ? nativeStreamReady : app.online() || nativeStreamReady)) {
        void activityFill.retryFailed();
      }
      if (flight || olderFlight || timer) return;
      // Live deltas own running text. Safety polls keep status/blocking authority without
      // racing token contents; disconnected/idle reads still recover missed output.
      const streaming = target.kind === 'session' && busy() && nativeStreamReady && !streamDisconnected;
      void loadSnapshot(false, streaming ? liveChatDomains : allChatDomains, lane, !!cacheKey && target.kind === 'session');
    }, 4000);
    return () => {
      clearTimeout(relayOpeningTimer);
      clearChatStreamRetry();
      clearInitialHistoryTimer();
      if (startRelayOpening === loadOpening) startRelayOpening = undefined;
      remoteLease?.close();
      stopRemoteObservation?.();
      if (streamOwnerID === ownerID) streamOwnerID = undefined;
      nativeStreamReady = false;
      if (assistantQueue) resetAssistantQueue();
      void durable.flush().catch(() => {});
      activation++;
      streamState.set('inactive');
      if (!firstSendCurrent()) goalCore.cancel();
      activityFill.cancel();
      clearStreamingSelection();
      clearInterval(interval); if (timer) { clearTimeout(timer); timer = undefined; }
      if (deltaTimer) { clearTimeout(deltaTimer); deltaTimer = undefined; }
      if (!remote && target.kind === 'session' && mode !== null) void native('runtime.stop', { key: 'chat', ownerID, ...(lane.scope ? { expectedHost: lane.scope } : {}) }).catch(failure => { if (laneCurrent(lane)) fail(failure); });
    };
  });
  // Display→overview changes retain one existing stream/poll owner while UI actions become inactive.
  if (!detached) effect(() => { const requested = active() || syncActive(); untracked(() => { if (!requested) { if (!firstSendCurrent()) goalCore.cancel(); activityFill.cancel(); } if (syncDemand() !== requested) syncDemand.set(requested); }); });
  if (fillInitialContext) effect(() => {
    if (active()) untracked(() => { loadInitialHistory(operationLane); });
  });
  void durable.ready.then(async () => {
    if (!laneCurrent(initialOperationLane)) return;
    if (queueEdit()) await recoverQueueEdit(initialOperationLane);
    if (laneCurrent(initialOperationLane) && pendingSend()) await recoverPendingSend();
  }).catch(fail);
  function dispose() {
    if (pageDisposed) return;
    pageDisposed = true;
    active.set(false); syncActive.set(false);
    if (!detached) chatOwners.set(chatOwners().filter(value => value !== owner));
    if (!firstSendLease) close();
  }
  function close() {
    clearInitialHistoryTimer(); rememberHistory(); historyCache.flushDurable(cacheKey); historyPresentationListener = undefined; previousHistoryPresentation = undefined; messageCommitListeners.clear(); void durable.close().catch(() => {}); operationLane.history.close(); alive = false; activityFill.cancel(true); goalCore.retire(); taskSnapshot.set([]); resolvedAuthority.set(false); stagedEdit.set(null); committingEdit.set(null); clearStreamingSelection(); chatAuthorityRetirements.delete(retireAuthority); chatOperationResumptions.delete(rebuildOperationLane); unsubscribe(); disconnected(); if (timer) clearTimeout(timer); if (deltaTimer) clearTimeout(deltaTimer);
  }
  function retainFirstSend(inputID: string, current: () => boolean) {
    if (firstSendLease || !alive || target.kind !== 'session' || !current()) throw new Error('first_send_scope_unavailable');
    const lease = { inputID, current };
    firstSendLease = lease;
    return () => {
      if (firstSendLease !== lease) return;
      firstSendLease = undefined;
      if (pageDisposed) close();
      else if (!foreground()) goalCore.cancel();
    };
  }
  if (!detached) cleanup(dispose);
  return { title, captureOperation, initialHistoryPending, historyDisplayable, historySeedShown, historyActionStorageKey, draftRevision: durable.draftRevision, compact, compactReceipt, compactionBarrier, prepareHistoryAction, historyActionSnapshot, captureAttachment, removeAttachment: durable.removeAttachment, editAttachmentCitations: durable.editAttachmentCitations, canSend, sendAdmission, subagentPromptReadOnly, rebuildOperationLane, goal, tasks, activityMaterialization, observeMessageCommits, messageReadError, get messageScope() { laneRevision(); return messageScope; }, messages, messagesResolved, historyGeneration, streamingMessageIDs, visibleMessages, presentedMessages, queuedAssistantTurn, revert, stagedEdit, committingEdit, clearStagedEdit, historyBusy, historyBoundaryMissing, historyRepairPending, refreshHistory, inbox, pendingInboxAdmission, permissions, forms, error, executionError, loading, olderLoading, historyError, sending, busy, retry, streamState, commands, loadCommands, command, draft, references: durable.references, referenceDocument: durable.document, referenceScope: durable.scope, setReferenceDocument, setDraftText, insertReference, attachments, more, hasGap, active, syncActive, pendingSend, queueEdit, queueBusy, queueError, editInbox, cancelInbox, steerInbox, recoverQueueEdit, discardQueueEdit, recoverPendingSend, editPendingSend, pendingPreview, draftReady: durable.ready, draftStatus: durable.status, draftError: durable.error, flushDraft: durable.flush, restoreDraft: durable.restore, retryDraft: durable.retry, load, loadOlder, send, retrySend, stop, replyPermission, replyForm, cancelForm, replyQuestion, dismissQuestion, retainFirstSend, dispose };
}
