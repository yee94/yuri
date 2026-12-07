/* eslint-disable react-refresh/only-export-components */
import React, { createContext, useContext, useEffect, useRef, useCallback, useMemo } from "react"
import { mountProjectOrderSync } from './project-order-sync'
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore'
import { useRemoteChat, useRemoteMessageParts } from './remote-chat-context'
import type { Message, Part, Todo } from '@/lib/opencode/v2-types'
import { parseSubagentNotification } from '@/lib/opencode/subagent-notification'
import type { Event } from '@/sync/types'

import type { Session } from '@/lib/opencode/v2-types'

import type { StoreApi } from "zustand"
import { useStore } from "zustand"
import type { OpenCodeClient } from '@/lib/opencode/v2-types'

import { createEventPipeline } from "./event-pipeline"
import { sessionDisplayStatus, sessionDisplayStatusObservedAt } from "./session-interrupt"
import { refreshQuestionAutoDelegate } from "@/lib/questionAutoDelegate"
import { sessionEvents } from "@/lib/sessionEvents"
import { invalidateGitBranchesQuery } from "@/queries/gitBranchQueries"
import { handleSessionGoalEvent } from '@/queries/sessionGoalQueries'
import { QuestionAutoDelegateNotifications } from "@/components/chat/QuestionAutoDelegateStatus"
import { bindStreamReconnect, noteStreamActivity, requestStreamReconnect } from "./stream-liveness"
import { isVSCodeRuntime } from "@/lib/desktop"
import { isMobileSurfaceRuntime } from "@/lib/runtimeSurface"
import { subscribeReasoningProjection } from "@/lib/reasoning-projection-client"
import {
  reduceGlobalEvent,
  applyGlobalProject,
  applyDirectoryEvent,
  permissionRequestFromEventProperties,
  questionRequestFromEventProperties,
  questionRequestFromFormProperties,
  type SessionMaterializationReason,
} from "./event-reducer"
import { useGlobalSyncStore } from "./global-sync-store"
import { ChildStoreManager, type DirectoryStore } from "./child-store"
import { getSessionActivityReader, type BackgroundTaskScope } from './session-activity'
import {
  aggregateLiveSessions,
  aggregateLiveSessionStatuses,
  areSessionListsEquivalent,
  areStatusMapsEquivalent,
  findLiveSession,
  findLiveSessionStatus,
} from "./live-aggregate"
import { bootstrapGlobal, bootstrapDirectoryWithRecovery } from "./bootstrap"
import { projectSession } from "./v2-runtime"
import { retry } from "./retry"
import { acceptSessionMove, movedSessionDirectory, sessionBelongsToDirectory, setSessionLocationVerifier } from './session-location-authority'
import { adoptSessionMove } from './session-move'
import { updateStreamingState } from "./streaming"
import { setActionRefs } from "./session-actions"
import { applySessionInboxEvent } from "./session-prompt-api"
import { handoffDeliveredInbox } from "./session-inbox-transcript"
import { refreshSessionInbox } from "./session-inbox-query"
import { setSyncRefs, getSyncChildStores } from "./sync-refs"
import {
  applyTranscriptCommand,
  ensureTranscriptInitial,
  getTranscriptRepository,
  getTranscriptRepositoryBindingRevision,
  refreshTranscriptFromAuthority,
  requireTranscriptRepository,
  resolveTranscriptRepositoryForStore,
  subscribeTranscriptRepositoryBinding,
  transcriptScope,
} from "./transcript-repository-runtime"
import {
  cancelTranscriptReconnectCompensation,
  notifyTranscriptReconnectCompensation,
  notifyTranscriptReconnectDisconnect,
} from "./transcript-reconnect-compensation-runtime"
import {
  beginTranscriptResync,
  endTranscriptResync,
} from "./transcript-resync-flight"
import {
  applyProductionHttpPage,
  fetchProductionTranscriptTransportPage,
  mountProductionTranscriptStack,
} from "./transcript-repository-production"
import {
  getRuntimeGeneration,
  getRuntimeKey,
  getRuntimeTransportIdentity,
  subscribeRuntimeEndpointChanged,
} from "@/lib/runtime-switch"
import {
  hasTailAssistantMissingSettledCompletion,
  isTranscriptSseEventType,
  type TranscriptScope,
  type TranscriptData,
} from "./transcript-repository"
import { listTranscriptEventBroadcastScopes } from "./transcript-event-broadcast"
import { queryClient } from "@/lib/queryRuntime"
import { locationShutdownDirectory, refreshDemandedLocationServices } from "./location-services-demand"
import { createConfigLiveRefresh } from "./config-live-refresh"
import { normalizeDirectoryKey, normalizePath } from "@/lib/pathNormalization"
import { createLocationRelease, directoryUse, isWorktreeDirectory } from "./location-release"
import {
  materializationStatusFromTranscriptData,
  messagesFromTranscriptData,
  resetObserveEnsureGate,
  scheduleEnsureTranscriptOnObserve,
  useTranscriptHydrationState,
  useTranscriptContextUsage,
  useTranscriptMaterializationStatus,
  useTranscriptMessageCount,
  useTranscriptMessages,
  useTranscriptMessagesResolved,
  useTranscriptPagination,
  useTranscriptParts,
} from "./transcript-repository-observers"
import { stripSessionDiffSnapshots } from "./sanitize"
import { messagesVisibleWithRevert } from "./conversation-order"
import {
  deferIdleTranscriptSettle,
  planSessionIdleMaterialization,
  takeDeferredIdleTranscriptSettle,
} from "./session-idle-materialization"
import { applySessionEventToGlobalSessions } from "./session-event-router"
import { syncDebug } from "./debug"
import {
  collectDirectoryStatusRestoreSessionIds,
  getReconnectCandidateSessionIds,
  getReconnectMaterializationSessionIds,
  getStatusWatchdogCandidateSessionIds,
} from "./reconnect-recovery"
import { opencodeClient } from "@/lib/opencode/client"
import { usePermissionStore } from "@/stores/permissionStore"
import { isVisibleGlobalSession } from "@/stores/globalSessions"
import { useConfigStore } from "@/stores/useConfigStore"
import { useTodosPersistStore } from "@/stores/useTodosPersistStore"
import { promoteProjectForConversation, useSessionUIStore } from "./session-ui-store"
import { toast } from "@/components/ui"
import { appendNotification, clearSessionErrorNotifications } from "./notification-store"
import { mountSessionUnreadSync } from './session-unread-sync'
import { recordSessionError, summarizeOpenCodeError } from "./session-error-log"
import {
  applyGlobalSessionActiveSnapshot,
  applyGlobalSessionStatusEvent,
  applyGlobalSessionStatusSnapshot,
  useGlobalSessionStatusStore,
} from "./global-session-status"
import { fetchSessionActiveSnapshot } from "@/queries/sessionActiveQueries"
import { mountSessionActivityIdentitySync } from "./session-activity-identity"
import { getSessionShellActivity } from "./session-shell-activity"
import { applyWorktreeBootstrapStatusEvent } from "@/lib/worktrees/worktreeBootstrap"
import type { State } from "./types"
import type { SessionStatus } from '@/lib/opencode/v2-types'

import type { PermissionRequest } from "@/types/permission"
import type { QuestionRequest } from "@/types/question"
import * as sessionActions from "./session-actions"
import { mergePartsForDisplay } from "./displayParts"
import { getInitialSessionTurnLimit } from "./session-message-policy"
import { openSessionFromToast } from "./session-opener"
import { getPermissionToastKey, showPermissionNeededToast } from "./permission-toast"
import { getRuntimeLiveStatusSeed, LIVE_STATUS_TTL_MS } from "./runtime-live-memory"

import { normalizeProjectPath } from "@/lib/projectResolution"
import { getRegisteredRuntimeAPIs } from "@/contexts/runtimeAPIRegistry"
import { useGlobalSessionsStore } from "@/stores/useGlobalSessionsStore"

/** Request lifecycle shape for Chat/Context (repository getRequestState projection). */
export type SessionMessageLoadState = {
  status: "ready" | "loading" | "error"
  error?: string
  requestedLimit: number
  at: number
  loadGeneration: number
}
import {
  areRequestArraysReferentiallyEqual,
  collectScopedBlockingRequests,
  collectTaskDispatchEdgesFromParts,
  EMPTY_TASK_DISPATCH_EDGES,
  type TaskDispatchEdge,
} from "./scoped-blocking-requests"
import {
  EMPTY_USER_MESSAGE_HISTORY_SNAPSHOT,
  buildUserMessageHistorySnapshotFromSource,
  type UserMessageHistorySnapshot,
} from "./user-message-history"
import { runtimeFetch } from "@/lib/runtime-fetch"
import { waitForSessionStartupBarrier } from "@/lib/session-startup-barrier"
import {
  readScopedSessionStatus,
  scopedSessionStatusSignature,
  subscribeScopedSessionStatuses,
  type ScopedSessionStatus,
  type ScopedSessionStatusScope,
} from "./scoped-session-status"
import { CURRENT_SESSION_ENTITY_CACHE_TTL_MS, resolveCurrentSessionEntity, resolveParentSessionTarget } from "./current-session-entity"
import {
  noteLiveSessionActivity,
  reconcileActiveSessionStatusAfterMessagePull,
  resyncDirectorySessionStatuses,
  setAuthoritativeGlobalSessionStatusConverge,
} from "./session-status-reconciliation"
import {
  projectLatestTodosFromTranscript,
  seedSessionTodosFromHydratedTranscript,
} from "./session-todo-projection"
import type { NormalizedOpenCodeEvent } from "./opencode-event-normalizer"

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

type SyncSystem = {
  childStores: ChildStoreManager
  sdk: OpenCodeClient
  directory: string
}

const SYNC_CONTEXT_GLOBAL_KEY = "__yuri_sync_context__"
type SyncGlobal = typeof globalThis & {
  [SYNC_CONTEXT_GLOBAL_KEY]?: React.Context<SyncSystem | null>
}

const syncGlobal = globalThis as SyncGlobal
const SyncContext = syncGlobal[SYNC_CONTEXT_GLOBAL_KEY] ?? createContext<SyncSystem | null>(null)
syncGlobal[SYNC_CONTEXT_GLOBAL_KEY] = SyncContext

function useSyncSystem() {
  const ctx = useContext(SyncContext)
  if (!ctx) throw new Error("useSyncSystem must be used within <SyncProvider>")
  return ctx
}

const EMPTY_SESSION_ACTIVITY: ReadonlySet<string> = new Set()
const subscribeNoActivity = () => () => {}
const readNoActivity = () => EMPTY_SESSION_ACTIVITY

export function useSessionActivity(sessionID: string): boolean {
  const { childStores } = useSyncSystem()
  const reader = getSessionActivityReader(childStores)
  const read = React.useMemo(() => () => reader.read().has(sessionID), [reader, sessionID])
  return React.useSyncExternalStore(reader.subscribe, read, read)
}

export function useBackgroundTaskCount(sessionID: string, scope: BackgroundTaskScope): number {
  const { childStores } = useSyncSystem()
  const reader = getSessionActivityReader(childStores)
  const read = React.useMemo(() => () => reader.readBackgroundCount(sessionID, scope), [reader, sessionID, scope])
  return React.useSyncExternalStore(reader.subscribe, read, read)
}

export function useRunningSessionShells(): ReturnType<ReturnType<typeof getSessionShellActivity>['read']> {
  const { childStores } = useSyncSystem()
  const activity = getSessionShellActivity(childStores)
  return React.useSyncExternalStore(activity.subscribe, activity.read, activity.read)
}

export function useActiveSessionTreeIds(enabled = true): ReadonlySet<string> {
  const { childStores } = useSyncSystem()
  const reader = getSessionActivityReader(childStores)
  return React.useSyncExternalStore(
    enabled ? reader.subscribe : subscribeNoActivity,
    enabled ? reader.read : readNoActivity,
    enabled ? reader.read : readNoActivity,
  )
}

function getLiveStates(childStores: ChildStoreManager): State[] {
  return Array.from(childStores.children.values(), (store) => store.getState())
}

const selectSessionIdsWithPendingRequests = (states: State[]): ReadonlySet<string> => {
  const ids = new Set<string>()
  for (const state of states) {
    for (const [sessionID, requests] of Object.entries(state.permission)) {
      if (requests.length > 0) ids.add(sessionID)
    }
    for (const [sessionID, requests] of Object.entries(state.question)) {
      if (requests.length > 0) ids.add(sessionID)
    }
  }
  return ids.size === 0 ? EMPTY_SESSION_ACTIVITY : ids
}

const sameSessionIdSet = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean => {
  if (left === right) return true
  if (left.size !== right.size) return false
  for (const id of left) {
    if (!right.has(id)) return false
  }
  return true
}

const subscribePendingRequests = (childStores: ChildStoreManager, notify: () => void): (() => void) => {
  const unsubscribePermissions = childStores.subscribeAllSelected((state: State) => state.permission, notify)
  const unsubscribeQuestions = childStores.subscribeAllSelected((state: State) => state.question, notify)
  return () => {
    unsubscribePermissions()
    unsubscribeQuestions()
  }
}

/**
 * Sessions with an unanswered question or unapproved permission in any live
 * directory store. Live channels only: a session that has not bootstrapped yet
 * is simply absent, so callers must treat absence as "unknown", never "none".
 */
export function useSessionIdsWithPendingRequests(): ReadonlySet<string> {
  return useLiveSyncSelector(selectSessionIdsWithPendingRequests, sameSessionIdSet, subscribePendingRequests)
}

function useLiveSyncSelector<T>(
  selector: (states: State[]) => T,
  isEqual: (left: T, right: T) => boolean = Object.is,
  subscribe?: (childStores: ChildStoreManager, notify: () => void) => () => void,
): T {
  const { childStores } = useSyncSystem()
  const cacheRef = useRef<T | undefined>(undefined)
  const initializedRef = useRef(false)

  const getSnapshot = useCallback(() => {
    const next = selector(getLiveStates(childStores))
    if (initializedRef.current && isEqual(cacheRef.current as T, next)) {
      return cacheRef.current as T
    }

    cacheRef.current = next
    initializedRef.current = true
    return next
  }, [childStores, isEqual, selector])

  return React.useSyncExternalStore(
    useCallback(
      (notify) => subscribe ? subscribe(childStores, notify) : childStores.subscribeAll(notify),
      [childStores, subscribe],
    ),
    getSnapshot,
    getSnapshot,
  )
}

// ---------------------------------------------------------------------------
// Event handler — applies one SSE event at a time to the live store.
// Each event reads live state, creates a shallow draft, applies, writes back.
// React 18 batches synchronous setState calls automatically.
// ---------------------------------------------------------------------------

/**
 * Child-store live status only — same authority as `useAllSessionStatuses`.
 * Prefer this for surfaces that must stay consistent with the sessions list
 * (e.g. mobile home running indicators) and must not paint sticky global
 * fallback busy after a missed idle.
 */
export function useLiveSessionStatus(sessionId: string): SessionStatus | undefined {
  return useLiveSyncSelector(
    useCallback((states) => findLiveSessionStatus(states, sessionId), [sessionId]),
    Object.is,
    useCallback(
      (childStores: ChildStoreManager, notify: () => void) => childStores.subscribeAllSelected(
        (state: State) => state.session_status?.[sessionId],
        notify,
      ),
      [sessionId],
    ),
  )
}

/** Read status for a session across all directories (live + global fallback). */
export function useGlobalSessionStatus(sessionId: string): SessionStatus | undefined {
  const liveStatus = useLiveSessionStatus(sessionId)
  const fallbackStatus = useGlobalSessionStatusStore(
    useCallback((state) => state.statusById.get(sessionId)?.status, [sessionId]),
  )
  return resolveGlobalSessionStatus(liveStatus, fallbackStatus)
}

export function resolveGlobalSessionStatus(
  liveStatus: SessionStatus | undefined,
  fallbackStatus: "busy" | "retry" | undefined,
): SessionStatus | undefined {
  if (liveStatus) {
    return liveStatus
  }
  if (fallbackStatus === "busy") {
    return { type: "busy" }
  }
  if (fallbackStatus === "retry") {
    return { type: "retry", attempt: 0, message: "", next: 0 }
  }
  return undefined
}

const EMPTY_LIVE_SESSIONS: Session[] = []
const EMPTY_LIVE_STATUSES: Record<string, SessionStatus> = {}

type LiveAggregateOptions = {
  /**
   * When false, skip the cross-directory live subscription and return a stable
   * empty snapshot. Used by hidden sidebars so streaming does not drive
   * off-screen React work. Defaults to true.
   */
  enabled?: boolean
}

const sameSessionIDs = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index])

export function useRunningSessions(sessionIDs: readonly string[]): readonly string[] {
  const selector = React.useMemo(() => (states: State[]) => sessionIDs.filter((id) => {
    const type = findLiveSessionStatus(states, id)?.type
    return type === 'busy' || type === 'retry'
  }), [sessionIDs])
  const subscribe = React.useMemo(() => (childStores: ChildStoreManager, notify: () => void) => {
    if (sessionIDs.length === 0) return () => {}
    return childStores.subscribeAllSelected(
      (state: State) => sessionIDs.map((id) => state.session_status[id]?.type ?? '').join(','),
      notify,
    )
  }, [sessionIDs])
  return useLiveSyncSelector(selector, sameSessionIDs, subscribe)
}

/** Read all session statuses (for sidebar) */
export function useAllSessionStatuses(options?: LiveAggregateOptions): Record<string, SessionStatus> {
  const enabled = options?.enabled ?? true
  return useLiveSyncSelector(
    useCallback(
      (states) => (enabled ? aggregateLiveSessionStatuses(states) : EMPTY_LIVE_STATUSES),
      [enabled],
    ),
    areStatusMapsEquivalent,
    useCallback(
      (childStores: ChildStoreManager, notify: () => void) => {
        if (!enabled) {
          return () => {}
        }
        return childStores.subscribeAllSelected(
          (state: State) => state.session_status,
          notify,
        )
      },
      [enabled],
    ),
  )
}

export function useAllLiveSessions(options?: LiveAggregateOptions & { includeChildren?: boolean }): Session[] {
  const enabled = options?.enabled ?? true
  const includeChildren = options?.includeChildren ?? false
  const pendingDeletionIds = useGlobalSessionsStore((state) => state.pendingDeletionIds)
  return useLiveSyncSelector(
    useMemo(
      () => (states: State[]) => (
        enabled
          ? aggregateLiveSessions(states, pendingDeletionIds, { includeChildren })
          : EMPTY_LIVE_SESSIONS
      ),
      [enabled, includeChildren, pendingDeletionIds],
    ),
    areSessionListsEquivalent,
    useCallback(
      (childStores: ChildStoreManager, notify: () => void) => {
        if (!enabled) {
          return () => {}
        }
        return childStores.subscribeAllSelected(
          (state: State) => state.session,
          notify,
        )
      },
      [enabled],
    ),
  )
}

// Boot debounce — suppresses redundant refresh/re-bootstrap events during startup.
let bootingRoot = false
let bootedAt = 0
let globalBootstrapGeneration = 0
const BOOT_DEBOUNCE_MS = 1500
const RECONNECT_SKIP_PARTS = new Set(["patch", "step-start", "step-finish"])
const ACTIVE_SESSION_WATCHDOG_INTERVAL_MS = 5_000
const ACTIVE_SESSION_STALE_EVENT_MS = 40_000
const ACTIVE_SESSION_FULL_RESYNC_COOLDOWN_MS = 15_000
const ACTIVE_SESSION_DOMAIN_STALE_MS = 60_000
const ACTIVE_SESSION_DOMAIN_RECOVERY_COOLDOWN_MS = 60_000
const requestSignature = (items: Array<{ id: string }> | undefined): string => {
  if (!items || items.length === 0) return ""
  return items
    .map((item) => item.id)
    .sort(cmp)
    .join("|")
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const syncSnapshotSignature = (value: unknown): string => JSON.stringify(value)

function haveEquivalentSyncSnapshots(left: unknown, right: unknown): boolean {
  return syncSnapshotSignature(left) === syncSnapshotSignature(right)
}

// ---------------------------------------------------------------------------
// Session materialization scheduler — when local message/part state is incomplete,
// fetch the canonical session snapshot and materialize messages and parts together.
// Tracked per-directory, deduplicated, and auto-expiring.
// ---------------------------------------------------------------------------

type PendingSessionMaterialization = {
  sessionID: string
  directory: string
  enqueuedAt: number
  request: SessionMaterializationRequest
  reconcileTailRequested: boolean
}

type SessionMaterializationRequest = {
  reason: SessionMaterializationReason
  messageID?: string
  partID?: string
  reconcileTail?: boolean
}

const SESSION_MATERIALIZATION_COOLDOWN_MS = 5_000
const pendingSessionMaterializations = new Map<string, PendingSessionMaterialization>() // key: runtime/transport/directory/session

const materializationKey = (directory: string, sessionID: string) => JSON.stringify([
  getRuntimeTransportIdentity(), getRuntimeGeneration(), directory, sessionID,
])

function liveTailMissingSettledCompletion(directory: string, sessionID: string): boolean {
  try {
    const repository = getTranscriptRepository()
    if (!repository) return false
    return hasTailAssistantMissingSettledCompletion(
      repository.getTranscript(transcriptScope(directory, sessionID)),
    )
  } catch {
    return false
  }
}

/**
 * Repair a lost settle tick: the tail assistant is missing `time.completed`
 * and/or positive token counts after a terminal stop, so turn duration and
 * assistant TPS cannot render. The reconcile-page merge upserts the
 * authoritative row and is never stale-dropped, unlike a materialize page
 * racing live SSE.
 */
async function repairMissingSettleCompletion(directory: string, sessionID: string): Promise<void> {
  try {
    if (!getTranscriptRepository()) return
    await refreshTranscriptFromAuthority(directory, sessionID)
  } catch {
    // Authority refresh keeps the prior transcript on failure; the next
    // materialization enqueue re-checks the gap.
  }
}

function enqueueSessionMaterialization(
  directory: string,
  sessionID: string,
  childStores: ChildStoreManager,
  request: SessionMaterializationRequest,
) {
  if (!directory || directory === "global" || !sessionID) return
  const generation = getRuntimeGeneration()
  const transport = getRuntimeTransportIdentity()
  const capturedStore = childStores.getChild(directory)
  const isStale = () => generation !== getRuntimeGeneration()
    || transport !== getRuntimeTransportIdentity()
    || childStores.getChild(directory) !== capturedStore
  const k = materializationKey(directory, sessionID)
  const existing = pendingSessionMaterializations.get(k)
  if (existing && (request.reconcileTail || Date.now() - existing.enqueuedAt < SESSION_MATERIALIZATION_COOLDOWN_MS)) {
    if (request.reconcileTail) {
      // A terminal receipt cannot be satisfied by a read started before it.
      // Coalesce receipts, then reconcile after the current request completes.
      existing.reconcileTailRequested = true
      return
    }
    // The cooldown suppresses recovery churn, but it must not suppress the
    // settle repair: a tail assistant with a server-stamped terminal finish
    // and no time.completed means the settle `message.updated` tick was lost
    // on the live channel, and once the session is idle this enqueue is the
    // last authority-refresh trigger (the transcript stall watchdog only
    // runs while the session reports work). The check is deferred one
    // microtask because transcript SSE batches commit at flush end — a
    // settle tick lost earlier in the current event frame is only visible
    // in the tail after the frame applies.
    void Promise.resolve().then(() => {
      if (!isStale() && liveTailMissingSettledCompletion(directory, sessionID)) {
        void repairMissingSettleCompletion(directory, sessionID)
      }
    })
    return
  }

  const pending = { sessionID, directory, enqueuedAt: Date.now(), request, reconcileTailRequested: Boolean(request.reconcileTail) }
  pendingSessionMaterializations.set(k, pending)

  // Defer to next microtask so we don't hold up the current event batch
  void Promise.resolve().then(async () => {
    const store = childStores.getChild(directory)
    if (!store || isStale()) {
      if (pendingSessionMaterializations.get(k) === pending) pendingSessionMaterializations.delete(k)
      return
    }
    try {
      const result = request.reconcileTail
        ? "skipped"
        : await materializeSessionFromServer(directory, sessionID, store, { ...request, isStale })
      if (!isStale() && request.reason === "session-idle") {
        if (result === "ready") takeDeferredIdleTranscriptSettle(directory, sessionID)
        else deferIdleTranscriptSettle(directory, sessionID)
      }
    } catch {
      // Transient failure — next SSE event or reconnect will catch up.
    } finally {
      // Unlike an ordinary materialize page, authority reconciliation cannot
      // be discarded merely because another live part changed during the GET.
      while (pending.reconcileTailRequested && !isStale()) {
        pending.reconcileTailRequested = false
        try {
          await refreshTranscriptFromAuthority(directory, sessionID)
          if (!isStale()) takeDeferredIdleTranscriptSettle(directory, sessionID)
        } catch {
          if (!isStale()) deferIdleTranscriptSettle(directory, sessionID)
        }
      }
      if (pendingSessionMaterializations.get(k) === pending) pendingSessionMaterializations.delete(k)
    }
  })
}

/**
 * Handle current-event domain hints after ingress normalization.
 * Does not fetch message bodies for background sessions — only marks
 * prefetch dirty and, for terminal events on the viewed session, enqueues
 * one bounded materialization (same path as session.idle).
 */
export function handleNormalizedOpenCodeHints(
  directory: string,
  normalized: NormalizedOpenCodeEvent,
  childStores: ChildStoreManager,
): void {
  const sessionID =
    normalized.admissionHint?.sessionID
    ?? normalized.domainActivityHint?.sessionID
    ?? (typeof normalized.properties.sessionID === "string"
      ? normalized.properties.sessionID
      : undefined)
  if (!sessionID || !directory || directory === "global") return

  // Live step/text/reasoning/tool streams mean the retry attempt already
  // resumed. Promote retry → busy so the overlay does not stay pinned.
  if (normalized.domainActivityHint?.kind === "activity") {
    const store = childStores.getChild(directory) ?? childStores.ensureChild(directory, { bootstrap: false })
    const resumedOutput = normalized.type === 'session.step.started'
      || /^session\.(?:next\.)?(?:text|reasoning)\./.test(normalized.type)
    const created = normalized.properties.eventCreated
    const sequence = normalized.properties.eventSequence
    if (typeof sequence === 'number') {
      if (sequence <= (store.getState().session_status_event_sequence?.[sessionID] ?? -1)) return
      if (normalized.type === 'session.step.started') store.setState({ session_status_event_sequence: { ...store.getState().session_status_event_sequence, [sessionID]: sequence } })
    }
    if (typeof created === 'number') {
      if (sequence === undefined && created < (store.getState().session_status_event_at?.[sessionID] ?? 0)) return
      if (resumedOutput && (normalized.type === 'session.step.started' || store.getState().session_status?.[sessionID]?.type !== 'busy')) store.setState({ session_status_event_at: { ...store.getState().session_status_event_at, [sessionID]: created } })
    }
    if (store.getState().session_status?.[sessionID]?.type === 'retry' && !resumedOutput) return
    noteLiveSessionActivity(store, sessionID)
  }

  // Admission confirmation + activity: Ticket 09 Query path relies on SSE merge
  // and observe-ensure for stale inactive transcripts (no session-prefetch dirty).
  if (normalized.domainActivityHint?.kind === "terminal") {
    // Terminal step ended/failed on the currently viewed session → one bounded
    // materialization. Background sessions stay zero-request.
    if (sessionID === _activeSession && directory === _activeDirectory) {
      enqueueSessionMaterialization(directory, sessionID, childStores, { reason: "session-idle" })
    }
  }
}

export async function materializeSessionFromServer(
  directory: string,
  sessionID: string,
  store: StoreApi<DirectoryStore>,
  options?: SessionMaterializationRequest & { isStale?: () => boolean },
) {
  const statusBeforeMaterialization = store.getState().session_status?.[sessionID]
  syncDebug.recovery.materializing({
    reason: options?.reason ?? "ensure-session-messages",
    directory,
    sessionID,
    messageID: options?.messageID,
    partID: options?.partID,
  })

  // Ticket 09: Query sole write — raw Host turn page → repository http-page.
  try {
    const readLiveRevision = () => {
      try {
        return getTranscriptRepository()?.getTranscript(
          transcriptScope(directory, sessionID),
        ).liveRevision
      } catch {
        return undefined
      }
    }
    const capturedLiveRevision = readLiveRevision()
    const page = await fetchProductionTranscriptTransportPage({
      directory,
      sessionID,
      limit: getInitialSessionTurnLimit(),
      signal: AbortSignal.timeout(30_000),
      purpose: "materialize",
    })
    if (options?.isStale?.()) return "skipped"
    const result = applyProductionHttpPage({
      directory,
      sessionID,
      purpose: "materialize",
      page,
      capturedLiveRevision,
      liveRevision: readLiveRevision(),
      skipPartTypes: RECONNECT_SKIP_PARTS,
    })
    // A settle tick lost around this fetch leaves the tail assistant with a
    // terminal finish but no time.completed — the page may have been
    // stale-dropped (live SSE moved during the fetch) or captured before the
    // server persisted completion. Reconcile once from authority so turn
    // duration and assistant TPS render without a reload.
    if (liveTailMissingSettledCompletion(directory, sessionID)) {
      await repairMissingSettleCompletion(directory, sessionID)
    }
    if (!result.applied) return "skipped"
    seedSessionTodosFromHydratedTranscript({
      directory,
      sessionID,
      store,
      isStale: options?.isStale,
    })
    if (page.records.length === 0) return "ready"

    // Missing status is not an authoritative idle. Confirm against session.active
    // so a restart restores busy while the tail is still streaming. An explicit
    // idle entry stays put until a live activity frame or a directory resync.
    if (!options?.isStale?.() && statusBeforeMaterialization?.type !== "idle") {
      await resyncDirectorySessionStatuses(directory, store, [sessionID])
    }
    return "ready"
  } catch {
    return "error"
  }
}

// Module-level refs for notification viewed check.
// Used to determine if user is currently viewing the session when a notification arrives.
let _activeDirectory = ""
let _activeSession = ""
let idleTranscriptSettleStores: ChildStoreManager | null = null
/** Context Panel open session — persists across window blur (unlike externallyViewed). */
let _contextPanelDirectory = ""
let _contextPanelSession = ""
const externallyViewedSessions = new Map<string, number>()

/**
 * Sessions whose latest successful turn already recorded an unread marker from
 * `session.execution.succeeded`. Legacy `session.idle` still follows that event
 * on some hosts and must not add a second marker. Cleared when the next run
 * starts so a later turn can notify again.
 */
const turnCompleteNotified = new Set<string>()
const EXTERNAL_VIEW_TTL_MS = 15_000

const viewedSessionKey = (directory: string, sessionId: string) => `${directory}\n${sessionId}`

function pruneExternallyViewedSessions(now = Date.now()) {
  for (const [key, expiresAt] of externallyViewedSessions.entries()) {
    if (expiresAt <= now) {
      externallyViewedSessions.delete(key)
    }
  }
}
const pendingQuestionToastIds = new Set<string>()
const pendingPermissionToastIds = new Set<string>()

const getQuestionToastKey = (sessionID?: string, requestID?: string) => {
  if (!sessionID || !requestID) return null
  return `${sessionID}:${requestID}`
}

type UiNotificationPayload = {
  instanceId?: unknown
  hostId?: unknown
  hubId?: unknown
  title?: unknown
  body?: unknown
  tag?: unknown
  kind?: unknown
  sessionId?: unknown
  assistantID?: unknown
  directory?: unknown
  requireHidden?: unknown
  desktopNotificationDelivered?: unknown
  desktopStdoutActive?: unknown
}

const asOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const handleUiNotificationEvent = (payload: Event, fallbackDirectory: string): boolean => {
  if ((payload as { type?: unknown }).type !== "yuri:notification") {
    return false
  }

  const properties = (payload as { properties?: unknown }).properties
  if (!properties || typeof properties !== "object") {
    return true
  }

  const notification = properties as UiNotificationPayload
  if ((notification.desktopNotificationDelivered === true || notification.desktopStdoutActive === true) && getRuntimeKey() === "local") {
    return true
  }

  const notifications = getRegisteredRuntimeAPIs()?.notifications
  if (!notifications?.notifyAgentCompletion) {
    return true
  }

  void notifications.notifyAgentCompletion({
    instanceId: asOptionalString(notification.instanceId),
    hostId: asOptionalString(notification.hostId),
    hubId: asOptionalString(notification.hubId),
    title: asOptionalString(notification.title),
    body: asOptionalString(notification.body),
    tag: asOptionalString(notification.tag),
    kind: asOptionalString(notification.kind),
    sessionId: asOptionalString(notification.sessionId),
    assistantID: asOptionalString(notification.assistantID),
    directory: asOptionalString(notification.directory) ?? (fallbackDirectory && fallbackDirectory !== "global" ? fallbackDirectory : undefined),
    requireHidden: notification.requireHidden === true,
  }).catch((error) => {
    console.warn("[notifications] failed to dispatch UI notification", error)
  })

  return true
}

function flushDeferredIdleTranscriptSettle(directory: string, sessionId: string) {
  if (!directory || !sessionId || !idleTranscriptSettleStores) return
  if (!takeDeferredIdleTranscriptSettle(directory, sessionId)) return
  enqueueSessionMaterialization(directory, sessionId, idleTranscriptSettleStores, {
    reason: "session-idle",
  })
}

function bindIdleTranscriptSettleStores(stores: ChildStoreManager | null) {
  idleTranscriptSettleStores = stores
  if (stores) {
    flushDeferredIdleTranscriptSettle(_activeDirectory, _activeSession)
  }
}

export function setActiveSession(directory: string, sessionId: string) {
  _activeDirectory = directory
  _activeSession = sessionId
  flushDeferredIdleTranscriptSettle(directory, sessionId)
}

/** Release the active-session claim only if it still belongs to the caller. */
export function releaseActiveSession(directory: string, sessionId: string) {
  if (_activeDirectory !== directory || _activeSession !== sessionId) return
  _activeDirectory = ""
  _activeSession = ""
}

/** Test-only: drop the succeeded/idle dedupe so cases do not leak across files. */
export function clearTurnCompleteNotificationGuardForTests() {
  turnCompleteNotified.clear()
}

export function setExternallyViewedSession(directory: string, sessionId: string, viewed: boolean) {
  if (!directory || !sessionId) return
  const key = viewedSessionKey(directory, sessionId)
  if (!viewed) {
    externallyViewedSessions.delete(key)
    return
  }
  externallyViewedSessions.set(key, Date.now() + EXTERNAL_VIEW_TTL_MS)
}

/**
 * Track the session currently open in the Context Panel react surface.
 * Unlike {@link setExternallyViewedSession}, this survives window blur so
 * reconnect compensation keeps prioritizing the panel child transcript.
 */
export function setContextPanelViewedSession(directory: string, sessionId: string | null) {
  if (!directory || !sessionId) {
    _contextPanelDirectory = ""
    _contextPanelSession = ""
    return
  }
  _contextPanelDirectory = directory
  _contextPanelSession = sessionId
}

/** Viewed sessions for transcript reconnect compensation (panel first, then main). */
export function getCompensationViewedSessions(): Array<{ directory: string; sessionID: string }> {
  const out: Array<{ directory: string; sessionID: string }> = []
  const seen = new Set<string>()
  const push = (directory: string, sessionID: string) => {
    if (!directory || !sessionID) return
    const key = viewedSessionKey(directory, sessionID)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ directory, sessionID })
  }
  push(_contextPanelDirectory, _contextPanelSession)
  push(_activeDirectory, _activeSession)
  return out
}

// The window must actually be focused for the active session to count as
// "seen": if the app is minimized or in the background, a turn finishing in the
// currently-selected session should still raise an unseen marker (in the tray
// and in-app), since the user isn't looking at it.
function isWindowFocused(): boolean {
  return typeof document !== "undefined" && document.hasFocus()
}

function isViewedInPrimarySession(directory: string, sessionId: string): boolean {
  return directory === _activeDirectory && sessionId === _activeSession
    && !useSessionNavigationStore.getState().remoteSession && isWindowFocused()
}

function isViewedInCurrentSession(directory: string, sessionId?: string): boolean {
  if (!sessionId) return false
  if (isViewedInPrimarySession(directory, sessionId)) return true
  pruneExternallyViewedSessions()
  return externallyViewedSessions.has(viewedSessionKey(directory, sessionId))
}

/** Directories a reconnect re-bootstraps immediately; others defer to their next demand. */
export function getVisibleBootstrapDirectories(): Set<string> {
  pruneExternallyViewedSessions()
  const visible = new Set<string>()
  const add = (directory: string | undefined) => {
    const key = normalizeDirectoryKey(directory)
    if (key) visible.add(key)
  }
  add(opencodeClient.getDirectory())
  add(_activeDirectory)
  add(_contextPanelDirectory)
  for (const key of externallyViewedSessions.keys()) add(key.split("\n")[0])
  return visible
}

function isRecentBoot() {
  return bootingRoot || Date.now() - bootedAt < BOOT_DEBOUNCE_MS
}

function getViewedSessionMaterializationTarget(directory: string) {
  if (!_activeDirectory || !_activeSession) return null
  if (directory !== _activeDirectory) return null
  return {
    directory: _activeDirectory,
    sessionId: _activeSession,
  }
}

function getActiveSessionCandidateIds(directory: string, state: DirectoryStore): string[] {
  return getReconnectCandidateSessionIds(state, {
    directory,
    viewedSession: getViewedSessionMaterializationTarget(directory),
  })
}

function globalSessionIdsForDirectory(directory: string): string[] {
  const normalized = normalizeProjectPath(directory) ?? directory
  const ids: string[] = []
  for (const session of useGlobalSessionsStore.getState().activeSessions) {
    const sessionDirectory = session.directory || session.location?.directory
    if (!sessionDirectory) continue
    const normalizedSessionDirectory = normalizeProjectPath(sessionDirectory) ?? sessionDirectory
    if (normalizedSessionDirectory === normalized) ids.push(session.id)
  }
  return ids
}

function getDirectoryStatusRestoreSessionIds(directory: string, state: DirectoryStore): string[] {
  return collectDirectoryStatusRestoreSessionIds(state, {
    directory,
    viewedSession: getViewedSessionMaterializationTarget(directory),
    extraSessionIds: globalSessionIdsForDirectory(directory),
  })
}

// Decide whether the event stream is genuinely stale and warrants a full
// resync. Uses stream activity that includes heartbeats, so a quiet-but-
// connected session (only receiving heartbeats) is NOT considered stale.
// A stale signal means no events at all — including no heartbeats — for the
// configured threshold, which is strong evidence the connection is dead.
// Returns false when lastStreamActivityAt is 0 (no events received yet),
// so the watchdog does not fire before the stream has delivered its first
// heartbeat.
export function shouldTriggerStaleResync(
  lastStreamActivityAt: number,
  lastFullResyncAt: number,
  now: number,
  staleThresholdMs: number = ACTIVE_SESSION_STALE_EVENT_MS,
  resyncCooldownMs: number = ACTIVE_SESSION_FULL_RESYNC_COOLDOWN_MS,
): boolean {
  if (lastStreamActivityAt <= 0) return false
  if (now - lastStreamActivityAt < staleThresholdMs) return false
  if (now - lastFullResyncAt < resyncCooldownMs) return false
  return true
}

export function shouldTriggerDomainRecovery({
  isViewed,
  status,
  lastTransportActivityAt,
  lastDomainActivityAt,
  lastFullResyncAt,
  now,
  transportStaleThresholdMs = ACTIVE_SESSION_STALE_EVENT_MS,
  domainStaleThresholdMs = ACTIVE_SESSION_DOMAIN_STALE_MS,
  recoveryCooldownMs = ACTIVE_SESSION_DOMAIN_RECOVERY_COOLDOWN_MS,
}: {
  isViewed: boolean
  status: SessionStatus | undefined
  lastTransportActivityAt: number
  lastDomainActivityAt: number
  lastFullResyncAt: number
  now: number
  transportStaleThresholdMs?: number
  domainStaleThresholdMs?: number
  recoveryCooldownMs?: number
}): boolean {
  if (!isViewed || (status?.type !== "busy" && status?.type !== "retry")) return false
  if (lastTransportActivityAt <= 0 || now - lastTransportActivityAt >= transportStaleThresholdMs) return false
  if (lastDomainActivityAt <= 0 || now - lastDomainActivityAt < domainStaleThresholdMs) return false
  if (now - lastFullResyncAt < recoveryCooldownMs) return false
  return true
}

type EventRoutingIndex = {
  sessionDirectoryById: Map<string, string>
  messageSessionById: Map<string, string>
  sessionMessageIdsById: Map<string, Set<string>>
}

const SHOULD_DISPATCH_VSCODE_NOTIFICATIONS = isVSCodeRuntime()

const dispatchVSCodeRuntimeNotificationEvent = (directory: string, payload: Event) => {
  if (!SHOULD_DISPATCH_VSCODE_NOTIFICATIONS || typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent("yuri:vscode-notification-event", {
    detail: { directory, payload },
  }))
}

const createEventRoutingIndex = (): EventRoutingIndex => ({
  sessionDirectoryById: new Map(),
  messageSessionById: new Map(),
  sessionMessageIdsById: new Map(),
})

const normalizeEventDirectory = (rawDirectory: string): string => {
  if (!rawDirectory || rawDirectory === "global") {
    return rawDirectory
  }
  const normalized = rawDirectory.replace(/\\/g, "/").replace(/^([a-z]):/, (_, l: string) => l.toUpperCase() + ":")
  // Strip trailing slashes to match child store keys (normalizeDirectoryPath in useDirectoryStore)
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized
}

export const getSessionIdFromPayload = (event: Event): string | null => {
  const properties = (event as { properties?: unknown }).properties
  if (!properties || typeof properties !== "object") {
    return null
  }

  const props = properties as Record<string, unknown>

  if (event.type === "message.updated") {
    const info = props.info
    if (!info || typeof info !== "object") {
      return null
    }
    const sessionID = (info as { sessionID?: unknown }).sessionID
    return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : null
  }

  if (
    event.type === "message.removed"
    || event.type === "session.status"
    || event.type === "session.idle"
    || event.type === "session.error"
    || event.type === "todo.updated"
    || event.type === "permission.asked"
    || event.type === "permission.replied"
    || event.type === "question.asked"
    || event.type === "question.replied"
    || event.type === "question.rejected"
    || event.type === "form.replied"
    || event.type === "form.cancelled"
    || event.type === "session.deleted"
  ) {
    const sessionID = props.sessionID
    return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : null
  }

  if (event.type === "form.created") {
    const form = props.form
    if (form && typeof form === "object") {
      const sessionID = (form as { sessionID?: unknown }).sessionID
      return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : null
    }
    return null
  }

  if (event.type === "message.part.updated") {
    const sessionID = props.sessionID
    if (typeof sessionID === "string" && sessionID.length > 0) {
      return sessionID
    }

    const part = props.part
    if (!part || typeof part !== "object") {
      return null
    }
    const partSessionID = (part as { sessionID?: unknown }).sessionID
    return typeof partSessionID === "string" && partSessionID.length > 0 ? partSessionID : null
  }

  if (event.type === "message.part.delta" || event.type === "message.part.removed") {
    const sessionID = props.sessionID
    return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : null
  }

  if (event.type === "session.created" || event.type === "session.updated") {
    const info = props.info
    if (!info || typeof info !== "object") {
      return null
    }
    const id = (info as { id?: unknown }).id
    return typeof id === "string" && id.length > 0 ? id : null
  }

  const sessionID = props.sessionID
  return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : null
}

const getMessageIdFromPayload = (event: Event): string | null => {
  const properties = (event as { properties?: unknown }).properties
  if (!properties || typeof properties !== "object") {
    return null
  }

  const props = properties as Record<string, unknown>

  if (event.type === "message.updated") {
    const info = props.info
    if (!info || typeof info !== "object") {
      return null
    }
    const id = (info as { id?: unknown }).id
    return typeof id === "string" && id.length > 0 ? id : null
  }

  if (event.type === "message.removed" || event.type === "message.part.delta" || event.type === "message.part.removed") {
    const messageID = props.messageID
    return typeof messageID === "string" && messageID.length > 0 ? messageID : null
  }

  if (event.type === "message.part.updated") {
    const part = props.part
    if (!part || typeof part !== "object") {
      return null
    }
    const partMessageID = (part as { messageID?: unknown }).messageID
    return typeof partMessageID === "string" && partMessageID.length > 0 ? partMessageID : null
  }

  const messageID = props.messageID ?? props.assistantMessageID
  return typeof messageID === "string" && messageID.length > 0 ? messageID : null
}

const setIndexedSessionDirectory = (routingIndex: EventRoutingIndex, sessionID: string, directory: string) => {
  if (!sessionID || !directory || directory === "global") {
    return
  }
  routingIndex.sessionDirectoryById.set(sessionID, directory)
}

const setIndexedSessionMessages = (
  routingIndex: EventRoutingIndex,
  sessionID: string,
  directory: string,
  messages: Message[],
) => {
  if (!sessionID) {
    return
  }

  setIndexedSessionDirectory(routingIndex, sessionID, directory)

  const previous = routingIndex.sessionMessageIdsById.get(sessionID)
  const next = new Set<string>()

  for (const message of messages) {
    if (!message?.id) {
      continue
    }
    next.add(message.id)
    routingIndex.messageSessionById.set(message.id, sessionID)
  }

  if (previous) {
    for (const previousMessageID of previous) {
      if (!next.has(previousMessageID)) {
        routingIndex.messageSessionById.delete(previousMessageID)
      }
    }
  }

  routingIndex.sessionMessageIdsById.set(sessionID, next)
}

const setIndexedMessage = (
  routingIndex: EventRoutingIndex,
  sessionID: string,
  messageID: string,
  directory: string,
) => {
  if (!sessionID || !messageID) {
    return
  }

  setIndexedSessionDirectory(routingIndex, sessionID, directory)
  routingIndex.messageSessionById.set(messageID, sessionID)

  const existing = routingIndex.sessionMessageIdsById.get(sessionID)
  if (existing) {
    existing.add(messageID)
  } else {
    routingIndex.sessionMessageIdsById.set(sessionID, new Set([messageID]))
  }
}

const removeIndexedMessage = (
  routingIndex: EventRoutingIndex,
  messageID: string,
  sessionHint?: string | null,
) => {
  if (!messageID) {
    return
  }

  const sessionID = sessionHint ?? routingIndex.messageSessionById.get(messageID)
  routingIndex.messageSessionById.delete(messageID)

  if (!sessionID) {
    return
  }

  const messageIds = routingIndex.sessionMessageIdsById.get(sessionID)
  if (!messageIds) {
    return
  }

  messageIds.delete(messageID)
  if (messageIds.size === 0) {
    routingIndex.sessionMessageIdsById.delete(sessionID)
  }
}

const removeIndexedSession = (routingIndex: EventRoutingIndex, sessionID: string) => {
  if (!sessionID) {
    return
  }

  routingIndex.sessionDirectoryById.delete(sessionID)
  const messageIds = routingIndex.sessionMessageIdsById.get(sessionID)
  if (messageIds) {
    for (const messageID of messageIds) {
      routingIndex.messageSessionById.delete(messageID)
    }
  }
  routingIndex.sessionMessageIdsById.delete(sessionID)
}

const ingestDirectoryStateIntoRoutingIndex = (
  routingIndex: EventRoutingIndex,
  directory: string,
  state: State,
) => {
  const nextSessionIds = new Set<string>()

  for (const session of state.session) {
    if (!session?.id) {
      continue
    }
    nextSessionIds.add(session.id)
    setIndexedSessionDirectory(routingIndex, session.id, directory)
  }

  // Ticket 09 batch 2: no state.message scan. Query inventory may add transcript
  // scopes before catalog lists them (HTTP/SSE apply updates routing explicitly).
  try {
    const repository = getTranscriptRepository() as
      | (ReturnType<typeof getTranscriptRepository> & {
        getCacheBudget?: () => {
          listCanonical: (filter?: { directory?: string }) => Array<{
            scope: { directory: string; sessionID: string }
          }>
        }
      })
      | null
    const inventory = repository?.getCacheBudget?.().listCanonical({ directory })
    if (inventory) {
      for (const entry of inventory) {
        if (entry.scope.directory !== directory) continue
        nextSessionIds.add(entry.scope.sessionID)
        setIndexedSessionDirectory(routingIndex, entry.scope.sessionID, directory)
        const data = repository?.getTranscript?.(transcriptScope(directory, entry.scope.sessionID))
        if (data) {
          const messages = messagesFromTranscriptData(data)
          setIndexedSessionMessages(routingIndex, entry.scope.sessionID, directory, messages)
        }
      }
    }
  } catch {
    // Inventory optional during early bootstrap.
  }

  for (const [indexedSessionID, indexedDirectory] of routingIndex.sessionDirectoryById) {
    if (indexedDirectory !== directory) {
      continue
    }
    if (!nextSessionIds.has(indexedSessionID)) {
      removeIndexedSession(routingIndex, indexedSessionID)
    }
  }
}

const findSessionInChildStores = (
  sessionID: string,
  childStores: ChildStoreManager,
  routingIndex: EventRoutingIndex,
): string | null => {
  for (const [dir, store] of childStores.children) {
    const state = store.getState()
    if (
      state.session.some((s) => s.id === sessionID)
      || Object.prototype.hasOwnProperty.call(state.session_status ?? {}, sessionID)
    ) {
      // Self-heal: populate the routing index so future events resolve instantly
      setIndexedSessionDirectory(routingIndex, sessionID, dir)
      return dir
    }
  }
  // Query inventory fallback for transcript-only scopes.
  try {
    const repository = getTranscriptRepository() as
      | (ReturnType<typeof getTranscriptRepository> & {
        getCacheBudget?: () => {
          listCanonical: () => Array<{ scope: { directory: string; sessionID: string } }>
        }
      })
      | null
    const matches = repository?.getCacheBudget?.().listCanonical()
      ?.filter((entry) => entry.scope.sessionID === sessionID)
      .map((entry) => entry.scope.directory) ?? []
    const unique = [...new Set(matches)]
    // Unique inventory only. Multi-directory canonical is not a child-store
    // routing answer; transcript SSE broadcasts separately.
    if (unique.length === 1) {
      const dir = unique[0]!
      setIndexedSessionDirectory(routingIndex, sessionID, dir)
      return dir
    }
  } catch {
    // ignore
  }
  return null
}

const childStoreHasSessionState = (
  childStores: ChildStoreManager,
  directory: string,
  sessionID: string,
): boolean => {
  const store = childStores.getChild(directory)
  if (!store) return false
  const state = store.getState()
  if (
    state.session.some((session) => session.id === sessionID)
    || Object.prototype.hasOwnProperty.call(state.session_status ?? {}, sessionID)
  ) {
    return true
  }
  try {
    const repository = getTranscriptRepository()
      ?? resolveTranscriptRepositoryForStore(directory, store)
    return repository.hasSession?.(transcriptScope(directory, sessionID)) ?? false
  } catch {
    return false
  }
}

const childStoreHasMessagePartState = (
  childStores: ChildStoreManager,
  directory: string,
  messageID: string,
): boolean => {
  try {
    const repository = getTranscriptRepository()
    if (repository) {
      // Parts are keyed by messageID; session scope may be messageID when unknown.
      const parts = repository.getParts(transcriptScope(directory, messageID), messageID)
      if (parts.length > 0) return true
    }
  } catch {
    // fall through
  }
  void childStores
  return false
}

const getActiveDirectoryFallback = (childStores: ChildStoreManager): string | null => {
  if (!_activeDirectory || !_activeSession) return null
  return childStores.getChild(_activeDirectory) ? _activeDirectory : null
}

const resolveDirectoryFromRoutingIndex = (
  routingIndex: EventRoutingIndex,
  rawDirectory: string,
  payload: Event,
  childStores: ChildStoreManager,
): string => {
  const normalizedDirectory = normalizeEventDirectory(rawDirectory)

  const sessionID = getSessionIdFromPayload(payload)
  if (sessionID) {
    const movedDirectory = movedSessionDirectory(sessionID)
    if (movedDirectory) return movedDirectory
    if (normalizedDirectory && normalizedDirectory !== "global" && childStoreHasSessionState(childStores, normalizedDirectory, sessionID)) {
      setIndexedSessionDirectory(routingIndex, sessionID, normalizedDirectory)
      return normalizedDirectory
    }

    const indexedDirectory = routingIndex.sessionDirectoryById.get(sessionID)
    if (indexedDirectory && childStores.getChild(indexedDirectory)) {
      return indexedDirectory
    }

    // Routing index miss — scan child stores for this session.
    // Covers optimistic sessions not yet indexed and events with wrong/empty directory.
    const found = findSessionInChildStores(sessionID, childStores, routingIndex)
    if (found) {
      return found
    }
  }

  const messageID = getMessageIdFromPayload(payload)
  if (messageID) {
    if (normalizedDirectory && normalizedDirectory !== "global" && childStoreHasMessagePartState(childStores, normalizedDirectory, messageID)) {
      return normalizedDirectory
    }

    const sessionFromMessage = routingIndex.messageSessionById.get(messageID)
    if (sessionFromMessage) {
      const indexedDirectory = routingIndex.sessionDirectoryById.get(sessionFromMessage)
      if (indexedDirectory && childStores.getChild(indexedDirectory)) {
        return indexedDirectory
      }
    }

    // Ticket 09 batch 2: resolve part ownership via repository / routing index.
    if (childStoreHasMessagePartState(childStores, normalizedDirectory, messageID)) {
      return normalizedDirectory
    }
    for (const [dir] of childStores.children) {
      if (childStoreHasMessagePartState(childStores, dir, messageID)) {
        return dir
      }
    }

    // Some reconnect/idle gaps can deliver part events before the matching
    // message.updated event and without a sessionID. If the user is actively
    // viewing a session, route the orphaned part event there so the reducer can
    // trigger HTTP materialization instead of dropping it as a global event.
    const activeDirectory = getActiveDirectoryFallback(childStores)
    if (activeDirectory) {
      return activeDirectory
    }
  }

  // Single-store fallback: if there's only one directory, use it
  if (
    (sessionID || messageID)
    && (!normalizedDirectory || normalizedDirectory === "global")
    && childStores.children.size === 1
  ) {
    const onlyDirectory = childStores.children.keys().next().value
    if (typeof onlyDirectory === "string" && onlyDirectory.length > 0) {
      return onlyDirectory
    }
  }

  return normalizedDirectory
}

const resolveMaterializationSessionID = (
  materializationSessionID: string | undefined,
  messageID: string | undefined,
  resolvedDirectory: string,
  routingIndex: EventRoutingIndex,
): string | undefined => {
  if (materializationSessionID) return materializationSessionID
  if (messageID) {
    const indexedSessionID = routingIndex.messageSessionById.get(messageID)
    if (indexedSessionID) return indexedSessionID
  }
  if (resolvedDirectory && resolvedDirectory === _activeDirectory && _activeSession) {
    return _activeSession
  }
  return undefined
}

export function resolveStrictDomainSessionID(
  payload: Event,
  messageSessionById: ReadonlyMap<string, string>,
): string | undefined {
  const sessionID = getSessionIdFromPayload(payload)
    ?? (payload.type === "session.deleted"
      ? (payload.properties as { info?: { id?: string } }).info?.id
      : undefined)
  if (sessionID) return sessionID
  const messageID = getMessageIdFromPayload(payload)
  return messageID ? messageSessionById.get(messageID) : undefined
}

export function isLiveRevisionCurrent(capturedRevision: number, currentRevision: number): boolean {
  return capturedRevision === currentRevision
}

const isSnapshotRevisionEvent = (payload: Event): boolean => (
  payload.type === "session.created"
  || payload.type === "session.renamed"
  || payload.type === "session.updated"
  || payload.type === "session.deleted"
  || payload.type === "message.updated"
  || payload.type === "message.removed"
  || payload.type === "message.part.updated"
  || payload.type === "message.part.removed"
  || payload.type === "message.part.delta"
)

const updateRoutingIndexFromEvent = (
  routingIndex: EventRoutingIndex,
  directory: string,
  payload: Event,
) => {
  if (!directory || directory === "global") {
    return
  }

  const sessionID = getSessionIdFromPayload(payload)
  if (sessionID) {
    setIndexedSessionDirectory(routingIndex, sessionID, directory)
  }

  switch (payload.type) {
    case "session.created":
    case "session.updated": {
      const info = (payload.properties as { info?: Session }).info
      if (info?.id) {
        setIndexedSessionDirectory(routingIndex, info.id, directory)
      }
      return
    }

    case "session.deleted": {
      const deletedSessionID = (payload.properties as { sessionID?: string }).sessionID
      if (deletedSessionID) {
        removeIndexedSession(routingIndex, deletedSessionID)
      }
      return
    }

    case "message.updated": {
      const info = (payload.properties as { info?: Message }).info
      if (info?.id && info.sessionID) {
        setIndexedMessage(routingIndex, info.sessionID, info.id, directory)
      }
      return
    }

    case "message.removed": {
      const props = payload.properties as { sessionID?: string; messageID?: string }
      if (props.messageID) {
        removeIndexedMessage(routingIndex, props.messageID, props.sessionID)
      }
      return
    }

    case "message.part.updated": {
      const props = payload.properties as { sessionID?: string; part?: Part }
      const part = props.part as (Part & { sessionID?: string; messageID?: string }) | undefined
      const sessionID = part?.sessionID ?? props.sessionID
      const messageID = part?.messageID
      if (messageID && sessionID) {
        setIndexedMessage(routingIndex, sessionID, messageID, directory)
      }
      return
    }

    default:
      return
  }
}

/**
 * Re-fetch pending questions and permissions for a directory and merge them
 * into the directory's child store, preserving any in-flight SSE updates that
 * arrived while the request was pending. Used by reconnect/materialization
 * recovery paths only; normal session switches rely on primary SSE reducer
 * state for `question.asked` / `permission.asked` events. When
 * `candidateSessionIds` is omitted, every session known to the directory store
 * is treated as a candidate.
 */
export async function resyncBlockingRequestsForDirectory(
  directory: string,
  store: StoreApi<DirectoryStore>,
  candidateSessionIds?: string[],
) {
  const before = store.getState()
  const knownSessionIds = new Set<string>([
    ...before.session.map((session) => session.id),
    ...Object.keys(before.session_status ?? {}),
    ...Object.keys(before.question ?? {}),
    ...Object.keys(before.permission ?? {}),
  ])
  const candidates = candidateSessionIds ?? Array.from(knownSessionIds)
  if (candidates.length === 0) return

  // Re-fetch pending questions that may have been asked during an SSE gap,
  // reconnect window, or directory materialization gap.
  try {
    const beforeSignatures = new Map(
      candidates.map((sessionId) => [sessionId, requestSignature(before.question[sessionId])]),
    )
    const pendingQuestions = await opencodeClient.listPendingQuestions({ directories: [directory] })
    const grouped: Record<string, QuestionRequest[]> = {}
    for (const q of pendingQuestions) {
      if (!q?.id || !q.sessionID) continue
      if (!knownSessionIds.has(q.sessionID)) continue
      const list = grouped[q.sessionID]
      if (list) list.push(q)
      else grouped[q.sessionID] = [q]
    }
    for (const sessionId of Object.keys(grouped)) {
      grouped[sessionId].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }

    for (const [sessionId, questions] of Object.entries(grouped)) {
      const knownIds = new Set((before.question[sessionId] ?? []).map((item) => item.id))
      const isViewed = isViewedInCurrentSession(directory, sessionId)
      if (isViewed) continue
      for (const question of questions) {
        if (knownIds.has(question.id)) continue
        const toastKey = getQuestionToastKey(sessionId, question.id)
        if (!toastKey || pendingQuestionToastIds.has(toastKey)) continue
        pendingQuestionToastIds.add(toastKey)
        const firstQuestion = question.questions?.[0]
        const title = firstQuestion?.header?.trim() || "Input needed"
        const description = firstQuestion?.question?.trim() || "Agent is waiting for your response"
        toast.info(title, {
          id: `question-${toastKey}`,
          description,
          action: {
            label: "Open session",
            onClick: () => openSessionFromToast(sessionId, directory),
          },
        })
      }
    }

    store.setState((state: DirectoryStore) => {
      const merged = { ...state.question }
      for (const [sessionId, questions] of Object.entries(grouped)) {
        merged[sessionId] = questions
      }
      for (const sessionId of candidates) {
        if (grouped[sessionId]) continue
        const beforeSignature = beforeSignatures.get(sessionId) ?? ""
        const currentSignature = requestSignature(state.question[sessionId])
        if (currentSignature !== beforeSignature) continue
        delete merged[sessionId]
      }
      return { question: merged }
    })
  } catch {
    // Non-fatal: question resync best-effort
  }

  // Re-fetch pending permissions — same rationale as questions.
  try {
    const beforeSignatures = new Map(
      candidates.map((sessionId) => [sessionId, requestSignature(before.permission[sessionId])]),
    )
    const pendingPermissions = await opencodeClient.listPendingPermissions({ directories: [directory] })
    const grouped: Record<string, PermissionRequest[]> = {}
    for (const permission of pendingPermissions) {
      if (!permission?.id || !permission.sessionID) continue
      if (!knownSessionIds.has(permission.sessionID)) continue
      const list = grouped[permission.sessionID]
      if (list) list.push(permission)
      else grouped[permission.sessionID] = [permission]
    }
    for (const sessionId of Object.keys(grouped)) {
      grouped[sessionId].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }

    const permissionStore = usePermissionStore.getState()
    const autoAcceptingSessionIds = isVSCodeRuntime()
      ? Object.keys(grouped).filter((sessionId) => permissionStore.isSessionAutoAccepting(sessionId))
      : []

    if (autoAcceptingSessionIds.length > 0) {
      const acceptedIdsBySession = new Map<string, Set<string>>()
      // Track server-confirmed resolved permissions separately so we can
      // remove them from `grouped` below — the V1 listPendingPermissions
      // snapshot can still contain entries the server has already answered,
      // and leaving them in place produces a spurious "Permission needed"
      // toast for a permission the user has already resolved.
      const resolvedIdsBySession = new Map<string, Set<string>>()
      await Promise.all(autoAcceptingSessionIds.flatMap((sessionId) =>
        (grouped[sessionId] ?? []).map(async (permission) => {
          try {
            // Verify the permission is still pending before auto-accepting.
            // - state: "ok"        → still pending, safe to auto-accept
            // - state: "resolved"  → server returned 404, drop from grouped
            // - state: "unknown"   → network error / pre-1.17.12 server,
            //                        keep in grouped for the user to act on
            //
            // On a pre-v1.17.12 server without the V2 endpoint, every call
            // returns "unknown". This permanently disables auto-accept
            // (acknowledged scope tradeoff — project requires SDK 1.17.12)
            // but does not falsely report permissions as resolved.
            const outcome = await opencodeClient.fetchPermission(
              permission.sessionID,
              permission.id,
            )
            if (outcome.state === "ok") {
              await sessionActions.respondToPermission(permission.sessionID, permission.id, "once")
              const accepted = acceptedIdsBySession.get(sessionId) ?? new Set<string>()
              accepted.add(permission.id)
              acceptedIdsBySession.set(sessionId, accepted)
            } else if (outcome.state === "resolved") {
              const resolved = resolvedIdsBySession.get(sessionId) ?? new Set<string>()
              resolved.add(permission.id)
              resolvedIdsBySession.set(sessionId, resolved)
            }
            // state: "unknown" → keep the permission in grouped; user can
            // answer manually.
          } catch {
            // Keep failed auto-accept permissions in UI state so the user can act.
          }
        }),
      ))

      for (const sessionId of autoAcceptingSessionIds) {
        const acceptedIds = acceptedIdsBySession.get(sessionId)
        const resolvedIds = resolvedIdsBySession.get(sessionId)
        if (!acceptedIds && !resolvedIds) continue
        const drop = (id: string) =>
          acceptedIds?.has(id) || resolvedIds?.has(id) || false
        const remaining = (grouped[sessionId] ?? []).filter((permission) => !drop(permission.id))
        if (remaining.length > 0) grouped[sessionId] = remaining
        else delete grouped[sessionId]
      }
    }

    for (const [sessionId, permissions] of Object.entries(grouped)) {
      const knownIds = new Set((before.permission[sessionId] ?? []).map((item) => item.id))
      const isViewed = isViewedInCurrentSession(directory, sessionId)
      if (isViewed) continue
      for (const permission of permissions) {
        if (knownIds.has(permission.id)) continue
        showPermissionNeededToast({
          permission,
          directory,
          isViewed,
          pendingIds: pendingPermissionToastIds,
          show: (title, options) => toast.info(title, options),
          openSession: openSessionFromToast,
        })
      }
    }

    store.setState((state: DirectoryStore) => {
      const merged = { ...state.permission }
      for (const [sessionId, permissions] of Object.entries(grouped)) {
        merged[sessionId] = permissions
      }
      for (const sessionId of candidates) {
        if (grouped[sessionId]) continue
        const beforeSignature = beforeSignatures.get(sessionId) ?? ""
        const currentSignature = requestSignature(state.permission[sessionId])
        if (currentSignature !== beforeSignature) continue
        delete merged[sessionId]
      }
      return { permission: merged }
    })
  } catch {
    // Non-fatal: permission resync best-effort
  }
}

/**
 * Dirty transcript request freshness for every session holding cached
 * messages or a history boundary in this directory's child store. Runs at the
 * resync entry — BEFORE the bootstrap gate and the resync-in-flight coalescing
 * gate — so a full reconnect / transport switch always leaves the dirty fact
 * behind even when its network refresh is skipped or coalesced. Known
 * boundaries and cached messages stay as last-known UI facts; no eager body
 * fetch happens here. Clean first connects (`statusOnly`) and missing stores
 * are no-ops.
 */
export function invalidateReconnectTranscriptCache(
  directory: string,
  store: StoreApi<DirectoryStore> | undefined,
  options?: { statusOnly?: boolean },
): void {
  if (options?.statusOnly) return
  // Ticket 09: Query reconnect compensation marks inactive transcripts stale
  // via checkpoints; no session-prefetch dirty map.
  void directory
  void store
}

/**
 * Whether a reconnect cycle only needs a lightweight status resync. Exactly
 * one case qualifies: the very first connect with no preceding disconnect.
 * Any disconnect — even one racing the first connect right after boot — is a
 * real gap and takes full reconnect semantics (transcript invalidation +
 * viewed-session recovery).
 */
export function resolveReconnectStatusOnly(input: {
  isFirstConnect: boolean
  disconnectedBeforeFirstConnect: boolean
}): boolean {
  return input.isFirstConnect && !input.disconnectedBeforeFirstConnect
}

/**
 * After the status snapshot (and viewed-body recovery), decide which extra
 * reconnect steps still run. `statusOnly` still hydrates pending
 * questions/permissions because bootstrap Phase 2 and WS-ready can drop
 * `question.asked`. Full routing ingest stays reconnect-only.
 */
export function resolveReconnectFollowUpWork(options?: { statusOnly?: boolean }): {
  resyncBlockingRequests: true
  ingestRoutingIndex: boolean
} {
  return {
    resyncBlockingRequests: true,
    ingestRoutingIndex: !options?.statusOnly,
  }
}

export async function resyncDirectoryAfterReconnect(
  directory: string,
  store: StoreApi<DirectoryStore>,
  routingIndex: EventRoutingIndex,
  reason: SessionMaterializationReason,
  getLiveRevision: (sessionID: string) => number,
  options?: { statusOnly?: boolean },
) {
  const recoveryGeneration = getRuntimeGeneration()
  const recoveryTransport = getRuntimeTransportIdentity()
  const current = store.getState()
  const candidateSessionIds = getDirectoryStatusRestoreSessionIds(directory, current)

  // Always take an authoritative status snapshot for initialized directories.
  // Include catalog rows and global-index sessions for this directory, not only
  // sessions that were already non-idle. Otherwise a restart drops running
  // sessions that were never in the child store when bootstrap fetched
  // session.active, while their text frames keep streaming.
  await Promise.all([
    resyncDirectorySessionStatuses(directory, store, candidateSessionIds),
    ...getCompensationViewedSessions()
      .filter((ref) => normalizeEventDirectory(ref.directory) === normalizeEventDirectory(directory))
      .map((ref) => refreshSessionInbox(ref).catch(() => undefined)),
  ])

  // statusOnly suppresses extra reconnect work (full routing ingest) but must
  // still run bounded authoritative recovery for the currently viewed session
  // AND an authoritative pending question/permission list. Bootstrap Phase 2
  // and WS-ready can drop `question.asked`; without this path the viewed
  // session shows unclickable question chips and no QuestionCard. Bootstrap
  // also does not load message bodies; without the viewed-body path a stale
  // transcript remains indefinitely after first stream ready / recent boot.
  const refreshedCandidateSessionIds = getActiveSessionCandidateIds(directory, store.getState())
  const materializationSessionIds = getReconnectMaterializationSessionIds(refreshedCandidateSessionIds, {
    directory,
    viewedSession: getViewedSessionMaterializationTarget(directory),
  })
  if (materializationSessionIds.length > 0) {
    const scopedClient = opencodeClient.getScopedSdkClient(directory)
    await Promise.all(materializationSessionIds.map(async (sessionId) => {
      const locationBeforeRead = movedSessionDirectory(sessionId)
      const identityRevision = getLiveRevision(sessionId)
      syncDebug.recovery.materializing({ reason, directory, sessionID: sessionId })
      const session = await retry(async () => {
        return await scopedClient.session.get({ sessionID: sessionId })
      }).catch(() => null)
      if (recoveryGeneration !== getRuntimeGeneration() || recoveryTransport !== getRuntimeTransportIdentity()) return

      // Session identity is independent of the message page. A missing session or
      // live events arriving during `session.get` only skip the identity write:
      // a session that keeps streaming would otherwise never recover its body.
      if (session && isLiveRevisionCurrent(identityRevision, getLiveRevision(sessionId))) {
        // Real v2 session.get returns SessionInfo; directory lives on
        // location.directory. projectSession() is the same write-path
        // projection use-sync already applies before child-store commits.
        const nextSession = stripSessionDiffSnapshots(projectSession(session))
        if (locationBeforeRead !== movedSessionDirectory(sessionId)) return
        if (nextSession.directory && normalizeEventDirectory(nextSession.directory) !== normalizeEventDirectory(directory)) {
          acceptSessionMove(sessionId, nextSession.directory, Date.now())
          adoptSessionMove(nextSession, getSyncChildStores())
          setIndexedSessionDirectory(routingIndex, sessionId, nextSession.directory)
          return
        }
        store.setState((state: DirectoryStore) => {
          const sessionIndex = state.session.findIndex((item) => item.id === nextSession.id)
          let sessions = state.session
          let sessionChanged = false
          let sessionTotal = state.sessionTotal

          if (sessionIndex >= 0) {
            if (!haveEquivalentSyncSnapshots(sessions[sessionIndex], nextSession)) {
              sessions = [...state.session]
              sessions[sessionIndex] = nextSession
              sessionChanged = true
            }
          } else {
            sessions = [...state.session]
            sessions.push(nextSession)
            sessions.sort((a, b) => cmp(a.id, b.id))
            if (!nextSession.parentID) sessionTotal += 1
            sessionChanged = true
          }

          if (!sessionChanged) return state
          return { session: sessions, sessionTotal }
        })
        setIndexedSessionDirectory(routingIndex, nextSession.id, directory)
      }

      // Captured after `session.get` so only events racing the page itself are stale.
      const bodyRevision = getLiveRevision(sessionId)
      // Same busy/retry snapshot that began the recovery pull; used for
      // post-message status reconcile (live SSE during the pull still wins).
      const stateBeforePull = store.getState()
      const statusBeforePull = stateBeforePull.session_status?.[sessionId]
      const statusObservedAtBeforePull = stateBeforePull.session_status_observed_at?.[sessionId]
      const isBodyStale = () => !isLiveRevisionCurrent(bodyRevision, getLiveRevision(sessionId))
      // Directory recovery and reconnect compensation share the repository
      // flight and touched-row merge; independent reads could overwrite a
      // newer compensation snapshot with an older recovery response.
      // Resync flight: this warm session's transcript is chasing the remote
      // tail here, so the sync hint must be in flight even with a transcript.
      beginTranscriptResync(directory, sessionId)
      try {
        await refreshTranscriptFromAuthority(directory, sessionId)
        if (recoveryGeneration !== getRuntimeGeneration() || recoveryTransport !== getRuntimeTransportIdentity()) return
        if (locationBeforeRead !== movedSessionDirectory(sessionId)) return

        const transcript = requireTranscriptRepository().getTranscript(
          transcriptScope(directory, sessionId),
        )
        setIndexedSessionMessages(
          routingIndex,
          sessionId,
          directory,
          transcript.messageOrder
            .map((id) => transcript.messagesByID[id])
            .filter((message): message is Message => Boolean(message)),
        )

        seedSessionTodosFromHydratedTranscript({
          directory,
          sessionID: sessionId,
          store,
          transcript,
          isStale: isBodyStale,
        })
        await reconcileActiveSessionStatusAfterMessagePull({
          directory,
          sessionID: sessionId,
          store,
          statusBeforePull,
          statusObservedAtBeforePull,
          hasMessages: transcript.messageOrder.length > 0,
          isStale: isBodyStale,
        })
      } catch {
        // Preserve prior transcript on recovery failure (same as loader error path).
      } finally {
        endTranscriptResync(directory, sessionId)
      }
    }))
  }

  const followUp = resolveReconnectFollowUpWork(options)
  if (followUp.resyncBlockingRequests) {
    await resyncBlockingRequestsForDirectory(directory, store, candidateSessionIds)
  }
  if (!followUp.ingestRoutingIndex) return

  ingestDirectoryStateIntoRoutingIndex(routingIndex, directory, store.getState())
}

function listCanonicalScopesForTranscriptEvent(sessionID: string): TranscriptScope[] {
  try {
    const repository = getTranscriptRepository() as
      | (ReturnType<typeof getTranscriptRepository> & {
        getCacheBudget?: () => {
          listCanonicalScopesForSession: (
            sessionID: string,
            filter?: {
              transport?: string
              generation?: number
            },
          ) => Array<{
            directory: string
            sessionID: string
            transport: string
            generation: number
          }>
        }
      })
      | null
    const transport = getRuntimeTransportIdentity()
    const generation = getRuntimeGeneration()
    return repository?.getCacheBudget?.().listCanonicalScopesForSession(sessionID, {
      transport,
      generation,
    })
      ?.map((scope) => transcriptScope(scope.directory, scope.sessionID, {
        transport: scope.transport,
        generation: scope.generation,
      })) ?? []
  } catch {
    return []
  }
}

function resolveTranscriptSseSessionID(payload: Event): string | undefined {
  const eventSessionID = getSessionIdFromPayload(payload) ?? undefined
  if (eventSessionID) return eventSessionID
  if (payload.type === "message.updated") {
    return (payload.properties as { info?: { sessionID?: string } }).info?.sessionID ?? undefined
  }
  return undefined
}

type TranscriptSseBatchScopeGroup = {
  scope: TranscriptScope
  events: Event[]
  transcriptSessionID: string
  eventMessageIDs: Array<string | undefined>
  childStores: ChildStoreManager
  routingIndex: EventRoutingIndex
}

type TranscriptSseBatch = {
  byScope: Map<string, TranscriptSseBatchScopeGroup>
  routing: Array<{
    routingIndex: EventRoutingIndex
    resolvedDirectory: string
    payload: Event
  }>
  debug: Array<{
    payloadType: string
    transcriptSessionID: string
    eventMessageID: string | undefined
    changed: boolean
  }>
}

let transcriptSseBatch: TranscriptSseBatch | null = null
let transcriptSseBatchDepth = 0

function transcriptSseBatchScopeKey(scope: TranscriptScope): string {
  return `${scope.directory}\0${scope.sessionID}\0${scope.transport ?? ""}\0${scope.generation ?? ""}`
}

function beginTranscriptSseBatch(): void {
  if (transcriptSseBatchDepth === 0) {
    transcriptSseBatch = {
      byScope: new Map(),
      routing: [],
      debug: [],
    }
  }
  transcriptSseBatchDepth += 1
}

function flushTranscriptSseBatch(): void {
  if (transcriptSseBatchDepth === 0) return
  transcriptSseBatchDepth -= 1
  if (transcriptSseBatchDepth > 0) return

  const batch = transcriptSseBatch
  transcriptSseBatch = null
  if (!batch) return

  try {
    for (const group of batch.byScope.values()) {
      const repoResult = applyTranscriptCommand(
        group.scope,
        { type: "sse-event-batch", events: group.events },
      ) ?? { applied: false, changed: false }

      if (repoResult.changed) {
        for (const entry of batch.debug) {
          if (entry.transcriptSessionID === group.transcriptSessionID) {
            entry.changed = true
          }
        }
      }

      const materializationResult = repoResult.materialization
      if (materializationResult) {
        const fallbackMessageID = group.eventMessageIDs.find((id) => typeof id === "string")
        const materializationSessionID = resolveMaterializationSessionID(
          materializationResult.sessionID ?? group.transcriptSessionID,
          materializationResult.messageID ?? fallbackMessageID,
          group.scope.directory,
          group.routingIndex,
        )
        if (materializationSessionID) {
          enqueueSessionMaterialization(group.scope.directory, materializationSessionID, group.childStores, {
            reason: materializationResult.reason,
            messageID: materializationResult.messageID,
            partID: materializationResult.partID,
          })
        }
      }
    }

    for (const entry of batch.debug) {
      if (entry.changed) {
        syncDebug.dispatch.eventApplied(entry.payloadType, entry.transcriptSessionID, entry.eventMessageID)
      } else {
        syncDebug.dispatch.eventNoChange(entry.payloadType, entry.transcriptSessionID, entry.eventMessageID)
      }
    }

    for (const item of batch.routing) {
      updateRoutingIndexFromEvent(item.routingIndex, item.resolvedDirectory, item.payload)
    }
  } finally {
    // Ensure a failed flush cannot leave a stale batch for the next frame.
    transcriptSseBatch = null
    transcriptSseBatchDepth = 0
  }
}

function commitTranscriptSseEvent(
  payload: Event,
  transcriptSessionID: string,
  resolvedDirectory: string,
  eventMessageID: string | undefined,
  childStores: ChildStoreManager,
  routingIndex: EventRoutingIndex,
): void {
  const scopes = listTranscriptEventBroadcastScopes({
    sessionID: transcriptSessionID,
    resolvedDirectory,
    transport: getRuntimeTransportIdentity(),
    generation: getRuntimeGeneration(),
    listCanonicalScopes: listCanonicalScopesForTranscriptEvent,
  })

  // When a flush-frame batch is active, accumulate per scope and apply once on flush.
  if (transcriptSseBatch) {
    for (const scope of scopes) {
      const key = transcriptSseBatchScopeKey(scope)
      let group = transcriptSseBatch.byScope.get(key)
      if (!group) {
        group = {
          scope,
          events: [],
          transcriptSessionID,
          eventMessageIDs: [],
          childStores,
          routingIndex,
        }
        transcriptSseBatch.byScope.set(key, group)
      }
      group.events.push(payload)
      group.eventMessageIDs.push(eventMessageID)
    }
    transcriptSseBatch.debug.push({
      payloadType: payload.type,
      transcriptSessionID,
      eventMessageID,
      changed: false,
    })
    transcriptSseBatch.routing.push({ routingIndex, resolvedDirectory, payload })
    return
  }

  let anyChanged = false
  for (const scope of scopes) {
    const repoResult = applyTranscriptCommand(
      scope,
      { type: "sse-event", event: payload },
    ) ?? { applied: false, changed: false }
    if (repoResult.changed) {
      anyChanged = true
    }
    const materializationResult = repoResult.materialization
    if (materializationResult) {
      const materializationSessionID = resolveMaterializationSessionID(
        materializationResult.sessionID ?? transcriptSessionID,
        materializationResult.messageID ?? eventMessageID,
        scope.directory,
        routingIndex,
      )
      if (materializationSessionID) {
        enqueueSessionMaterialization(scope.directory, materializationSessionID, childStores, {
          reason: materializationResult.reason,
          messageID: materializationResult.messageID,
          partID: materializationResult.partID,
        })
      }
    }
  }
  if (anyChanged) {
    syncDebug.dispatch.eventApplied(payload.type, transcriptSessionID, eventMessageID)
  } else {
    syncDebug.dispatch.eventNoChange(payload.type, transcriptSessionID, eventMessageID)
  }
  updateRoutingIndexFromEvent(routingIndex, resolvedDirectory, payload)
}

const configLiveRefresh = createConfigLiveRefresh({
  client: queryClient,
  identity: () => ({ transport: getRuntimeTransportIdentity(), generation: getRuntimeGeneration() }),
  refreshProjections: async (directory, domains) => {
    if (!domains.has('providers') && !domains.has('agents')) return;
    const store = useConfigStore.getState();
    const currentDirectory = opencodeClient.getDirectory();
    // Persisted selection scopes are history, not demand. Query invalidation
    // already marks inactive catalogs stale; activation ensures them on revisit.
    if (!currentDirectory || (directory && normalizePath(directory) !== normalizePath(currentDirectory))) return;
    await Promise.all([
      ...(domains.has('providers') ? [store.loadProviders({ directory: currentDirectory, source: 'config-event', forceRefresh: true, allowEmpty: true })] : []),
      ...(domains.has('agents') ? [store.loadAgents({ directory: currentDirectory, source: 'config-event', forceRefresh: true })] : []),
    ]);
  },
  onError: () => console.warn('[sync] Configuration refresh failed; retaining previous catalogs'),
});

const verifyingSessionLocations = new Set<string>()

/**
 * A catalog snapshot disagreed with the sequenced move authority. Only the
 * server's current session identity may relocate it; a read that races a newer
 * move is discarded.
 */
function verifySessionLocation(sessionID: string, childStores: ChildStoreManager, routingIndex: EventRoutingIndex): void {
  const authority = movedSessionDirectory(sessionID)
  if (!authority || verifyingSessionLocations.has(sessionID)) return
  verifyingSessionLocations.add(sessionID)
  const generation = getRuntimeGeneration()
  const transport = getRuntimeTransportIdentity()
  void opencodeClient.getSession(sessionID, authority).then((session) => {
    if (generation !== getRuntimeGeneration() || transport !== getRuntimeTransportIdentity()) return
    if (movedSessionDirectory(sessionID) !== authority) return
    const directory = session.directory
    if (!directory || sessionBelongsToDirectory(sessionID, directory)) return
    if (!acceptSessionMove(sessionID, directory, Date.now())) return
    setIndexedSessionDirectory(routingIndex, sessionID, directory)
    adoptSessionMove(session, childStores)
  }).catch(() => { /* The next disagreeing snapshot or reconnect identity read retries. */ })
    .finally(() => verifyingSessionLocations.delete(sessionID))
}

/**
 * Run start/end attention for one session event. The global status map clears a
 * session's running state for every directory, including ones without a child store,
 * so its completion marker must land in the same dispatch there too; otherwise the
 * sidebar's running-or-unread rows lose it until the Host unread commit arrives.
 */
function applySessionAttentionEvent(
  payload: Event,
  resolvedDirectory: string,
  directorySessions: readonly Session[],
) {
  // New authoritative run: drop the previous turn's error notification so
  // useLatestSessionError / SessionErrorNotice do not keep the stale failure
  // after session.execution.started (reducer already clears session_error_at).
  if (payload.type === "session.execution.started") {
    const startedSessionID = (payload.properties as { sessionID?: string }).sessionID
    if (startedSessionID) {
      clearSessionErrorNotifications(startedSessionID)
      turnCompleteNotified.delete(startedSessionID)
    }
  }
  if (payload.type === "session.status") {
    const statusProps = payload.properties as { sessionID?: string; status?: { type?: string } }
    if (
      statusProps.sessionID
      && (statusProps.status?.type === "busy" || statusProps.status?.type === "retry")
    ) {
      turnCompleteNotified.delete(statusProps.sessionID)
    }
  }

  // Notification dispatch for top-level turn-complete and execution failures.
  // OpenCode 2 completes a turn with session.execution.succeeded; session.idle
  // is deprecated and is only a fallback. Completion is already viewed when
  // the user is watching this session in a focused window (or an external view).
  // session.execution.failed is the v2 path that carries the error payload
  // (legacy session.error keeps the same shape). Reducer settles idle +
  // session_error_at; this store retains the message for live UI.
  if (
    payload.type === "session.idle"
    || payload.type === "session.execution.succeeded"
    || payload.type === "session.error"
    || payload.type === "session.execution.failed"
  ) {
    const props = payload.properties as { sessionID?: string; error?: unknown }
    const sessionID = props.sessionID
    const isSuccessCompletion = payload.type === "session.idle" || payload.type === "session.execution.succeeded"
    const errorSummary = isSuccessCompletion
      ? null
      : summarizeOpenCodeError(props.error)
    // Only record/retain when OpenCode actually supplied failure details.
    // Empty summaries must not invent a fake error row.
    const hasErrorDetails = Boolean(
      errorSummary && (errorSummary.message || errorSummary.name),
    )
    if (hasErrorDetails && errorSummary && sessionID) {
      recordSessionError({
        sessionId: sessionID,
        directory: resolvedDirectory ?? null,
        ...errorSummary,
      })
    }
    const session = directorySessions.find((candidate) => candidate.id === sessionID)
      ?? useGlobalSessionsStore.getState().activeSessions.find((candidate) => candidate.id === sessionID)
    if (sessionID && session && isVisibleGlobalSession(session)) {
      // succeeded then idle is one completion. A lone idle (legacy) still notifies.
      const duplicateSuccess = isSuccessCompletion && payload.type === "session.idle" && turnCompleteNotified.has(sessionID)
      if (!duplicateSuccess) {
        if (isSuccessCompletion && resolvedDirectory && resolvedDirectory !== "global") {
          sessionEvents.requestGitRefresh({ directory: resolvedDirectory })
        }
        if (payload.type === "session.execution.succeeded" && payload.id
          && isViewedInPrimarySession(resolvedDirectory, sessionID)) {
          sessionEvents.notifyViewedTurnSuccess(payload.id)
        }
        appendNotification({
          directory: resolvedDirectory,
          session: sessionID,
          time: Date.now(),
          viewed: isViewedInCurrentSession(resolvedDirectory, sessionID),
          ...(hasErrorDetails && errorSummary
            ? { type: "error" as const, error: errorSummary }
            : { type: "turn-complete" as const }),
        })
        if (payload.type === "session.execution.succeeded") turnCompleteNotified.add(sessionID)
      } else {
        turnCompleteNotified.delete(sessionID)
      }
    }
  }
}

/** Directory event dispatch. Exported as a minimal test seam for idle materialization. */
export function handleEvent(
  rawDirectory: string,
  payload: Event,
  childStores: ChildStoreManager,
  routingIndex: EventRoutingIndex,
) {
  if (payload.type.startsWith('shell.') || payload.type === 'session.inbox.delivered' || payload.type === 'server.instance.disposed' || payload.type === 'location.shutdown') {
    getSessionShellActivity(childStores).event(rawDirectory, payload)
    if (payload.type.startsWith('shell.')) return
  }
  if (handleSessionGoalEvent(rawDirectory, payload)) return
  if (payload.type === 'session.moved') {
    const props = payload.properties as { sessionID?: string; location?: { directory?: string }; projectID?: string; subpath?: string; eventCreated?: number; eventSequence?: number }
    const id = props.sessionID
    const target = props.location?.directory
    if (!id || !target || !acceptSessionMove(id, target, props.eventCreated ?? Date.now(), props.eventSequence)) return
    const generation = getRuntimeGeneration()
    const transport = getRuntimeTransportIdentity()
    setIndexedSessionDirectory(routingIndex, id, target)
    applyGlobalSessionStatusEvent(target, payload)
    const known = [...childStores.children.values()].map((store) => store.getState().session.find((session) => session.id === id)).find(Boolean)
      ?? useGlobalSessionsStore.getState().activeSessions.find((session) => session.id === id)
    if (known) adoptSessionMove({ ...known, directory: target, location: { ...props.location, directory: target }, projectID: props.projectID ?? known.projectID, subpath: props.subpath }, childStores)
    else useSessionUIStore.getState().setSessionDirectory(id, target)
    void opencodeClient.getSession(id, target).then((session) => {
      if (generation !== getRuntimeGeneration() || transport !== getRuntimeTransportIdentity()
        || !sessionBelongsToDirectory(id, target)
        || !sessionBelongsToDirectory(id, session.directory ?? target)) return
      adoptSessionMove(session, childStores)
    }).catch(() => { /* Reconnect identity recovery retries failed authority reads. */ })
    return
  }
  if (configLiveRefresh.event(payload.type, rawDirectory) && payload.type !== 'server.connected') return
  if ((payload as { type?: unknown }).type === "yuri:worktree-bootstrap-status") {
    const properties = (payload as unknown as { properties?: unknown }).properties
    if (properties && typeof properties === "object" && !Array.isArray(properties)) {
      const record = properties as Record<string, unknown>
      const directory = typeof record.directory === "string" ? record.directory : ""
      if (directory) {
        applyWorktreeBootstrapStatusEvent(directory, {
          status: record.status as "pending" | "ready" | "failed",
          error: typeof record.error === "string" ? record.error : null,
          updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : Date.now(),
        })
      }
    }
    return
  }

  if ((payload as { type?: unknown }).type === "yuri:question-auto-delegate-changed") {
    void refreshQuestionAutoDelegate()
    return
  }

  if ((payload as { type?: unknown }).type === "yuri:permission-auto-accept.updated") {
    const properties = (payload as unknown as { properties?: unknown }).properties
    if (properties && typeof properties === "object") {
      const snapshot = properties as { sessions?: unknown }
      if (snapshot.sessions && typeof snapshot.sessions === "object") {
        usePermissionStore.getState().applySnapshot({
          sessions: snapshot.sessions as Record<string, boolean>,
        })
      }
    }
    return
  }

  const shutdownDirectory = locationShutdownDirectory(payload, rawDirectory)
  if (shutdownDirectory) {
    void refreshDemandedLocationServices(queryClient, {
      transport: getRuntimeTransportIdentity(),
      directory: shutdownDirectory,
    })
  }

  const directory = resolveDirectoryFromRoutingIndex(routingIndex, rawDirectory, payload, childStores)

  if (payload.type === "vcs.branch.updated" && directory && directory !== "global") {
    void invalidateGitBranchesQuery(directory)
  }

  if (handleUiNotificationEvent(payload, directory)) {
    return
  }

  applySessionEventToGlobalSessions(payload, directory)
  // Keep the cross-project status map current for ALL directories (mirrors the
  // global-session handling above). Child stores remain the primary source for
  // synced directories; this map covers sessions a child store doesn't list
  // (unopened directories, or list/status races for just-created sessions).
  const statusSessionID = payload.type === "session.status" || payload.type === "session.idle" || payload.type === "session.error"
    || payload.type === "session.execution.started" || payload.type === "session.execution.succeeded"
    || payload.type === "session.execution.failed" || payload.type === "session.execution.interrupted"
    || payload.type === "session.retry.scheduled" || payload.type === "session.step.started"
    ? getSessionIdFromPayload(payload)
    : undefined
  const previousStatus = statusSessionID
    ? childStores.getChild(directory)?.getState().session_status[statusSessionID]?.type
      ?? useGlobalSessionStatusStore.getState().statusById.get(statusSessionID)?.status
      ?? "idle"
    : undefined
  applyGlobalSessionStatusEvent(directory, payload)
  if (statusSessionID && directory && directory !== "global") {
    const nextStatus = useGlobalSessionStatusStore.getState().statusById.get(statusSessionID)?.status ?? "idle"
    if (previousStatus !== nextStatus) {
      const session = childStores.getChild(directory)?.getState().session.find((row) => row.id === statusSessionID)
        ?? useGlobalSessionsStore.getState().sessionsByDirectory.get(directory)?.find((row) => row.id === statusSessionID)
      promoteProjectForConversation(directory, useSessionUIStore.getState().availableWorktreesByProject, session)
    }
  }

  // Global events
  if (directory === "global" || !directory) {
    if (isTranscriptSseEventType(payload.type)) {
      const transcriptSessionID = resolveTranscriptSseSessionID(payload)
      if (transcriptSessionID) {
        commitTranscriptSseEvent(
          payload,
          transcriptSessionID,
          directory || "global",
          getMessageIdFromPayload(payload) ?? undefined,
          childStores,
          routingIndex,
        )
        return
      }
    }
    const recent = isRecentBoot()
    const result = reduceGlobalEvent(payload)
    if (!result) return
    if (result.type === "refresh") {
      // Suppress refresh during/shortly after bootstrap
      if (!recent) {
        useGlobalSyncStore.setState({ reload: "pending" })
      }
    } else if (result.type === "project") {
      const current = useGlobalSyncStore.getState()
      useGlobalSyncStore.setState({
        projects: applyGlobalProject(current, result.project).projects,
      })
    }
    // On server.connected / global.disposed, mark every initialized directory
    // for re-bootstrap but only if not during recent boot. Only visible
    // directories bootstrap now: each bootstrap boots an upstream Location
    // (plugins, skills, watchers), and a restarted service would otherwise cold
    // start every historical directory at once. Others keep their last-known
    // state and bootstrap on their next demanding `ensureChild`.
    if (payload.type === "server.connected" || payload.type === "global.disposed") {
      if (!recent) {
        void refreshDemandedLocationServices(queryClient, { transport: getRuntimeTransportIdentity() })
        const visible = getVisibleBootstrapDirectories()
        for (const dir of childStores.children.keys()) {
          const store = childStores.getChild(dir)
          if (store && store.getState().status !== "loading") {
            store.setState({ status: "loading" as const, session_status_snapshot_at: undefined })
            if (visible.has(normalizeDirectoryKey(dir))) childStores.ensureChild(dir)
          }
        }
      }
    }
    return
  }

  // Directory events
  let store = childStores.getChild(directory)
  let resolvedDirectory = directory

  if (!store) {
    // Store not found for this directory — attempt recovery by scanning
    // child stores for the session. This handles directory mismatches
    // (trailing slashes, case differences, events with wrong directory).
    const sessionID = getSessionIdFromPayload(payload)
    if (sessionID) {
      const fallbackDir = findSessionInChildStores(sessionID, childStores, routingIndex)
      if (fallbackDir) {
        store = childStores.getChild(fallbackDir)
        resolvedDirectory = fallbackDir
      }
    }
  }

  if (!store) {
    if (isTranscriptSseEventType(payload.type)) {
      const transcriptSessionID = resolveTranscriptSseSessionID(payload)
      if (transcriptSessionID) {
        commitTranscriptSseEvent(
          payload,
          transcriptSessionID,
          resolvedDirectory,
          getMessageIdFromPayload(payload) ?? undefined,
          childStores,
          routingIndex,
        )
        return
      }
    }
    applySessionAttentionEvent(payload, resolvedDirectory, [])
    // Try as global event for unknown directories
    const result = reduceGlobalEvent(payload)
    if (result?.type === "refresh") {
      useGlobalSyncStore.setState({ reload: "pending" })
    } else if (result?.type === "project") {
      const current = useGlobalSyncStore.getState()
      useGlobalSyncStore.setState({
        projects: applyGlobalProject(current, result.project).projects,
      })
    }
    return
  }

  childStores.mark(resolvedDirectory)

  // Ticket 09: live SSE already merges into Query; inactive observe-ensure
  // recovers gaps without a session-prefetch dirty map.
  void resolveStrictDomainSessionID
  void isSnapshotRevisionEvent

  if (payload.type === "permission.asked") {
    const permission = permissionRequestFromEventProperties(payload.properties)
    if (!permission) return
    const permissionStore = usePermissionStore.getState()
    if (permissionStore.isSessionAutoAccepting(permission.sessionID)) {
      updateRoutingIndexFromEvent(routingIndex, resolvedDirectory, payload)
      if (isVSCodeRuntime()) {
        void sessionActions.respondToPermission(permission.sessionID, permission.id, "once").catch(() => undefined)
      }
      return
    }

    const session = store.getState().session.find((candidate) => candidate.id === permission.sessionID)
      ?? useGlobalSessionsStore.getState().activeSessions.find((candidate) => candidate.id === permission.sessionID)
    if (session && !(session as Session & { parentID?: string | null }).parentID) {
      const isViewed = isViewedInCurrentSession(resolvedDirectory, permission.sessionID)
      showPermissionNeededToast({
        permission,
        directory: resolvedDirectory,
        isViewed,
        pendingIds: pendingPermissionToastIds,
        show: (title, options) => toast.info(title, options),
        openSession: openSessionFromToast,
      })
    }
  }

  if (payload.type === "permission.replied") {
    const props = payload.properties as { sessionID?: string; requestID?: string }
    const toastKey = getPermissionToastKey(props.sessionID, props.requestID)
    if (toastKey) {
      pendingPermissionToastIds.delete(toastKey)
      toast.dismiss(`permission-${toastKey}`)
    }
  }

  if (payload.type === "question.asked") {
    const question = questionRequestFromEventProperties(payload.properties)
    if (!question) return
    const sessionID = question.sessionID
    const session = store.getState().session.find((candidate) => candidate.id === sessionID)
      ?? useGlobalSessionsStore.getState().activeSessions.find((candidate) => candidate.id === sessionID)
    if (session && !(session as Session & { parentID?: string | null }).parentID) {
      const toastKey = getQuestionToastKey(sessionID, question.id)
      const isViewed = isViewedInCurrentSession(resolvedDirectory, sessionID)
      if (!isViewed && toastKey && !pendingQuestionToastIds.has(toastKey)) {
        pendingQuestionToastIds.add(toastKey)
        const firstQuestion = question.questions?.[0]
        const title = firstQuestion?.header?.trim() || "Input needed"
        const description = firstQuestion?.question?.trim() || "Agent is waiting for your response"
        toast.info(title, {
          id: `question-${toastKey}`,
          description,
          action: {
            label: "Open session",
            onClick: () => openSessionFromToast(sessionID, resolvedDirectory),
          },
        })
      }
    }
  }

  if (payload.type === "question.replied" || payload.type === "question.rejected") {
    const props = payload.properties as { sessionID?: string; requestID?: string }
    const toastKey = getQuestionToastKey(props.sessionID, props.requestID)
    if (toastKey) {
      pendingQuestionToastIds.delete(toastKey)
      toast.dismiss(`question-${toastKey}`)
    }
  }

  if (payload.type === "form.created") {
    const question = questionRequestFromFormProperties(payload.properties)
    if (question) {
      const sessionID = question.sessionID
      const session = store.getState().session.find((candidate) => candidate.id === sessionID)
        ?? useGlobalSessionsStore.getState().activeSessions.find((candidate) => candidate.id === sessionID)
      if (session && !(session as Session & { parentID?: string | null }).parentID) {
        const toastKey = getQuestionToastKey(sessionID, question.id)
        const isViewed = isViewedInCurrentSession(resolvedDirectory, sessionID)
        if (!isViewed && toastKey && !pendingQuestionToastIds.has(toastKey)) {
          pendingQuestionToastIds.add(toastKey)
          const firstQuestion = question.questions?.[0]
          const title = firstQuestion?.header?.trim() || "Input needed"
          const description = firstQuestion?.question?.trim() || "Agent is waiting for your response"
          toast.info(title, {
            id: `question-${toastKey}`,
            description,
            action: {
              label: "Open session",
              onClick: () => openSessionFromToast(sessionID, resolvedDirectory),
            },
          })
        }
      }
    }
  }

  if (payload.type === "form.replied" || payload.type === "form.cancelled") {
    const props = payload.properties as { sessionID?: string; id?: string; requestID?: string }
    const toastKey = getQuestionToastKey(props.sessionID, props.id ?? props.requestID)
    if (toastKey) {
      pendingQuestionToastIds.delete(toastKey)
      toast.dismiss(`question-${toastKey}`)
    }
  }

  applySessionAttentionEvent(payload, resolvedDirectory, store.getState().session)

  // Sync-layer resync on idle:
  // - child idle → materialize parent (task tool completion without mounted ToolPart)
  // - active top-level idle → one bounded tail materialize so half-finished
  //   reasoning/text is replaced by the authoritative completed snapshot.
  // - retained, loaded background transcripts settle now; cold transcripts
  //   defer until selection. No background view needs to mount to merge the GET.
  //   Active identity uses setActiveSession directory/session only (not window focus).
  if (payload.type === "session.idle"
    || payload.type === "session.execution.succeeded"
    || payload.type === "session.execution.failed"
    || (payload.type === "session.execution.interrupted" && payload.properties?.reason !== "shutdown")) {
    const idleSessionId = getSessionIdFromPayload(payload)
    if (idleSessionId && resolvedDirectory && resolvedDirectory !== "global") {
      const sessionState = store.getState()
      const idleSession = sessionState.session.find((s) => s.id === idleSessionId)
      const parentID = idleSession
        ? (idleSession as Session & { parentID?: string | null }).parentID
        : null
      const transcript = getTranscriptRepository()?.getTranscript(transcriptScope(resolvedDirectory, idleSessionId))
      if (
        payload.type === "session.execution.succeeded"
        || payload.type === "session.execution.failed"
        || (payload.type === "session.execution.interrupted" && payload.properties?.reason !== "shutdown")
      ) {
        let closingAssistant: Message | undefined
        if (transcript) {
          for (let index = transcript.messageOrder.length - 1; index >= 0; index -= 1) {
            const candidate = transcript.messagesByID[transcript.messageOrder[index]!]
            if (!candidate) continue
            if (candidate.role === "assistant") {
              closingAssistant = candidate
              break
            }
            if (candidate.role !== "user") break
          }
        }
        if (closingAssistant && !closingAssistant.turnIdle) {
          const outcome = payload.type === "session.execution.failed"
            ? "failed"
            : payload.type === "session.execution.interrupted"
              ? "interrupted"
              : "succeeded"
          commitTranscriptSseEvent(
            {
              type: "message.updated",
              properties: {
                info: {
                  ...closingAssistant,
                  turnIdle: { outcome },
                },
              },
            } as Event,
            idleSessionId,
            resolvedDirectory,
            closingAssistant.id,
            childStores,
            routingIndex,
          )
        }
      }
      const plan = planSessionIdleMaterialization({
        idleSessionID: idleSessionId,
        directory: resolvedDirectory,
        parentID,
        activeSessionID: _activeSession,
        activeDirectory: _activeDirectory,
        hasLoadedTranscript: Boolean(transcript && transcript.boundary.kind !== "unknown"),
      })
      if (plan.action === "materialize-parent") {
        enqueueSessionMaterialization(resolvedDirectory, plan.sessionID, childStores, { reason: "child-session-idle" })
      } else if (plan.action === "materialize-now") {
        enqueueSessionMaterialization(resolvedDirectory, plan.sessionID, childStores, {
          reason: "session-idle",
          reconcileTail: plan.sessionID === _activeSession && resolvedDirectory === _activeDirectory,
        })
      } else if (plan.action === "defer-until-viewed") {
        deferIdleTranscriptSettle(resolvedDirectory, plan.sessionID)
      }
    }
  }

  // Read live state, create targeted draft cloning ONLY fields that event
  // type will mutate. This preserves reference identity for untouched slices
  // so Zustand selectors skip re-renders for unrelated subscribers.
  const current = store.getState()
  const eventSessionID = getSessionIdFromPayload(payload) ?? undefined
  const eventMessageID = getMessageIdFromPayload(payload) ?? undefined
  if (payload.type === "session.created") {
    const createdSession = (payload.properties as { info?: { id?: string; title?: string } }).info
    sessionActions.trackForkCopySessionCreated(resolvedDirectory, createdSession)
  }
  if (
    (payload.type === "message.updated"
      || payload.type === "message.removed"
      || payload.type === "message.part.updated"
      || payload.type === "message.part.removed"
      || payload.type === "message.part.delta")
    && sessionActions.shouldSuppressForkCopyEvent(resolvedDirectory, eventSessionID, eventMessageID)
  ) {
    return
  }

  // Consumed user input must reach the transcript before its queue chip retires.
  if (
    payload.type === "session.inbox.enqueued"
    || payload.type === "session.inbox.cancelled"
    || payload.type === "session.inbox.delivered"
    || payload.type === "session.inbox.delivery.changed"
  ) {
    handoffDeliveredInbox(resolvedDirectory, payload)
    applySessionInboxEvent({
      type: payload.type,
      properties: (payload.properties ?? null) as Record<string, unknown> | null,
    })
    updateRoutingIndexFromEvent(routingIndex, resolvedDirectory, payload)
    return
  }

  // session.revert.committed: catalog marker clear + transcript range drop +
  // read retirement. Stage/clear are catalog-only (not transcript SSE types).
  if (
    payload.type === "session.revert.committed"
    || payload.type === "session.revert.staged"
    || payload.type === "session.revert.cleared"
  ) {
    const revertDraft: State = {
      ...current,
      session: [...current.session],
    }
    const revertChanged = applyDirectoryEvent(revertDraft, payload, {
      now: Date.now,
    })
    if (revertChanged) store.setState(revertDraft)

    if (payload.type === "session.revert.committed") {
      const transcriptSessionID = resolveTranscriptSseSessionID(payload)
        ?? (payload.properties as { sessionID?: string }).sessionID
      const to = (payload.properties as { to?: string }).to
      if (transcriptSessionID && typeof to === "string" && to.length > 0) {
        commitTranscriptSseEvent(
          payload,
          transcriptSessionID,
          resolvedDirectory,
          eventMessageID,
          childStores,
          routingIndex,
        )
      }
    }
    updateRoutingIndexFromEvent(routingIndex, resolvedDirectory, payload)
    return
  }

  // Ticket 03: transcript SSE events commit exclusively through
  // TranscriptRepository. Non-transcript events keep the draft+reducer path.
  if (isTranscriptSseEventType(payload.type)) {
    const transcriptSessionID = resolveTranscriptSseSessionID(payload)
    if (!transcriptSessionID) {
      updateRoutingIndexFromEvent(routingIndex, resolvedDirectory, payload)
      return
    }

    // Ticket 09: SSE transcript events write Query only (no store dual-write).
    // Broadcast to every current-runtime canonical scope for this session.
    commitTranscriptSseEvent(
      payload,
      transcriptSessionID,
      resolvedDirectory,
      eventMessageID,
      childStores,
      routingIndex,
    )
    return
  }

  const draft: State = { ...current }

  switch (payload.type) {
    case "session.created":
    case "session.updated":
    case "session.deleted":
    case "session.renamed":
    case "yuri:session-metadata":
      draft.session = [...current.session]
      draft.session_status_observed_at = { ...current.session_status_observed_at }
      draft.permission = { ...current.permission }
      draft.todo = { ...current.todo }
      break
    case "session.diff":
      draft.session_diff = { ...current.session_diff }
      break
    case "session.status":
    case "session.idle":
    case "session.error":
    case "session.execution.started":
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted":
      draft.session_status = { ...(current.session_status ?? {}) }
      draft.session_status_observed_at = { ...current.session_status_observed_at }
      draft.session_error_at = { ...current.session_error_at }
      draft.session_execution_recovery = { ...(current.session_execution_recovery ?? {}) }
      break
    case "todo.updated":
      draft.todo = { ...current.todo }
      break
    case "vcs.branch.updated":
      break
    case "permission.asked":
    case "permission.replied":
      draft.permission = { ...current.permission }
      break
    case "question.asked":
    case "question.replied":
    case "question.rejected":
    case "form.created":
    case "form.replied":
    case "form.cancelled":
      draft.question = { ...current.question }
      break
    case "lsp.updated":
      draft.lsp = [...current.lsp]
      break
    default:
      break
  }

  const reducerResult = applyDirectoryEvent(draft, payload, {
    onSetSessionTodo: (sessionID, todos) => {
      useTodosPersistStore.getState().setSessionTodos(sessionID, todos)
    },
    onServerSessionIdle: (sessionID) => {
      useSessionUIStore.getState().releaseQueueAbortBlocksForServerIdle(resolvedDirectory, sessionID)
    },
    now: Date.now,
  })
  const reducerChanged = typeof reducerResult === "boolean" ? reducerResult : reducerResult.changed
  const materializationResult = typeof reducerResult === "boolean" ? undefined : reducerResult.materialization

  if (reducerChanged) {
    store.setState(draft)
    const sessionID = getSessionIdFromPayload(payload) ?? undefined
    const messageID = getMessageIdFromPayload(payload) ?? undefined
    syncDebug.dispatch.eventApplied(payload.type, sessionID, messageID)

  } else {
    const sessionID = getSessionIdFromPayload(payload) ?? undefined
    const messageID = getMessageIdFromPayload(payload) ?? undefined
    syncDebug.dispatch.eventNoChange(payload.type, sessionID, messageID)

  }

  // Snapshot materialization is driven by typed reducer outcomes, not by
  // inferring meaning from a generic false/no-change result.
  if (materializationResult) {
    const materializationSessionID = resolveMaterializationSessionID(
      materializationResult.sessionID ?? getSessionIdFromPayload(payload) ?? undefined,
      materializationResult.messageID ?? getMessageIdFromPayload(payload) ?? undefined,
      resolvedDirectory,
      routingIndex,
    )
    if (materializationSessionID) {
      enqueueSessionMaterialization(resolvedDirectory, materializationSessionID, childStores, {
        reason: materializationResult.reason,
        messageID: materializationResult.messageID,
        partID: materializationResult.partID,
      })
    }
  }

  updateRoutingIndexFromEvent(routingIndex, resolvedDirectory, payload)
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

const dispatchOpenCodeUpdateAvailable = (payload: { version: string }) => {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent("yuri:opencode-update-available", { detail: payload }))
}

let bundledOpenCodeRuntimeCache: { runtimeKey: string; promise: Promise<boolean> } | null = null

const isBundledOpenCodeRuntime = async () => {
  const runtimeKey = getRuntimeKey()
  if (!bundledOpenCodeRuntimeCache || bundledOpenCodeRuntimeCache.runtimeKey !== runtimeKey) {
    bundledOpenCodeRuntimeCache = {
      runtimeKey,
      promise: runtimeFetch("/api/config/opencode-resolution", { signal: AbortSignal.timeout(4000) })
        .then(async (response) => {
          if (response.ok) {
            const resolution = await response.json() as { source?: unknown; detectedSourceNow?: unknown }
            return resolution.source === "bundled" || resolution.detectedSourceNow === "bundled"
          }

          const healthResponse = await runtimeFetch("/health", { signal: AbortSignal.timeout(4000) })
          if (!healthResponse.ok) return false
          const health = await healthResponse.json() as { opencodeBinarySource?: unknown }
          return health.opencodeBinarySource === "bundled"
        })
        .catch(() => false),
    }
  }
  return bundledOpenCodeRuntimeCache.promise
}

const dispatchOpenCodeUpdateAvailableUnlessBundled = (payload: { version: string }) => {
  if (typeof window === "undefined") return
  void isBundledOpenCodeRuntime().then((isBundled) => {
    if (!isBundled) {
      dispatchOpenCodeUpdateAvailable(payload)
    }
  })
}

export function shouldBootstrapDirectory(
  directory: string,
  currentDirectory: string,
  bootstrapCurrentDirectory?: boolean,
): boolean {
  return directory !== currentDirectory || bootstrapCurrentDirectory !== false
}

export function SyncProvider(props: {
  sdk: OpenCodeClient
  directory: string
  /** Keeps the current directory store live while deferring its full bootstrap. */
  bootstrapDirectory?: boolean
  children: React.ReactNode
}) {
  // Capacitor apps were previously locked to SSE because Android WebSocket
  // upgrades appeared broken. Root cause was server-side: the Android WebView
  // origin (https://localhost, androidScheme 'https') was missing from the
  // packaged-client origin allowlist, so every WS upgrade was rejected with
  // 403. With the origin allowlisted, mobile uses the same transport
  // selection as everywhere else ('auto' falls back to SSE on WS failure).
  const messageStreamTransport = useConfigStore((state) => state.settingsMessageStreamTransport)
  useEffect(() => mountProjectOrderSync(), [])
  useEffect(() => mountSessionUnreadSync(isViewedInCurrentSession), [])
  const childStoresRef = useRef<ChildStoreManager | null>(null)
  if (!childStoresRef.current) childStoresRef.current = new ChildStoreManager()
  const childStores = childStoresRef.current
  const releaseDirectoryRef = useRef(props.directory)
  releaseDirectoryRef.current = props.directory
  const previousReleaseDirectoryRef = useRef(props.directory)
  const locationReleaseRef = useRef<ReturnType<typeof createLocationRelease> | null>(null)
  useEffect(() => {
    const install = () => {
      locationReleaseRef.current?.dispose()
      previousReleaseDirectoryRef.current = releaseDirectoryRef.current
      const generation = getRuntimeGeneration()
      const runtimeKey = getRuntimeKey()
      const sdk = opencodeClient.getSdkClient()
      locationReleaseRef.current = createLocationRelease({
        eligible: (directory) => isWorktreeDirectory(directory, useSessionUIStore.getState().availableWorktreesByProject),
        isCurrentDirectory: (directory) => normalizePath(directory) === normalizePath(releaseDirectoryRef.current),
        isRuntimeCurrent: () => generation === getRuntimeGeneration() && runtimeKey === getRuntimeKey()
          && sdk === opencodeClient.getSdkClient(),
        directoryUse: (directory) => {
          pruneExternallyViewedSessions()
          if (normalizePath(_contextPanelDirectory) === directory
            || [...externallyViewedSessions.keys()].some((key) => normalizePath(key.split("\n")[0]) === directory)) return "busy"
          const child = [...childStores.children.entries()].find(([path]) => normalizePath(path) === directory)?.[1]
          return directoryUse(directory, child?.getState())
        },
        checkRemoteUse: (directory, signal) => opencodeClient.checkLocationReleaseUse(directory, signal),
        release: (directory, signal) => opencodeClient.releaseLocation(directory, signal),
      })
    }
    install()
    const unsubscribe = subscribeRuntimeEndpointChanged(install)
    return () => {
      unsubscribe()
      locationReleaseRef.current?.dispose()
      locationReleaseRef.current = null
    }
  }, [childStores, props.sdk])
  useEffect(() => {
    const previous = previousReleaseDirectoryRef.current
    previousReleaseDirectoryRef.current = props.directory
    locationReleaseRef.current?.directoryChanged(previous, props.directory)
  }, [props.directory])
  const routingIndexRef = useRef<EventRoutingIndex | null>(null)
  if (!routingIndexRef.current) routingIndexRef.current = createEventRoutingIndex()
  const routingIndex = routingIndexRef.current
  const lastStreamActivityAtRef = useRef(0)
  const lastDomainActivityAtBySessionRef = useRef(new Map<string, number>())
  const liveRevisionBySessionRef = useRef(new Map<string, number>())
  const lastFullResyncAtByDirectoryRef = useRef(new Map<string, number>())
  const resyncingDirectoriesRef = useRef(new Set<string>())
  const pipelineReconnectRef = useRef<((reason?: string) => void) | null>(null)
  const pipelineHasConnectedRef = useRef(false)
  const pipelineDisconnectedBeforeFirstConnectRef = useRef(false)
  const bootstrapGateRef = useRef({ directory: props.directory, enabled: props.bootstrapDirectory })
  bootstrapGateRef.current = { directory: props.directory, enabled: props.bootstrapDirectory }

  const canBootstrapDirectory = (directory: string) => {
    const gate = bootstrapGateRef.current
    return shouldBootstrapDirectory(directory, gate.directory, gate.enabled)
  }

  const system = useMemo<SyncSystem>(
    () => ({
      childStores,
      sdk: props.sdk,
      directory: props.directory,
    }),
    [childStores, props.sdk, props.directory],
  )

  useEffect(() => {
    bindIdleTranscriptSettleStores(childStores)
    return () => {
      bindIdleTranscriptSettleStores(null)
    }
  }, [childStores])

  const triggerDirectoryResync = useCallback((
    directory: string,
    reason: SessionMaterializationReason,
    options?: { statusOnly?: boolean },
  ) => {
    // Transcript freshness invalidation precedes every gate: a full reconnect
    // / transport switch records the dirty fact even when the bootstrap gate
    // is closed or a previous resync flight coalesces this network refresh.
    invalidateReconnectTranscriptCache(directory, childStores.children.get(directory), options)
    if (!canBootstrapDirectory(directory)) return
    const store = childStores.children.get(directory)
    if (!store) return
    const resyncing = resyncingDirectoriesRef.current
    if (resyncing.has(directory)) return

    // status-only snapshots should not start the full-resync cooldown; they only
    // refresh busy/idle truth after stream ready / recent boot.
    if (!options?.statusOnly) {
      lastFullResyncAtByDirectoryRef.current.set(directory, Date.now())
    }
    resyncing.add(directory)
    void resyncDirectoryAfterReconnect(
      directory,
      store,
      routingIndex,
      reason,
      (sessionID) => (
        liveRevisionBySessionRef.current.get(viewedSessionKey(directory, sessionID)) ?? 0
      ),
      options,
    )
      .catch(() => {
        // Transient failure — the watchdog, next stream event, or reconnect will catch up.
      })
      .finally(() => {
        resyncing.delete(directory)
      })
  }, [childStores, routingIndex])

  // Configure child store manager
  useEffect(() => {
    if (isVSCodeRuntime()) return
    void usePermissionStore.getState().hydrate().catch(() => undefined)
  }, [props.sdk])

  useEffect(() => {
    const bootingDirs = new Set<string>()

    childStores.configure({
      onBootstrap: (directory) => {
        if (!canBootstrapDirectory(directory)) return
        if (bootingDirs.has(directory)) return
        bootingDirs.add(directory)

        const store = childStores.getChild(directory)
        if (!store) return

        const runBootstrap = async () => {
          await waitForSessionStartupBarrier()
          if (!canBootstrapDirectory(directory)) return
          const globalState = useGlobalSyncStore.getState()
          const generation = getRuntimeGeneration()
          const transport = getRuntimeTransportIdentity()
          await bootstrapDirectoryWithRecovery({
            directory,
            sdk: props.sdk,
            getState: () => store.getState(),
            set: (patch) => {
              store.setState(patch)
              if (patch.session) {
                ingestDirectoryStateIntoRoutingIndex(routingIndex, directory, store.getState())
              }
            },
            global: {
              config: globalState.config,
              projects: globalState.projects,
            },
          }, {
            shouldContinue: () => childStores.getChild(directory) === store
              && generation === getRuntimeGeneration()
              && transport === getRuntimeTransportIdentity()
              && canBootstrapDirectory(directory),
          })
        }

        runBootstrap().finally(() => {
          bootingDirs.delete(directory)
        })
      },
      onDispose: (directory) => {
        bootingDirs.delete(directory)
      },
      isBooting: (directory) => bootingDirs.has(directory),
      isLoadingSessions: () => false,
    })
  }, [childStores, props.sdk, routingIndex])

  // Bootstrap global state — set bootingRoot/bootedAt to suppress
  // redundant refresh events during startup
  useEffect(() => {
    const generation = ++globalBootstrapGeneration
    bootingRoot = true
    const globalActions = useGlobalSyncStore.getState().actions
    void waitForSessionStartupBarrier().then(() => {
      if (globalBootstrapGeneration !== generation) return undefined
      return bootstrapGlobal(props.sdk, (patch) => {
      if (globalBootstrapGeneration === generation) {
        globalActions.set(patch)
      }
      })
    })
      .then(() => {
        if (globalBootstrapGeneration === generation) {
          bootedAt = Date.now()
        }
      })
      .finally(() => {
        if (globalBootstrapGeneration === generation) {
          bootingRoot = false
        }
      })
    return () => {
      if (globalBootstrapGeneration === generation) {
        bootingRoot = false
      }
    }
  }, [props.sdk])

  // Event pipeline — created once per mount. No class, no start/stop.
  // Abort controller owned by the pipeline closure. Cleanup aborts + flushes.
  useEffect(() => {
    const shellActivity = getSessionShellActivity(childStores)
    const resetShells = subscribeRuntimeEndpointChanged(() => shellActivity.clear())
    const pipeline = createEventPipeline({
      sdk: props.sdk,
      transport: messageStreamTransport,
      routeDirectory: (directory, payload) => {
        return resolveDirectoryFromRoutingIndex(routingIndex, directory, payload, childStores)
      },
      onFlushStart: () => {
        beginTranscriptSseBatch()
      },
      onFlushEnd: () => {
        flushTranscriptSseBatch()
      },
      onNormalizedEvent: (directory, normalized) => {
        handleNormalizedOpenCodeHints(directory, normalized, childStores)
        // Domain activity for the viewed session (current step/text streams).
        const sessionID = normalized.domainActivityHint?.sessionID
          ?? normalized.admissionHint?.sessionID
        if (
          sessionID
          && directory === _activeDirectory
          && sessionID === _activeSession
          && (normalized.domainActivityHint || normalized.admissionHint)
        ) {
          lastDomainActivityAtBySessionRef.current.set(viewedSessionKey(directory, sessionID), Date.now())
        }
      },
      onEvent: (directory, payload) => {
        const sessionID = resolveStrictDomainSessionID(payload, routingIndex.messageSessionById) ?? null
        if (sessionID && isSnapshotRevisionEvent(payload)) {
          const revisionKey = viewedSessionKey(directory, sessionID)
          liveRevisionBySessionRef.current.set(revisionKey, (liveRevisionBySessionRef.current.get(revisionKey) ?? 0) + 1)
        }
        if (
          sessionID
          && directory === _activeDirectory
          && sessionID === _activeSession
          && (payload.type === "message.updated"
            || payload.type === "message.removed"
            || payload.type === "message.part.updated"
            || payload.type === "message.part.removed"
            || payload.type === "message.part.delta")
        ) {
          lastDomainActivityAtBySessionRef.current.set(viewedSessionKey(directory, sessionID), Date.now())
        }
        if (sessionID && directory === _activeDirectory && sessionID === _activeSession && payload.type === "session.status") {
          const status = (payload.properties as { status?: SessionStatus }).status
          if (status?.type === "busy" || status?.type === "retry") {
            const key = viewedSessionKey(directory, sessionID)
            if (!lastDomainActivityAtBySessionRef.current.has(key)) {
              lastDomainActivityAtBySessionRef.current.set(key, Date.now())
            }
          }
          if (status?.type === "idle") {
            lastDomainActivityAtBySessionRef.current.delete(viewedSessionKey(directory, sessionID))
          }
        }
        if (sessionID && (payload.type === "session.idle" || payload.type === "session.deleted")) {
          lastDomainActivityAtBySessionRef.current.delete(viewedSessionKey(directory, sessionID))
        }
        dispatchVSCodeRuntimeNotificationEvent(directory, payload)
        if (payload.type === "installation.update-available") {
          const version = typeof (payload.properties as { version?: unknown })?.version === "string"
            ? (payload.properties as { version: string }).version
            : ""
          if (version) {
            dispatchOpenCodeUpdateAvailableUnlessBundled({ version })
          }
        }
        handleEvent(directory, payload, childStores, routingIndex)
      },
      onTransportActivity: () => {
        const now = Date.now()
        lastStreamActivityAtRef.current = now
        noteStreamActivity(now)
      },
      onReconnect: () => {
        void shellActivity.refresh().catch(() => { /* Preserve live shells when authority is unavailable. */ })
        handleSessionGoalEvent('', { type: 'server.connected' })
        // Match upstream: seed the complete process membership even before a
        // directory or child-session catalog exists. Directory resyncs share
        // this Query flight and still apply only their own known IDs.
        void fetchSessionActiveSnapshot().then(({ result, requestedAt }) => {
          if (result.state === 'supported') applyGlobalSessionActiveSnapshot(result.membership, requestedAt)
        }).catch(() => {
          // Failed authority leaves the last live state intact.
        })
        configLiveRefresh.event('server.connected')
        useConfigStore.setState({
          isConnected: true,
          hasEverConnected: true,
          connectionPhase: "connected",
        })
        const isFirstConnect = !pipelineHasConnectedRef.current
        pipelineHasConnectedRef.current = true
        // Always close the bootstrap-GET → WS-ready gap with an authoritative
        // status snapshot. statusOnly still recovers the viewed session body
        // and hydrates pending questions/permissions; it only skips heavier
        // reconnect work (full routing ingest). Only a
        // clean first connect qualifies — any disconnect is a real gap and
        // takes full reconnect semantics no matter how recent the boot is.
        const statusOnly = resolveReconnectStatusOnly({
          isFirstConnect,
          disconnectedBeforeFirstConnect: pipelineDisconnectedBeforeFirstConnectRef.current,
        })
        for (const dir of childStores.children.keys()) {
          triggerDirectoryResync(dir, "stream-reconnect", { statusOnly })
        }
      },
      onDisconnect: (reason) => {
        if (!pipelineHasConnectedRef.current) {
          pipelineDisconnectedBeforeFirstConnectRef.current = true
        }
        const { hasEverConnected } = useConfigStore.getState()
        useConfigStore.setState({
          isConnected: false,
          connectionPhase: hasEverConnected ? "reconnecting" : "connecting",
          lastDisconnectReason: reason,
        })
      },
      // Ticket 07/09: fix Query recovery checkpoints when the recovery gap is
      // first fixed — before any replay merge. Covers transport errors and
      // visibility/pageshow/resume paths that may never fire onDisconnect.
      // No-op when no Query compensation controller is registered (tests).
      onRecoveryContextCaptured: (context) => {
        notifyTranscriptReconnectDisconnect({
          lastEventID: context.lastEventId,
          reason: context.reason,
          generation: context.runtimeGeneration,
        })
      },
      onCompensation: (trigger) => {
        void refreshQuestionAutoDelegate()
        // Ticket 07: ready barrier after replay flush. First ready
        // (isReconnect:false) is a no-op skip inside the controller.
        // Unregistered seam is a no-op so store resync is not dual-written.
        notifyTranscriptReconnectCompensation(trigger)
      },
      onTransportSwitch: () => {
        // Transport changes are gap-prone in real networks. Treat them like a
        // reconnect and refresh active session snapshots from HTTP.
        const { hasEverConnected } = useConfigStore.getState()
        useConfigStore.setState({
          isConnected: false,
          connectionPhase: hasEverConnected ? "reconnecting" : "connecting",
        })
        for (const dir of childStores.children.keys()) {
          triggerDirectoryResync(dir, "transport-switch")
        }
      },
    })
    pipelineReconnectRef.current = pipeline.reconnect
    const unbindStreamReconnect = bindStreamReconnect(pipeline.reconnect)
    return () => {
      unbindStreamReconnect()
      if (pipelineReconnectRef.current === pipeline.reconnect) {
        pipelineReconnectRef.current = null
      }
      pipeline.cleanup()
      resetShells()
      shellActivity.clear()
    }
  }, [props.sdk, childStores, routingIndex, messageStreamTransport, triggerDirectoryResync])

  useEffect(() => {
    let stopped = false
    let running = false

    // Transport/domain watchdog only — live busy/idle comes from the global
    // event WS. One-shot `/session/status` snapshots are reserved for bootstrap
    // and reconnect/escalated resyncs, not a periodic poll.
    const tick = () => {
      if (running || stopped) return
      running = true
      void Promise.resolve()
        .then(() => {
          if (stopped) return
          const now = Date.now()
          for (const [directory, store] of childStores.children.entries()) {
            const state = store.getState()
            const candidateSessionIds = getStatusWatchdogCandidateSessionIds(state)
            if (candidateSessionIds.length === 0) {
              lastFullResyncAtByDirectoryRef.current.delete(directory)
              continue
            }

            const lastFullResyncAt = lastFullResyncAtByDirectoryRef.current.get(directory) ?? 0
            if (shouldTriggerStaleResync(lastStreamActivityAtRef.current, lastFullResyncAt, now)) {
              pipelineReconnectRef.current?.("active_stream_stale")
              triggerDirectoryResync(directory, "stale-status-resync")
            }

            const viewed = getViewedSessionMaterializationTarget(directory)
            if (!viewed) continue
            const viewedStatus = state.session_status?.[viewed.sessionId]
            const domainKey = viewedSessionKey(directory, viewed.sessionId)
            const lastDomainActivityAt = lastDomainActivityAtBySessionRef.current.get(domainKey)
            if ((viewedStatus?.type === "busy" || viewedStatus?.type === "retry") && !lastDomainActivityAt) {
              lastDomainActivityAtBySessionRef.current.set(domainKey, now)
              continue
            }
            if (viewedStatus?.type === "idle" || !viewedStatus) {
              lastDomainActivityAtBySessionRef.current.delete(domainKey)
              continue
            }
            if (shouldTriggerDomainRecovery({
              isViewed: true,
              status: viewedStatus,
              lastTransportActivityAt: lastStreamActivityAtRef.current,
              lastDomainActivityAt: lastDomainActivityAt ?? 0,
              lastFullResyncAt,
              now,
            })) {
              triggerDirectoryResync(directory, "domain-stale-resync")
            }

          }
        })
        .finally(() => {
          running = false
        })
    }

    const interval = setInterval(tick, ACTIVE_SESSION_WATCHDOG_INTERVAL_MS)
    tick()

    return () => {
      stopped = true
      clearInterval(interval)
    }
  }, [childStores, triggerDirectoryResync])

  useEffect(() => mountSessionActivityIdentitySync(childStores), [childStores])

  // Ensure current directory's child store exists
  useEffect(() => {
    let seedExpiryTimer: ReturnType<typeof setTimeout> | undefined
    if (props.directory) {
      const store = childStores.ensureChild(props.directory, {
        bootstrap: shouldBootstrapDirectory(props.directory, props.directory, props.bootstrapDirectory),
      })
      const statusSeed = getRuntimeLiveStatusSeed(getRuntimeKey(), props.directory)
      if (statusSeed) {
        store.setState((state: DirectoryStore) => ({
          session_status: {
            ...state.session_status,
            [statusSeed.sessionId]: state.session_status[statusSeed.sessionId] ?? statusSeed.status,
          },
        }))
        seedExpiryTimer = setTimeout(() => {
          store.setState((state: DirectoryStore) => {
            if (state.session_status[statusSeed.sessionId] !== statusSeed.status) {
              return state
            }
            return {
              session_status: {
                ...state.session_status,
                [statusSeed.sessionId]: { type: "idle" as const },
              },
            }
          })
        }, LIVE_STATUS_TTL_MS)
      }
      ingestDirectoryStateIntoRoutingIndex(routingIndex, props.directory, store.getState())
    }
    return () => {
      if (seedExpiryTimer) clearTimeout(seedExpiryTimer)
    }
  }, [props.directory, props.bootstrapDirectory, childStores, routingIndex])

  // Ticket 09: Query transcript stack is global to the provider instance — not
  // recreated on ordinary directory/sdk ref churn. childStores identity is
  // stable for the provider lifetime.
  const transcriptStackRef = useRef<ReturnType<typeof mountProductionTranscriptStack> | null>(null)
  const lastRuntimeIdentityRef = useRef({
    transport: getRuntimeTransportIdentity(),
    generation: getRuntimeGeneration(),
  })

  // Mount once per childStores instance (provider lifetime).
  useEffect(() => {
    if (transcriptStackRef.current) return
    const stack = mountProductionTranscriptStack({
      childStores,
      getViewedSession: () => {
        const sessions = getCompensationViewedSessions()
        return sessions[0] ?? null
      },
      getViewedSessions: () => getCompensationViewedSessions(),
    })
    transcriptStackRef.current = stack
    lastRuntimeIdentityRef.current = {
      transport: getRuntimeTransportIdentity(),
      generation: getRuntimeGeneration(),
    }
    return () => {
      const identity = lastRuntimeIdentityRef.current
      cancelTranscriptReconnectCompensation("provider-dispose")
      const repo = transcriptStackRef.current?.repository
      if (repo) {
        repo.purgeGeneration(identity.transport, identity.generation)
      }
      transcriptStackRef.current?.destroy()
      transcriptStackRef.current = null
    }
  }, [childStores])

  // Action/sync refs track directory + sdk (may change without destroying repo).
  useEffect(() => {
    setSyncRefs(props.sdk, childStores, props.directory, (sessionID, dir) => {
      setIndexedSessionDirectory(routingIndex, sessionID, dir)
    })
    setActionRefs(
      props.sdk,
      childStores,
      () => opencodeClient.getDirectory() || props.directory,
    )
    // Authoritative directory status resync also clears sticky global fallback
    // busy for the apply-id set (missed idle events). Preserve other busy
    // entries for the same directory so a single-session resync cannot wipe them
    // — applyGlobalSessionStatusSnapshot clears directory keys absent from raw.
    setAuthoritativeGlobalSessionStatusConverge((directory, snapshot, applyIds) => {
      const applySet = new Set(applyIds)
      const normalizedDirectory = normalizeProjectPath(directory) ?? directory
      const raw: Record<string, { type?: string }> = { ...snapshot }
      for (const [sessionId, entry] of useGlobalSessionStatusStore.getState().statusById) {
        if (applySet.has(sessionId)) continue
        if (entry.directory === normalizedDirectory) {
          raw[sessionId] = { type: entry.status }
        }
      }
      applyGlobalSessionStatusSnapshot(directory, raw, applyIds)
    })
    setSessionLocationVerifier((sessionID) => verifySessionLocation(sessionID, childStores, routingIndex))
    return () => {
      setAuthoritativeGlobalSessionStatusConverge(undefined)
      setSessionLocationVerifier(null)
    }
  }, [props.sdk, props.directory, childStores, routingIndex])

  // Runtime identity change: cancel compensation + purge old generation.
  // Uses subscribeRuntimeEndpointChanged — no polling.
  useEffect(() => {
    return subscribeRuntimeEndpointChanged((detail) => {
      if (!detail.transportIdentityChanged) {
        // Endpoint metadata changed without transport identity change — still
        // refresh generation snapshot for consistency.
        lastRuntimeIdentityRef.current = {
          transport: getRuntimeTransportIdentity(),
          generation: getRuntimeGeneration(),
        }
        return
      }
      const prev = lastRuntimeIdentityRef.current
      cancelTranscriptReconnectCompensation("runtime-switch")
      const repo = transcriptStackRef.current?.repository
      if (repo) {
        repo.purgeGeneration(prev.transport, prev.generation)
      }
      lastRuntimeIdentityRef.current = {
        transport: getRuntimeTransportIdentity(),
        generation: getRuntimeGeneration(),
      }
    })
  }, [])

  // Reasoning projection toggle (showReasoningTraces): drop in-memory transcript
  // projection, reconnect the event stream with the new includeReasoning query,
  // and re-ensure currently viewed sessions. Durable disk is preserved.
  useEffect(() => {
    return subscribeReasoningProjection(() => {
      requestStreamReconnect("reasoning_projection")
      const repo = transcriptStackRef.current?.repository as
        | (NonNullable<typeof transcriptStackRef.current>["repository"] & {
          resetReasoningProjection?: () => void
        })
        | undefined
      repo?.resetReasoningProjection?.()
      const sessions = getCompensationViewedSessions()
      for (const session of sessions) {
        void ensureTranscriptInitial(session.directory, session.sessionID).catch(() => undefined)
      }
    })
  }, [])

  // Subscribe to status + repository for streaming state derivation (batch 2).
  useEffect(() => {
    if (!props.directory) return
    const store = childStores.getChild(props.directory)
    if (!store) return
    const directory = props.directory
    const refresh = () => {
      updateStreamingState(store.getState(), { directory, store })
    }
    refresh()
    const unsubStore = store.subscribe(() => {
      refresh()
    })
    // Re-bind repository listeners when production Query stack mounts.
    let repoUnsubs: Array<() => void> = []
    const rebindRepo = () => {
      for (const unsub of repoUnsubs) unsub()
      repoUnsubs = []
      const repository = getTranscriptRepository()
        ?? resolveTranscriptRepositoryForStore(directory, store)
      const status = store.getState().session_status ?? {}
      for (const [sessionID, entry] of Object.entries(status)) {
        if (!entry || entry.type === "idle") continue
        repoUnsubs.push(
          repository.subscribe(transcriptScope(directory, sessionID), refresh),
        )
      }
      refresh()
    }
    rebindRepo()
    const unsubBinding = subscribeTranscriptRepositoryBinding(rebindRepo)
    return () => {
      unsubBinding()
      unsubStore()
      for (const unsub of repoUnsubs) unsub()
    }
  }, [props.directory, childStores])

  return <SyncContext.Provider value={system}><QuestionAutoDelegateNotifications />{props.children}</SyncContext.Provider>
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/**
 * Get the child store for a directory (defaults to current).
 *
 * Pass `{ bootstrap: false }` when you only need the store reference for an
 * on-demand `getState()` (not live subscription) and must NOT trigger a full
 * directory bootstrap. This avoids storms of pointless session-list fetches +
 * empty-retry loops for directories that are merely referenced by sidebar rows
 * (e.g. archived sessions on deleted worktrees).
 */
export function useDirectoryStore(
  directory?: string,
  options?: { bootstrap?: boolean },
): StoreApi<DirectoryStore> {
  const system = useSyncSystem()
  const dir = directory ?? system.directory
  return system.childStores.ensureChild(dir, options)
}

/** Select from the current directory's store */
export function useDirectorySync<T>(selector: (state: State) => T, directory?: string): T {
  const store = useDirectoryStore(directory)
  return useStore(store, selector)
}

/** React wiring for exact requested directory status subscriptions. */
export function useScopedSessionStatusRevision(scopes: ScopedSessionStatusScope[]): string {
  const { childStores } = useSyncSystem()
  const scopeKey = scopes.map((scope) => `${scope.directory}\n${scope.sessionID}`).join("\u0000")
  const scopesRef = useRef(scopes)
  scopesRef.current = scopes
  const subscribe = useCallback((notify: () => void) => {
    if (!scopeKey) return () => undefined
    return subscribeScopedSessionStatuses(childStores, scopesRef.current, notify)
  }, [childStores, scopeKey])
  const getSnapshot = useCallback(() => scopeKey ? scopedSessionStatusSignature(childStores, scopesRef.current) : "", [childStores, scopeKey])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useScopedSessionStatusReader(): (scope: ScopedSessionStatusScope) => ScopedSessionStatus {
  const { childStores } = useSyncSystem()
  return useCallback((scope) => readScopedSessionStatus(childStores, scope), [childStores])
}

/** Context usage for one session, including part-only compaction transitions. */
export function useSessionContextUsage(sessionID: string, contextLimit: number, outputLimit: number, directory?: string) {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  return useTranscriptContextUsage(sessionID, targetDirectory, store, contextLimit, outputLimit)
}

/** Get session messages for a specific session (Ticket 02: repository observer). */
export function useSessionMessages(sessionID: string, directory?: string) {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  return useTranscriptMessages(sessionID, targetDirectory, store) as Message[]
}

/** Check whether the message list for a session has been loaded into sync state. */
export function useSessionMessagesResolved(sessionID: string, directory?: string): boolean {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  return useTranscriptMessagesResolved(sessionID, targetDirectory, store)
}

/**
 * Subscribe to transcript request lifecycle for one scoped session (Ticket 09).
 * Backed by repository getRequestState + subscribe (Query observer status).
 */
export function useSessionMessageLoadState(sessionID: string, directory?: string): SessionMessageLoadState | undefined {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  const valueRef = useRef<SessionMessageLoadState | undefined>(undefined)

  const getSnapshot = useCallback(() => {
    void getTranscriptRepositoryBindingRevision()
    if (!sessionID) {
      valueRef.current = undefined
      return undefined
    }
    const repository = getTranscriptRepository()
      ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
    const request = repository.getRequestState?.(transcriptScope(targetDirectory, sessionID))
    const next: SessionMessageLoadState | undefined = request
      ? {
        status: request.status === "idle" ? "ready" : request.status,
        error: request.error,
        requestedLimit: request.requestedLimit ?? 0,
        at: Date.now(),
        loadGeneration: 0,
      }
      : undefined
    // Stabilize when status/error/limit unchanged.
    const prev = valueRef.current
    if (
      prev
      && next
      && prev.status === next.status
      && prev.error === next.error
      && prev.requestedLimit === next.requestedLimit
    ) {
      return prev
    }
    valueRef.current = next
    return next
  }, [sessionID, store, targetDirectory])

  const subscribe = useCallback((notify: () => void) => {
    if (!sessionID) return () => undefined
    let unsubRepo = (
      getTranscriptRepository()
      ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
    ).subscribe(transcriptScope(targetDirectory, sessionID), () => {
      notify()
    })
    const unsubBinding = subscribeTranscriptRepositoryBinding(() => {
      unsubRepo()
      valueRef.current = undefined
      unsubRepo = (
        getTranscriptRepository()
        ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
      ).subscribe(transcriptScope(targetDirectory, sessionID), () => {
        notify()
      })
      notify()
    })
    return () => {
      unsubBinding()
      unsubRepo()
    }
  }, [sessionID, store, targetDirectory])

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Get parts for a specific message (Ticket 02: repository observer).
 * Optional sessionID narrows the repository subscription; without it, notify
 * falls back to the directory store while reads still go through getParts.
 */
export function useSessionParts(messageID: string, directory?: string, sessionID?: string) {
  const remote = useRemoteChat()
  const remoteParts = useRemoteMessageParts(remote, sessionID ?? '', messageID)
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(remote ? system.directory : targetDirectory, { bootstrap: !remote })
  const localParts = useTranscriptParts(remote ? '' : messageID, targetDirectory, store, remote ? '' : sessionID) as Part[]
  return remote ? remoteParts : localParts
}

/**
 * Get display status for a specific session, including an accepted stop receipt.
 * Execution/queue/history gates read the raw directory store instead.
 *
 * Observing status must never provision a directory. These hooks are called
 * with directory strings from many sources, and letting a read bootstrap on a
 * miss meant an unexpected spelling would mint a store, seed it from a one-shot
 * HTTP snapshot, and then never see another live event — so the composer read
 * `busy` from it forever. Read-only: `{ bootstrap: false }`.
 */
export function useSessionStatus(sessionID: string, directory?: string) {
  const store = useDirectoryStore(directory, { bootstrap: false })
  const getSnapshot = () => {
    if (!sessionID) return undefined
    return sessionDisplayStatus(store.getState(), sessionID)
  }
  const subscribe = React.useMemo(() => (notify: () => void) => {
    if (!sessionID) return () => undefined
    return store.subscribe(notify)
  }, [sessionID, store])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useSessionStatusObservedAt(sessionID: string, directory?: string) {
  const store = useDirectoryStore(directory, { bootstrap: false })
  const getSnapshot = () => {
    if (!sessionID) return undefined
    return sessionDisplayStatusObservedAt(store.getState(), sessionID)
  }
  const subscribe = React.useMemo(() => (notify: () => void) => {
    if (!sessionID) return () => undefined
    return store.subscribe(notify)
  }, [sessionID, store])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Live `session.error` timestamp for one session. Subscribes only to that
 * session's `session_error_at` entry. Read-only: `{ bootstrap: false }`.
 * Ordinary idle does not invent an error; busy/retry clears the entry.
 */
export function useSessionErrorAt(sessionID: string, directory?: string): number | undefined {
  const store = useDirectoryStore(directory, { bootstrap: false })
  const getSnapshot = useCallback(() => {
    if (!sessionID) return undefined
    return store.getState().session_error_at?.[sessionID]
  }, [sessionID, store])
  const subscribe = useCallback((notify: () => void) => {
    if (!sessionID) return () => undefined
    return store.subscribe((state, previous) => {
      if (state.session_error_at?.[sessionID] !== previous.session_error_at?.[sessionID]) {
        notify()
      }
    })
  }, [sessionID, store])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useSessionStatusSnapshotAt(directory?: string, enabled = true) {
  const store = useDirectoryStore(directory, { bootstrap: false })
  const getSnapshot = useCallback(
    () => enabled ? store.getState().session_status_snapshot_at : undefined,
    [enabled, store],
  )
  const subscribe = useCallback(
    (notify: () => void) => enabled ? store.subscribe(notify) : () => undefined,
    [enabled, store],
  )
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Get permissions for a specific session */
export function useSessionPermissions(
  sessionID: string,
  directory?: string,
  options?: { bootstrap?: boolean },
) {
  const store = useDirectoryStore(directory, options)
  const getSnapshot = useCallback(() => {
    if (!sessionID) return EMPTY_PERMISSION_REQUESTS
    return store.getState().permission[sessionID] ?? EMPTY_PERMISSION_REQUESTS
  }, [sessionID, store])
  const subscribe = useCallback((notify: () => void) => {
    if (!sessionID) return () => undefined
    return store.subscribe(notify)
  }, [sessionID, store])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Get questions for a specific session */
export function useSessionQuestions(
  sessionID: string,
  directory?: string,
  options?: { bootstrap?: boolean },
) {
  // Mirror useSessionPermissions so lightweight consumers (sidebar rows) can
  // subscribe with `{ bootstrap: false }` and still receive routed
  // question.asked / replied / rejected events without kicking off a full
  // directory bootstrap.
  const store = useDirectoryStore(directory, options)
  return useStore(
    store,
    useCallback(
      (state: State) => (sessionID ? (state.question[sessionID] ?? EMPTY_QUESTION_REQUESTS) : EMPTY_QUESTION_REQUESTS),
      [sessionID],
    ),
  )
}

/** Get sessions list for a directory */
export function useSessions(directory?: string) {
  return useDirectorySync(
    useCallback((state: State) => state.session, []),
    directory,
  )
}

const selectPermissionRequestsBySession = (state: State) => state.permission
const selectQuestionRequestsBySession = (state: State) => state.question

type ScopedBlockingRequestCache<T extends { id: string }> = {
  sessionID: string | null
  sessions: Session[] | null
  requestsBySession: Record<string, T[] | undefined> | null
  dispatchEdges: readonly TaskDispatchEdge[] | null
  result: T[]
}

/**
 * Live subagent dispatch edges for a session, read from its transcript's
 * foreground or settled-background task/subagent tool parts. Fork + task_id reuse
 * leaves the child session's catalog parentID on the pre-fork lineage; these edges are the
 * authoritative supplement that keeps a running subagent (and its pending
 * questions/permissions) inside the dispatching session's blocking scope.
 */
export function readTaskDispatchEdgesFromTranscript(
  data: { messageOrder: readonly string[]; partsByMessageID: Readonly<Record<string, readonly Part[] | undefined>> } | null | undefined,
): readonly TaskDispatchEdge[] {
  if (!data) return EMPTY_TASK_DISPATCH_EDGES
  const edges = new Map<string, TaskDispatchEdge>()
  const finished = new Set<string>()
  for (const messageID of data.messageOrder) {
    const parts = data.partsByMessageID[messageID]
    if (!parts) continue
    for (const edge of collectTaskDispatchEdgesFromParts(parts as Part[])) {
      edges.set(edge.sessionId, edge)
      finished.delete(edge.sessionId)
    }
    for (const part of parts) {
      if (part.type !== 'text' || !part.synthetic) continue
      const notice = parseSubagentNotification(part.text)
      if (!notice) continue
      if (notice.state === 'running') finished.delete(notice.sessionID)
      else finished.add(notice.sessionID)
    }
  }
  const current = [...edges.values()].filter(edge => !finished.has(edge.sessionId))
  return current.length === 0 ? EMPTY_TASK_DISPATCH_EDGES : current
}

/**
 * Cached transcript → dispatch-edges reader. `useSyncExternalStore` requires
 * `getSnapshot` to return a stable reference while the underlying data is
 * unchanged; rebuilding the edges array on every read would loop renders into
 * a crash. Cache by the semantic signature of the extracted edges so the
 * contract holds even when the transcript projection itself is rebuilt with
 * equal contents (store-adapter fallback path).
 */
export function createTaskDispatchEdgesReader() {
  let cache: { signature: string; edges: readonly TaskDispatchEdge[] } | null = null
  return (data: unknown): readonly TaskDispatchEdge[] => {
    const edges = readTaskDispatchEdgesFromTranscript(
      data as Parameters<typeof readTaskDispatchEdgesFromTranscript>[0],
    )
    if (edges.length === 0) return EMPTY_TASK_DISPATCH_EDGES
    const signature = edges
      .map((edge) => `${edge.parentSessionId}\u0000${edge.sessionId}`)
      .join("\u0001")
    if (cache && cache.signature === signature) return cache.edges
    cache = { signature, edges }
    return edges
  }
}

export function useTaskDispatchEdges(
  sessionID: string | null,
  directory: string | undefined,
): readonly TaskDispatchEdge[] {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  const readRef = useRef(createTaskDispatchEdgesReader())
  const reader = readRef.current
  const getSnapshot = useCallback(() => {
    if (!sessionID) return EMPTY_TASK_DISPATCH_EDGES
    try {
      const repository = getTranscriptRepository()
      const data = repository?.getTranscript(transcriptScope(targetDirectory, sessionID))
      return reader(data)
    } catch {
      return EMPTY_TASK_DISPATCH_EDGES
    }
  }, [reader, sessionID, targetDirectory])

  const subscribe = useCallback(
    (notify: () => void) => {
      if (!sessionID) return () => undefined
      let repoUnsub = (() => {
        const repository = getTranscriptRepository()
          ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
        return repository?.subscribe(transcriptScope(targetDirectory, sessionID), () => {
          notify()
        }) ?? (() => undefined)
      })()
      const unsubBinding = subscribeTranscriptRepositoryBinding(() => {
        repoUnsub()
        const repository = getTranscriptRepository()
          ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
        repoUnsub = repository?.subscribe(transcriptScope(targetDirectory, sessionID), () => {
          notify()
        }) ?? (() => undefined)
        notify()
      })
      return () => {
        unsubBinding()
        repoUnsub()
      }
    },
    [sessionID, store, targetDirectory],
  )

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function useScopedBlockingRequests<T extends { id: string }>(
  sessionID: string | null,
  directory: string | undefined,
  selectRequestsBySession: (state: State) => Record<string, T[] | undefined>,
  empty: T[],
): T[] {
  const dispatchEdges = useTaskDispatchEdges(sessionID, directory)
  const cacheRef = useRef<ScopedBlockingRequestCache<T>>({
    sessionID: null,
    sessions: null,
    requestsBySession: null,
    dispatchEdges: null,
    result: empty,
  })

  return useDirectorySync(
    useCallback((state: State) => {
      const requestsBySession = selectRequestsBySession(state)
      const cache = cacheRef.current
      if (
        cache.sessionID === sessionID
        && cache.sessions === state.session
        && cache.requestsBySession === requestsBySession
        && cache.dispatchEdges === dispatchEdges
      ) {
        return cache.result
      }

      const next = collectScopedBlockingRequests(state.session, requestsBySession, sessionID, empty, dispatchEdges)
      const result = areRequestArraysReferentiallyEqual(cache.result, next) ? cache.result : next
      cacheRef.current = {
        sessionID,
        sessions: state.session,
        requestsBySession,
        dispatchEdges,
        result,
      }
      return result
    }, [empty, selectRequestsBySession, sessionID, dispatchEdges]),
    directory,
  )
}

export function useScopedBlockingPermissions(sessionID: string | null, directory?: string): PermissionRequest[] {
  return useScopedBlockingRequests(sessionID, directory, selectPermissionRequestsBySession, EMPTY_PERMISSION_REQUESTS)
}

export function useScopedBlockingQuestions(sessionID: string | null, directory?: string): QuestionRequest[] {
  return useScopedBlockingRequests(sessionID, directory, selectQuestionRequestsBySession, EMPTY_QUESTION_REQUESTS)
}

export function useParentSessionTarget(sessionID: string | null, directory?: string) {
  const directoryCurrent = useSession(sessionID, directory)
  const liveCurrent = useSession(sessionID)
  const globalCurrent = useGlobalSessionsStore(useCallback((state) => (
    state.activeSessions.find((session) => session.id === sessionID)
      ?? state.archivedSessions.find((session) => session.id === sessionID)
      ?? null
  ), [sessionID]))
  const current = directoryCurrent ?? liveCurrent ?? globalCurrent
  const parentID = current?.parentID ?? null

  const directoryParent = useSession(parentID, directory)
  const liveParent = useSession(parentID)
  const globalParent = useGlobalSessionsStore(useCallback((state) => (
    state.activeSessions.find((session) => session.id === parentID)
      ?? state.archivedSessions.find((session) => session.id === parentID)
      ?? null
  ), [parentID]))

  const parent = directoryParent ?? liveParent ?? globalParent
  return resolveParentSessionTarget(sessionID, current, parent, directory)
}

/** Get one session by id for a directory */
export function useSession(sessionID?: string | null, directory?: string) {
  const { childStores } = useSyncSystem()
  const getSnapshot = useCallback(() => {
    if (typeof window !== 'undefined') {
      const w = window as { __snapCalls?: number; __snapChanges?: number; __prevSnap?: unknown; __lastNotifyAt?: number; __selfDriven?: number };
      w.__snapCalls = (w.__snapCalls ?? 0) + 1;
      const result0 = directory
        ? childStores.getChild(directory)?.getState().session.find((session) => session.id === sessionID)
        : findLiveSession(getLiveStates(childStores), sessionID);
      if (w.__prevSnap !== undefined && !Object.is(w.__prevSnap, result0)) {
        w.__snapChanges = (w.__snapChanges ?? 0) + 1;
        if ((performance.now() - (w.__lastNotifyAt ?? 0)) > 100) w.__selfDriven = (w.__selfDriven ?? 0) + 1;
      }
      w.__prevSnap = result0;
      return result0;
    }
    if (directory) {
      return childStores.getChild(directory)?.getState().session.find((session) => session.id === sessionID)
    }
    return findLiveSession(getLiveStates(childStores), sessionID)
  }, [childStores, directory, sessionID])

  const subscribe = useCallback((notify: () => void) => {
    if (typeof window !== 'undefined') {
      const w = window as { __notifySubs?: number; __notifyCalls?: number };
      w.__notifySubs = (w.__notifySubs ?? 0) + 1;
      const wrappedNotify = () => { w.__notifyCalls = (w.__notifyCalls ?? 0) + 1; notify(); };
      if (directory) {
        return childStores.ensureChild(directory).subscribe(wrappedNotify)
      }
      return childStores.subscribeAllSelected((state) => state.session, wrappedNotify)
    }
    if (directory) {
      return childStores.ensureChild(directory).subscribe(notify)
    }
    return childStores.subscribeAllSelected((state) => state.session, notify)
  }, [childStores, directory])

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useCurrentSessionEntity(sessionID?: string | null): Session | null {
  const liveSession = useSession(sessionID)
  const globalActiveSession = useGlobalSessionsStore(useCallback((state) => {
    if (!sessionID) return null
    return state.activeSessions.find((session) => session.id === sessionID) ?? null
  }, [sessionID]))
  const resolvedSession = resolveCurrentSessionEntity(sessionID, liveSession, globalActiveSession)
  const lastResolvedSessionRef = useRef<{
    sessionID: string
    session: Session
    expiresAt: number | null
  } | null>(null)
  const [, setFallbackVersion] = React.useState(0)

  useEffect(() => {
    if (!sessionID) {
      lastResolvedSessionRef.current = null
      return
    }

    if (resolvedSession) {
      lastResolvedSessionRef.current = {
        sessionID,
        session: resolvedSession,
        expiresAt: null,
      }
      return
    }

    const cached = lastResolvedSessionRef.current
    if (!cached || cached.sessionID !== sessionID) {
      lastResolvedSessionRef.current = null
      return
    }

    const expiresAt = cached.expiresAt ?? Date.now() + CURRENT_SESSION_ENTITY_CACHE_TTL_MS
    cached.expiresAt = expiresAt
    const remainingMs = expiresAt - Date.now()

    const timeoutID = window.setTimeout(() => {
      if (lastResolvedSessionRef.current?.sessionID === sessionID) {
        lastResolvedSessionRef.current = null
      }
      setFallbackVersion((value) => value + 1)
    }, remainingMs)

    return () => window.clearTimeout(timeoutID)
  }, [resolvedSession, sessionID])

  if (resolvedSession) return resolvedSession
  const cached = lastResolvedSessionRef.current
  if (cached && cached.sessionID === sessionID && (cached.expiresAt === null || cached.expiresAt > Date.now())) {
    return cached.session
  }
  return null
}

/** Get one session directory by id for a directory */
export function useSessionDirectory(sessionID?: string | null, directory?: string): string | undefined {
  const session = useSession(sessionID, directory)
  return (session as (typeof session & { directory?: string | null }) | undefined)?.directory ?? undefined
}

/** Get the SDK client */
export function useSyncSDK() {
  return useSyncSystem().sdk
}

/** Get the current directory */
export function useSyncDirectory() {
  return useSyncSystem().directory
}

/** Get the child store manager (for advanced operations) */
export function useChildStoreManager() {
  return useSyncSystem().childStores
}

export type SessionTextMessage = {
  id: string
  role: string | null
  text: string
}

const getPartText = (part: Part): string => {
  if (part?.type !== "text") return ""
  const text = (part as { text?: unknown }).text
  return typeof text === "string" ? text : ""
}

const getConcatenatedTextFromParts = (parts: Part[]): string => {
  let text = ""
  for (const part of parts) {
    text += getPartText(part)
  }
  return text
}

type SessionMessageRecord = { info: Message; parts: Part[] }
const EMPTY_SESSION_MESSAGE_RECORDS: SessionMessageRecord[] = []

type SessionMessageRecordsSnapshot = {
  sessionID: string
  sourceMessages: Message[]
  visibleMessages: Message[]
  revertMessageID?: string
  suspendPartUpdates: boolean
  suspendedPartUpdatesMessageID?: string
  list: SessionMessageRecord[]
  byId: Map<string, SessionMessageRecord>
}

const SESSION_MESSAGE_RECORDS_CACHE_MAX = 40
const VSCODE_SESSION_MESSAGE_RECORDS_CACHE_MAX = 4
const VSCODE_SESSION_MESSAGE_RECORDS_CACHE_MAX_MESSAGES = 30
const MOBILE_SESSION_MESSAGE_RECORDS_CACHE_MAX = 4
const MOBILE_SESSION_MESSAGE_RECORDS_CACHE_MAX_MESSAGES = 30
const sessionMessageRecordsCache = new WeakMap<StoreApi<DirectoryStore>, Map<string, SessionMessageRecordsSnapshot>>()

const getSessionMessageRecordsCacheKey = (
  sessionID: string,
  suspendPartUpdates: boolean,
  suspendedPartUpdatesMessageID?: string,
): string => (
  `${sessionID}\u0000${suspendPartUpdates ? 1 : 0}\u0000${suspendedPartUpdatesMessageID ?? ""}`
)

const getSessionMessageRecordsCache = (store: StoreApi<DirectoryStore>): Map<string, SessionMessageRecordsSnapshot> => {
  let cache = sessionMessageRecordsCache.get(store)
  if (!cache) {
    cache = new Map()
    sessionMessageRecordsCache.set(store, cache)
  }
  return cache
}

const readCachedSessionMessageRecordsSnapshot = (
  store: StoreApi<DirectoryStore>,
  sessionID: string,
  suspendPartUpdates: boolean,
  suspendedPartUpdatesMessageID?: string,
): SessionMessageRecordsSnapshot | undefined => {
  const cache = sessionMessageRecordsCache.get(store)
  if (!cache) return undefined
  const key = getSessionMessageRecordsCacheKey(sessionID, suspendPartUpdates, suspendedPartUpdatesMessageID)
  const cached = cache.get(key)
  if (!cached) return undefined
  cache.delete(key)
  cache.set(key, cached)
  return cached
}

const rememberSessionMessageRecordsSnapshot = (
  store: StoreApi<DirectoryStore>,
  snapshot: SessionMessageRecordsSnapshot,
): void => {
  if (!snapshot.sessionID) return
  const cache = getSessionMessageRecordsCache(store)
  const key = getSessionMessageRecordsCacheKey(
    snapshot.sessionID,
    snapshot.suspendPartUpdates,
    snapshot.suspendedPartUpdatesMessageID,
  )
  const constrainedMaxMessages = isVSCodeRuntime()
    ? VSCODE_SESSION_MESSAGE_RECORDS_CACHE_MAX_MESSAGES
    : isMobileSurfaceRuntime()
      ? MOBILE_SESSION_MESSAGE_RECORDS_CACHE_MAX_MESSAGES
      : null
  if (constrainedMaxMessages !== null && snapshot.list.length > constrainedMaxMessages) {
    cache.delete(key)
    return
  }
  cache.delete(key)
  cache.set(key, snapshot)
  const max = isVSCodeRuntime()
    ? VSCODE_SESSION_MESSAGE_RECORDS_CACHE_MAX
    : isMobileSurfaceRuntime()
      ? MOBILE_SESSION_MESSAGE_RECORDS_CACHE_MAX
      : SESSION_MESSAGE_RECORDS_CACHE_MAX
  while (cache.size > max) {
    const oldest = cache.keys().next().value
    if (typeof oldest !== "string") break
    cache.delete(oldest)
  }
}

export function dropCachedSessionMessageRecordsSnapshots(
  store: StoreApi<DirectoryStore>,
  sessionIDs: Iterable<string>,
): void {
  const cache = sessionMessageRecordsCache.get(store)
  if (!cache) return
  for (const sessionID of sessionIDs) {
    if (!sessionID) continue
    const prefix = `${sessionID}\u0000`
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) {
        cache.delete(key)
      }
    }
  }
}

// Shell-mode bridge messages (single bash tool part parented to a synthetic
// shell-marker user message) are hidden from the timeline and rendered inside
// the user row, so they never go through the live streaming-tail path. Their
// part updates (output chunks, running→completed) must not be suspended, or
// the shell card freezes until the next full snapshot rebuild.
const USER_SHELL_MARKER = "The following tool was executed by the user"

/** Flat transcript + revert projection for session message records (batch 1A). */
export type SessionMessageRecordsSource = {
  sessionID: string
  /** Chronological source messages (repository order or store array). */
  messages: readonly Message[]
  parts: Readonly<Record<string, readonly Part[] | undefined>>
  /** session.revert.messageID from the directory session catalog (not transcript). */
  revertMessageID?: string
}

const isSuspendExemptShellBridge = (
  partsByMessageID: Readonly<Record<string, readonly Part[] | undefined>>,
  info: Message,
  parts: readonly Part[] | undefined,
): boolean => {
  if (!parts || parts.length !== 1) return false
  const part = parts[0] as { type?: unknown; tool?: unknown }
  if (part?.type !== "tool" || typeof part.tool !== "string" || part.tool.toLowerCase() !== "bash") return false
  const parentID = (info as { parentID?: unknown }).parentID
  if (typeof parentID !== "string" || parentID.length === 0) return false
  const parentParts = partsByMessageID[parentID]
  if (!parentParts) return false
  return parentParts.some((parentPart) => {
    if (parentPart?.type !== "text") return false
    if ((parentPart as { synthetic?: boolean }).synthetic !== true) return false
    const text = (parentPart as { text?: unknown }).text
    return typeof text === "string" && text.trim().startsWith(USER_SHELL_MARKER)
  })
}

/**
 * Whether a suspended snapshot must still take live parts.
 * Freezing is only for high-frequency text/reasoning growth on an identical
 * part-id set. New tools, removed parts, type changes, and any tool part
 * identity change must paint immediately — otherwise Activity tool rows stay
 * blank or stale until the stream ends.
 */
function shouldRefreshSuspendedParts(previousParts: Part[], liveParts: readonly Part[]): boolean {
  if (previousParts.length !== liveParts.length) return true
  for (let index = 0; index < liveParts.length; index += 1) {
    const previous = previousParts[index]
    const live = liveParts[index]
    if (!previous || !live) return true
    if (previous.id !== live.id || previous.type !== live.type) return true
    if (live.type === "tool" && previous !== live) return true
  }
  return false
}

const snapshotPartsMatchSource = (
  snapshot: SessionMessageRecordsSnapshot,
  source: SessionMessageRecordsSource,
): boolean => {
  for (const record of snapshot.list) {
    const liveParts = (source.parts[record.info.id] as Part[] | undefined) ?? EMPTY_PARTS
    if (snapshot.suspendPartUpdates) {
      const suspendedID = snapshot.suspendedPartUpdatesMessageID
      if (
        (!suspendedID || record.info.id === suspendedID)
        && !isSuspendExemptShellBridge(source.parts, record.info, liveParts)
        && !shouldRefreshSuspendedParts(record.parts, liveParts)
      ) {
        // Pure text/reasoning growth on the same part ids — keep frozen.
        continue
      }
    }
    // Mirror the merge buildSessionMessageRecordsSnapshot would apply. A frame
    // that only regresses an open assistant resolves back to the same array, so
    // the cached snapshot stays reusable instead of rebuilding every commit.
    if (mergePartsForDisplay(record.parts, liveParts, record.info) !== record.parts) {
      return false
    }
  }

  return true
}

const getReusableSessionMessageRecordsSnapshot = (
  store: StoreApi<DirectoryStore>,
  source: SessionMessageRecordsSource,
  suspendPartUpdates: boolean,
  suspendedPartUpdatesMessageID?: string,
): SessionMessageRecordsSnapshot | undefined => {
  const cached = readCachedSessionMessageRecordsSnapshot(
    store,
    source.sessionID,
    suspendPartUpdates,
    suspendedPartUpdatesMessageID,
  )
  if (!cached) return undefined
  if (
    cached.sourceMessages === source.messages
    && cached.revertMessageID === source.revertMessageID
    && cached.suspendPartUpdates === suspendPartUpdates
    && cached.suspendedPartUpdatesMessageID === suspendedPartUpdatesMessageID
    && snapshotPartsMatchSource(cached, source)
  ) {
    return cached
  }
  return undefined
}

function getVisibleMessagesForSource(
  source: SessionMessageRecordsSource,
  previous?: SessionMessageRecordsSnapshot,
): {
  sourceMessages: readonly Message[]
  visibleMessages: Message[]
  revertMessageID?: string
} {
  const sourceMessages = source.messages
  const revertMessageID = source.revertMessageID

  if (
    previous
    && previous.sourceMessages === sourceMessages
    && previous.revertMessageID === revertMessageID
  ) {
    return {
      sourceMessages,
      visibleMessages: previous.visibleMessages,
      revertMessageID,
    }
  }

  const asArray = sourceMessages as Message[]
  const visibleMessages = revertMessageID
    ? messagesVisibleWithRevert(asArray, revertMessageID)
    : (sourceMessages.length === 0 ? EMPTY_MESSAGES : asArray.slice())
  return {
    sourceMessages,
    visibleMessages,
    revertMessageID,
  }
}

/**
 * Build display records from a flat transcript projection + session.revert.
 * Production readers should pass repository messages/parts (Ticket 09 batch 1A).
 */
export function buildSessionMessageRecordsSnapshotFromSource(
  source: SessionMessageRecordsSource,
  previous?: SessionMessageRecordsSnapshot,
  suspendPartUpdates = false,
  suspendedPartUpdatesMessageID?: string,
): SessionMessageRecordsSnapshot {
  const sessionID = source.sessionID
  const { sourceMessages, visibleMessages, revertMessageID } = getVisibleMessagesForSource(source, previous)
  const nextById = new Map<string, SessionMessageRecord>()
  const nextList = visibleMessages.map((message) => {
    const previousRecord = previous?.byId.get(message.id)
    const liveParts = (source.parts[message.id] as Part[] | undefined) ?? EMPTY_PARTS
    const shouldSuspendParts = suspendPartUpdates
      && previousRecord
      && (!suspendedPartUpdatesMessageID || message.id === suspendedPartUpdatesMessageID)
      && !isSuspendExemptShellBridge(source.parts, message, liveParts)
      && !shouldRefreshSuspendedParts(previousRecord.parts, liveParts)
    // Suspension is only a text-growth optimization. Structural stability is
    // owned by mergePartsForDisplay: while an assistant turn is open, a store
    // frame that drops rows the UI already painted is unioned back, and the
    // hold releases as soon as the message settles.
    const parts = shouldSuspendParts
      ? previousRecord.parts
      : mergePartsForDisplay(previousRecord?.parts, liveParts, message)

    const nextRecord = previousRecord && previousRecord.info === message && previousRecord.parts === parts
      ? previousRecord
      : { info: message, parts }

    nextById.set(message.id, nextRecord)
    return nextRecord
  })

  const unchanged = Boolean(previous)
    && previous?.visibleMessages === visibleMessages
    && previous.suspendPartUpdates === suspendPartUpdates
    && previous.suspendedPartUpdatesMessageID === suspendedPartUpdatesMessageID
    && previous.list.length === nextList.length
    && previous.list.every((record, index) => record === nextList[index])

  if (unchanged && previous) {
    return previous
  }

  return {
    sessionID,
    sourceMessages: sourceMessages as Message[],
    visibleMessages,
    revertMessageID,
    suspendPartUpdates,
    suspendedPartUpdatesMessageID,
    list: nextList,
    byId: nextById,
  }
}

/**
 * Pure test compatibility surface for callers that still hold MaterializedState.
 * Not a production read path — production UI uses repository projections via
 * useSessionMessageRecords / buildSessionMessageRecordsSnapshotFromSource.
 */
export function buildSessionMessageRecordsSnapshot(
  state: {
    session: State["session"]
    message: Record<string, Message[]>
    part: Record<string, Part[]>
  },
  sessionID: string,
  previous?: SessionMessageRecordsSnapshot,
  suspendPartUpdates = false,
  suspendedPartUpdatesMessageID?: string,
): SessionMessageRecordsSnapshot {
  const session = state.session.find((candidate) => candidate.id === sessionID)
  const revertMessageID = (session as { revert?: { messageID?: string } } | undefined)?.revert?.messageID
  return buildSessionMessageRecordsSnapshotFromSource(
    {
      sessionID,
      messages: state.message[sessionID] ?? EMPTY_MESSAGES,
      parts: state.part,
      revertMessageID,
    },
    previous,
    suspendPartUpdates,
    suspendedPartUpdatesMessageID,
  )
}

export function useSessionMessageCount(sessionID: string, directory?: string): number {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  return useTranscriptMessageCount(sessionID, targetDirectory, store)
}

/**
 * Pagination projection for a session (Ticket 02).
 * Prefer this over reading `session_history_boundary` from the child store.
 */
export function useSessionTranscriptPagination(sessionID: string, directory?: string) {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  return useTranscriptPagination(sessionID, targetDirectory, store)
}

/**
 * Read-only transcript hydration phase (Ticket 05).
 * UI gates skeleton / input on `p0Satisfied`; it must not advance `phase`.
 */
export function useSessionTranscriptHydration(sessionID: string, directory?: string) {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  return useTranscriptHydrationState(sessionID, targetDirectory, store)
}

export function useSessionTextMessages(sessionID: string, directory?: string): SessionTextMessage[] {
  const records = useSessionMessageRecords(sessionID, directory)

  return useMemo(
    () => records.map((record) => ({
      id: record.info.id,
      role: typeof record.info.role === "string" ? record.info.role : null,
      text: getConcatenatedTextFromParts(record.parts),
    })),
    [records],
  )
}

export function useUserMessageHistory(sessionID: string, directory?: string): string[] {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  const snapshotRef = useRef<UserMessageHistorySnapshot>(EMPTY_USER_MESSAGE_HISTORY_SNAPSHOT)

  // Ticket 09 batch 1B: transcript from repository; session.revert from catalog.
  const getSnapshot = useMemo(() => {
    let previousData: TranscriptData | undefined
    let previousSessions: State['session'] | undefined
    let revertMessageID: string | undefined
    let previousRevertMessageID: string | undefined
    let previousBindingRevision: number | undefined
    return () => {
      const bindingRevision = getTranscriptRepositoryBindingRevision()
      if (!sessionID) {
        snapshotRef.current = EMPTY_USER_MESSAGE_HISTORY_SNAPSHOT
        return EMPTY_USER_MESSAGE_HISTORY_SNAPSHOT.history
      }
      const repository = getTranscriptRepository()
        ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
      const data = repository.getTranscript(transcriptScope(targetDirectory, sessionID))
      const state = store.getState()
      if (previousSessions !== state.session) {
        previousSessions = state.session
        const session = state.session.find((candidate) => candidate.id === sessionID)
        revertMessageID = (session as { revert?: { messageID?: string } } | undefined)?.revert?.messageID
      }
      if (previousData === data && previousRevertMessageID === revertMessageID && previousBindingRevision === bindingRevision) {
        return snapshotRef.current.history
      }
      const next = buildUserMessageHistorySnapshotFromSource(
        {
          sessionID,
          messages: messagesFromTranscriptData(data),
          parts: data.partsByMessageID,
          revertMessageID,
        },
        snapshotRef.current,
      )
      snapshotRef.current = next
      previousData = data
      previousRevertMessageID = revertMessageID
      previousBindingRevision = bindingRevision
      return next.history
    }
  }, [sessionID, store, targetDirectory])

  const subscribe = useMemo(() => (notify: () => void) => {
    if (!sessionID) return () => undefined
    let repoUnsub = (() => {
      const repository = getTranscriptRepository()
        ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
      return repository.subscribe(transcriptScope(targetDirectory, sessionID), () => {
        notify()
      })
    })()
    const unsubBinding = subscribeTranscriptRepositoryBinding(() => {
      repoUnsub()
      const repository = getTranscriptRepository()
        ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
      repoUnsub = repository.subscribe(transcriptScope(targetDirectory, sessionID), () => {
        notify()
      })
      notify()
    })
    const unsubStore = store.subscribe((state, previous) => {
      if (state.session !== previous.session) notify()
    })
    return () => {
      unsubBinding()
      repoUnsub()
      unsubStore()
    }
  }, [sessionID, store, targetDirectory])

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Get messages for a session in the old {info, parts}[] format.
 * Uses visible messages (filtered by revert state).
 *
 * Ticket 09 batch 1A: message/part data comes from TranscriptRepository;
 * session.revert still comes from the directory session catalog.
 */
type SessionMessageRecordsFrozenScope = {
  sessionID: string
  directory: string
  store: StoreApi<DirectoryStore>
  bindingRevision: number
  transportIdentity: string
  generation: number
}

type SessionMessageRecordsFrozenSnapshot = {
  scope: SessionMessageRecordsFrozenScope
  list: SessionMessageRecord[]
}

const captureSessionMessageRecordsFrozenScope = (
  sessionID: string,
  directory: string,
  store: StoreApi<DirectoryStore>,
): SessionMessageRecordsFrozenScope => ({
  sessionID,
  directory,
  store,
  bindingRevision: getTranscriptRepositoryBindingRevision(),
  transportIdentity: getRuntimeTransportIdentity(),
  generation: getRuntimeGeneration(),
})

const sessionMessageRecordsFrozenScopesEqual = (
  left: SessionMessageRecordsFrozenScope,
  right: SessionMessageRecordsFrozenScope,
): boolean => (
  left.sessionID === right.sessionID
  && left.directory === right.directory
  && left.store === right.store
  && left.bindingRevision === right.bindingRevision
  && left.transportIdentity === right.transportIdentity
  && left.generation === right.generation
)

export function useSessionMessageRecords(
  sessionID: string,
  directory?: string,
  options?: {
    suspendPartUpdates?: boolean
    suspendPartUpdatesForMessageId?: string | null
    /**
     * When false, hold a scope-stamped painted list and unsubscribe from live
     * transcript content. Same-scope frozen reads never re-hit live authority
     * (that historical bug left a silent body under an animating status line).
     * Scope changes (session/directory/store/binding/runtime) drop the old
     * snapshot and seed once for the new scope. Resume rebinds live authority.
     */
    enabled?: boolean
  },
) {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  const enabled = options?.enabled ?? true
  const snapshotRef = useRef<SessionMessageRecordsSnapshot>({
    sessionID,
    sourceMessages: EMPTY_MESSAGES,
    visibleMessages: EMPTY_MESSAGES,
    revertMessageID: undefined,
    suspendPartUpdates: Boolean(options?.suspendPartUpdates),
    suspendedPartUpdatesMessageID: options?.suspendPartUpdatesForMessageId ?? undefined,
    list: [],
    byId: new Map(),
  })
  // Scope-stamped painted list for `enabled=false`. Distinct from snapshotRef so
  // a frozen underlay cannot rebuild from live getTranscript on the same scope.
  const frozenSnapshotRef = useRef<SessionMessageRecordsFrozenSnapshot | null>(null)

  const readLiveList = useMemo(
    () => (): SessionMessageRecord[] => {
      if (!sessionID) return EMPTY_SESSION_MESSAGE_RECORDS

      const repository = getTranscriptRepository()
        ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
      const data = repository.getTranscript(transcriptScope(targetDirectory, sessionID))
      const suspendPartUpdates = Boolean(options?.suspendPartUpdates)
      const suspendedPartUpdatesMessageID = options?.suspendPartUpdatesForMessageId ?? undefined
      // Prefer current-session snapshot sourceMessages so consecutive getSnapshot
      // reads (React tearing check) reuse the same Message[] when transcript refs
      // are unchanged — avoids Maximum update depth from list identity churn.
      const previousForMessages = snapshotRef.current.sessionID === sessionID
        ? snapshotRef.current.sourceMessages
        : readCachedSessionMessageRecordsSnapshot(
          store,
          sessionID,
          suspendPartUpdates,
          suspendedPartUpdatesMessageID,
        )?.sourceMessages
      const messages = messagesFromTranscriptData(data, previousForMessages)
      const state = store.getState()
      const session = state.session.find((candidate) => candidate.id === sessionID)
      const revertMessageID = (session as { revert?: { messageID?: string } } | undefined)?.revert?.messageID
      const source: SessionMessageRecordsSource = {
        sessionID,
        messages,
        parts: data.partsByMessageID,
        revertMessageID,
      }

      const reusableSnapshot = getReusableSessionMessageRecordsSnapshot(
        store,
        source,
        suspendPartUpdates,
        suspendedPartUpdatesMessageID,
      )
      if (reusableSnapshot) {
        snapshotRef.current = reusableSnapshot
        return reusableSnapshot.list
      }

      const previousSnapshot = snapshotRef.current.sessionID === sessionID
        ? snapshotRef.current
        : readCachedSessionMessageRecordsSnapshot(store, sessionID, suspendPartUpdates, suspendedPartUpdatesMessageID)

      const nextSnapshot = buildSessionMessageRecordsSnapshotFromSource(
        source,
        previousSnapshot,
        suspendPartUpdates,
        suspendedPartUpdatesMessageID,
      )
      snapshotRef.current = nextSnapshot
      rememberSessionMessageRecordsSnapshot(store, nextSnapshot)
      return nextSnapshot.list
    },
    [
      options?.suspendPartUpdates,
      options?.suspendPartUpdatesForMessageId,
      sessionID,
      store,
      targetDirectory,
    ],
  )

  const getSnapshot = useMemo(
    () => () => {
      // Binding + runtime identity participate in the frozen scope stamp so a
      // store→Query swap or runtime switch re-seeds without a parent re-render.
      const scope = captureSessionMessageRecordsFrozenScope(sessionID, targetDirectory, store)

      if (!sessionID) {
        frozenSnapshotRef.current = {
          scope,
          list: EMPTY_SESSION_MESSAGE_RECORDS,
        }
        return EMPTY_SESSION_MESSAGE_RECORDS
      }

      // Same-scope freeze: return the stamped list only — never live authority.
      if (!enabled) {
        const frozen = frozenSnapshotRef.current
        if (frozen && sessionMessageRecordsFrozenScopesEqual(frozen.scope, scope)) {
          return frozen.list
        }
        // Scope changed (or first inactive seed): drop the old snapshot and seed
        // this scope once so disabled empty→real session and runtime swaps work.
      }

      const list = readLiveList()
      frozenSnapshotRef.current = { scope, list }
      return list
    },
    [enabled, readLiveList, sessionID, store, targetDirectory],
  )

  // Active: full transcript + catalog + binding. Frozen: only narrow binding /
  // runtime identity lifecycle notifies so scope stamps can refresh without
  // re-subscribing to high-frequency transcript content.
  const subscribe = useMemo(
    () => (notify: () => void) => {
      if (!sessionID) return () => undefined

      if (!enabled) {
        const unsubBinding = subscribeTranscriptRepositoryBinding(() => {
          notify()
        })
        const unsubRuntime = subscribeRuntimeEndpointChanged(() => {
          notify()
        })
        return () => {
          unsubBinding()
          unsubRuntime()
        }
      }

      // Observe-path ensure for reconnect-stale inactive sessions (batch 1A).
      // Resume cancels prior gate via reset on binding swap; fresh schedule only
      // while actively subscribed so frozen surfaces do not kick ensure work.
      scheduleEnsureTranscriptOnObserve(targetDirectory, sessionID)
      let repoUnsub = (() => {
        const repository = getTranscriptRepository()
          ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
        return repository.subscribe(transcriptScope(targetDirectory, sessionID), () => {
          notify()
        })
      })()
      const unsubBinding = subscribeTranscriptRepositoryBinding(() => {
        repoUnsub()
        const repository = getTranscriptRepository()
          ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
        repoUnsub = repository.subscribe(transcriptScope(targetDirectory, sessionID), () => {
          notify()
        })
        resetObserveEnsureGate(targetDirectory, sessionID)
        scheduleEnsureTranscriptOnObserve(targetDirectory, sessionID)
        notify()
      })
      const unsubRuntime = subscribeRuntimeEndpointChanged(() => {
        notify()
      })
      // Store subscription covers session.revert metadata (catalog, not transcript).
      const unsubStore = store.subscribe(() => {
        notify()
      })
      return () => {
        unsubBinding()
        unsubRuntime()
        repoUnsub()
        unsubStore()
      }
    },
    [enabled, sessionID, store, targetDirectory],
  )

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Latest usable `todowrite` list for a session, or undefined when none is
 * loaded. Unlike `useSessionMessageRecords`, the snapshot keeps its reference
 * across streaming text deltas, so subscribers re-render only when the todo
 * list itself changes. Running calls count so `in_progress` is visible while
 * the step is still working.
 */
export function useSessionLatestTodos(sessionID: string, directory?: string): Todo[] | undefined {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)

  const getSnapshot = useMemo(
    () => () => {
      if (!sessionID) return undefined
      const repository = getTranscriptRepository()
        ?? resolveTranscriptRepositoryForStore(targetDirectory, store)
      const data = repository.getTranscript(transcriptScope(targetDirectory, sessionID))
      const session = store.getState().session.find((candidate) => candidate.id === sessionID)
      const revertMessageID = (session as { revert?: { messageID?: string } } | undefined)?.revert?.messageID
      return projectLatestTodosFromTranscript(data, revertMessageID)
    },
    [sessionID, store, targetDirectory],
  )

  const subscribe = useMemo(
    () => (notify: () => void) => {
      if (!sessionID) return () => undefined
      const subscribeRepository = () => (
        (getTranscriptRepository() ?? resolveTranscriptRepositoryForStore(targetDirectory, store))
          .subscribe(transcriptScope(targetDirectory, sessionID), notify)
      )
      let repoUnsub = subscribeRepository()
      const unsubBinding = subscribeTranscriptRepositoryBinding(() => {
        repoUnsub()
        repoUnsub = subscribeRepository()
        notify()
      })
      const unsubStore = store.subscribe(notify)
      return () => {
        unsubBinding()
        repoUnsub()
        unsubStore()
      }
    },
    [sessionID, store, targetDirectory],
  )

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Ensures a session's transcript is loaded via Query repository.
 * If the session exists in the catalog but is not yet renderable in the
 * repository projection, triggers ensureInitial / materialize.
 *
 * This covers the case where a user navigates to an old parent session
 * whose child session messages were never loaded — bootstrap only loads
 * session metadata, not messages.
 */

// Module-level in-flight tracking for useEnsureSessionMessages.
// Prevents redundant parallel fetches when multiple component instances
// (e.g. multiple ToolParts) request the same session's messages.
const _ensureMessagesLoading = new Set<string>()

export function useEnsureSessionMessages(sessionID: string, directory?: string) {
  const syncDirectory = useSyncDirectory()
  const resolvedDirectory = directory ?? syncDirectory
  const store = useDirectoryStore(resolvedDirectory)
  const requestGenerationRef = React.useRef(0)

  React.useEffect(() => {
    if (!sessionID) return

    const repository = getTranscriptRepository()
      ?? resolveTranscriptRepositoryForStore(resolvedDirectory, store)
    const scope = transcriptScope(resolvedDirectory, sessionID)
    const data = repository.getTranscript(scope)
    const resolved = repository.hasSession?.(scope)
    const status = materializationStatusFromTranscriptData(data, {
      resolved: resolved === true ? true : undefined,
    })
    // Already loaded into a renderable repository projection — nothing to do.
    if (status.renderable) {
      seedSessionTodosFromHydratedTranscript({
        directory: resolvedDirectory,
        sessionID,
        store,
      })
      return
    }
    // Session doesn't exist in catalog — nothing to load
    const state = store.getState()
    if (!state.session.some((s) => s.id === sessionID)) return

    const loadingKey = `${resolvedDirectory}:${sessionID}`
    // Already loading this session for this directory
    if (_ensureMessagesLoading.has(loadingKey)) return

    const generation = ++requestGenerationRef.current
    const isStale = () => generation !== requestGenerationRef.current

    _ensureMessagesLoading.add(loadingKey)

    void (async () => {
      try {
        // Prefer Query ensure when bound; fall back to materialize for store-only tests.
        if (getTranscriptRepository()) {
          try {
            await ensureTranscriptInitial(resolvedDirectory, sessionID)
            if (isStale()) return
            seedSessionTodosFromHydratedTranscript({
              directory: resolvedDirectory,
              sessionID,
              store,
              isStale,
            })
          } catch {
            if (isStale()) return
            await materializeSessionFromServer(resolvedDirectory, sessionID, store, {
              reason: "ensure-session-messages",
              isStale,
            })
          }
        } else {
          await materializeSessionFromServer(resolvedDirectory, sessionID, store, {
            reason: "ensure-session-messages",
            isStale,
          })
        }
      } catch {
        // Transient failure — next navigation or reconnect will retry
      } finally {
        _ensureMessagesLoading.delete(loadingKey)
      }
    })()
  }, [sessionID, store, resolvedDirectory])
}

/** Subscribe to session materialization status via TranscriptRepository. */
export function useSessionMaterializationStatus(
  sessionID: string,
  directory?: string,
): { hasMessages: boolean; renderable: boolean; missingPartMessageIDs: string[] } {
  const system = useSyncSystem()
  const targetDirectory = directory ?? system.directory
  const store = useDirectoryStore(targetDirectory)
  return useTranscriptMaterializationStatus(sessionID, targetDirectory, store)
}

const EMPTY_MESSAGES: Message[] = []
const EMPTY_PARTS: Part[] = []
const EMPTY_PERMISSION_REQUESTS: PermissionRequest[] = []
const EMPTY_QUESTION_REQUESTS: QuestionRequest[] = []
