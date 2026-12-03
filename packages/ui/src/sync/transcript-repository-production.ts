/**
 * Production Query transcript stack (Ticket 09 atomic cutover).
 *
 * One shared active registry, cache budget, Query repository, and reconnect
 * compensation controller per SyncProvider lifecycle.
 */

import type { Message, Part } from '@/lib/opencode/v2-types'

import type { QueryClient } from "@tanstack/react-query"

import { queryClient as defaultQueryClient } from "@/lib/queryRuntime"
import {
  getRuntimeGeneration,
  getRuntimeKey,
  getRuntimeTransportIdentity,
} from "@/lib/runtime-switch"
import { opencodeClient } from "@/lib/opencode/client"
import type { HostRuntimeEntry } from "@/lib/remote-projects/registry"
import { locationSessionKey } from "@/lib/remote-projects/location"
import { antigravitySessionOptions, getAntigravityScope } from "@/lib/antigravity/api"
import { isAntigravitySessionId } from "@/lib/antigravity/identity"
import { projectAntigravityTranscript } from "@/lib/antigravity/transcript"

import {
  createTranscriptActiveScopeRegistry,
  createTranscriptQueryCacheBudget,
} from "./session-transcript-query-cache"
import { createTranscriptReconnectCompensationController } from "./session-transcript-reconnect-compensation"
import { resyncDirectorySessionStatuses } from "./session-status-reconciliation"
import {
  createQueryTranscriptRepository,
  type QueryTranscriptRepository,
} from "./transcript-repository-query-adapter"
import {
  bindTranscriptRepositoryInstance,
  requireTranscriptRepository,
  transcriptScope,
  unbindTranscriptRepository,
} from "./transcript-repository-runtime"
import {
  registerTranscriptReconnectCompensationController,
} from "./transcript-reconnect-compensation-runtime"
import {
  fetchSessionProjectionPage,
  isAuthoredUserTurnRecord,
  normalizeSessionProjectionMessage,
} from "./session-projection-api"
import { rememberCompactionBarrierFromRecords, useSessionCompactionBarrierStore } from "./session-compaction-api"
import {
  fetchExactSessionMessageRecord,
  findMissingAssistantParentUserIDs,
  recoverAssistantTailBoundary,
} from "./transcript-parent-recovery"
import { stripMessageDiffSnapshots } from "./sanitize"
import type { SessionMessagePagePurpose } from "./session-merge-strategy"
import type { TranscriptTransportPage } from "./transcript-repository"
import { getInitialSessionTurnLimit, getHistorySessionTurnLimit } from "./session-message-policy"
import type { ChildStoreManager } from "./child-store"
import type { TranscriptDurableStore } from "./transcript-durable-store"
import { createRuntimeTranscriptDurableStore } from "./transcript-durable-store-runtime"
import { raceWithSessionTurnPageTimeout, SESSION_TURN_PAGE_TIMEOUT_MS } from "./session-turn-page-api"

function normalizeParts(parts: Part[]): Part[] {
  return parts.filter((part) => !!part?.id)
}

/**
 * Extra projection pages an unanchored first page may walk back. With the
 * 20-message page this bounds the scan at 100 messages (Host scan default).
 */
export const INITIAL_ANCHOR_SCAN_EXTRA_PAGES = 4

/**
 * OpenCode 2 stores each assistant step as its own message, so one long turn
 * (typical for subagents) can fill the whole first page without its authored
 * user row. The transcript renders turns from that anchor, so walk older
 * projection pages until one appears, history ends, or the bound is reached.
 */
export async function extendInitialPageToAuthoredUserTurn(
  page: TranscriptTransportPage,
  input: { sessionID: string; directory: string; signal: AbortSignal; scope?: HostRuntimeEntry },
): Promise<TranscriptTransportPage> {
  let current = page
  for (
    let scanned = 0;
    scanned < INITIAL_ANCHOR_SCAN_EXTRA_PAGES && current.turnCount === 0 && current.cursor && !current.complete;
    scanned += 1
  ) {
    const older = await fetchSessionProjectionPage({
      scope: input.scope,
      sessionID: input.sessionID,
      directory: input.directory,
      cursor: current.cursor,
      signal: input.signal,
    })
    const known = new Set(current.records.map((record) => record.info.id))
    const records = [
      ...older.records.filter((record) => !known.has(record.info.id)),
      ...current.records,
    ]
    current = {
      ...current,
      records,
      coverageMessageIDs: [
        ...(older.coverageMessageIDs ?? older.records.map((record) => record.info.id)),
        ...(current.coverageMessageIDs ?? current.records.map((record) => record.info.id)),
      ],
      cursor: older.cursor,
      complete: older.complete,
      turnCount: records.filter((entry) => isAuthoredUserTurnRecord(entry.info, entry.parts)).length,
    }
  }
  return current
}

/**
 * Production HTTP fetcher for transcript InfiniteQuery / tail tasks.
 * Uses Host turn-page + assistant parent recovery; strips message diffs.
 */
export async function fetchProductionTranscriptTransportPage(input: {
  scope?: HostRuntimeEntry
  directory: string
  sessionID: string
  limit: number
  pageSize?: number
  before?: string
  signal: AbortSignal
  purpose?: SessionMessagePagePurpose
}): Promise<TranscriptTransportPage> {
  if (!input.scope && isAntigravitySessionId(input.sessionID)) {
    input.signal.throwIfAborted()
    const scope = getAntigravityScope()
    const cursor = input.before === undefined ? undefined : Number(input.before)
    const snapshot = await defaultQueryClient.fetchQuery(antigravitySessionOptions(scope, input.sessionID, cursor))
    input.signal.throwIfAborted()
    return projectAntigravityTranscript(snapshot)
  }
  const controller = new AbortController()
  const abort = () => controller.abort(input.signal.reason)
  if (input.signal.aborted) abort()
  else input.signal.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => controller.abort(), SESSION_TURN_PAGE_TIMEOUT_MS)
  try {
    return await raceWithSessionTurnPageTimeout(
      fetchProductionTranscriptPageInternal({ ...input, signal: controller.signal }),
    )
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener("abort", abort)
    controller.abort()
  }
}

async function fetchProductionTranscriptPageInternal(
  input: Parameters<typeof fetchProductionTranscriptTransportPage>[0],
): Promise<TranscriptTransportPage> {
  const barrierSnapshot = useSessionCompactionBarrierStore.getState()
  const runtimeGeneration = getRuntimeGeneration()
  const rawPurpose = input.before ? "prepend" : (input.purpose ?? "initial")
  const purpose: "initial" | "prepend" | "recovery" | "materialize" =
    rawPurpose === "prepend"
    || rawPurpose === "recovery"
    || rawPurpose === "materialize"
      ? rawPurpose
      : "initial"
  void purpose

  // Ticket 09 batch 2: no nested retry() — Query classifier owns retries;
  // pass abort signal through to Host for cancellation fidelity.
  const projection = await fetchSessionProjectionPage({
    scope: input.scope,
    sessionID: input.sessionID,
    directory: input.directory,
    limit: input.pageSize,
    ...(input.before ? { cursor: input.before } : {}),
    signal: input.signal,
  })
  input.signal.throwIfAborted()
  const page = input.before
    ? projection
    : await extendInitialPageToAuthoredUserTurn(projection, input)

  let records = page.records.map((record) => ({
    info: stripMessageDiffSnapshots(record.info),
    parts: normalizeParts((record.parts ?? []) as Part[]),
  }))

  // Incomplete tails may omit parent user rows; recover by exact message ID.
  if (!input.before && !page.complete) {
    const missing = findMissingAssistantParentUserIDs(records)
    if (missing.length > 0) {
      const scopedClient = input.scope?.sdk() ?? opencodeClient.getScopedSdkClient(input.directory)
      const recovered = await recoverAssistantTailBoundary({
        records,
        complete: page.complete,
        requestMessage: async (messageID) => {
          const record = await fetchExactSessionMessageRecord({
            transport: input.scope ? JSON.stringify(input.scope.queryScope) : getRuntimeTransportIdentity(),
            generation: getRuntimeGeneration(),
            directory: input.directory,
            sessionID: input.sessionID,
            messageID,
            request: async () => {
              const raw = await scopedClient.session.message({
                sessionID: input.sessionID,
                messageID,
              })
              const data = normalizeSessionProjectionMessage(input.sessionID, raw)
              if (!data?.info?.id) throw new Error("session.message failed: empty response")
              return {
                info: stripMessageDiffSnapshots(data.info),
                parts: normalizeParts(data.parts ?? []),
              }
            },
          })
          return {
            info: record.info,
            parts: normalizeParts(record.parts ?? []),
          }
        },
      })
      records = recovered.records.map((record) => ({
        info: record.info,
        parts: normalizeParts((record.parts ?? []) as Part[]),
      }))
    }
  }

  input.signal.throwIfAborted()
  if (!input.before
    && getRuntimeGeneration() === runtimeGeneration
    && useSessionCompactionBarrierStore.getState() === barrierSnapshot) {
    rememberCompactionBarrierFromRecords(input.scope ? locationSessionKey(input.scope.location, input.sessionID) : input.sessionID, records)
  }

  return {
    records,
    coverageMessageIDs: page.coverageMessageIDs ?? page.records.map((record) => record.info.id),
    cursor: page.cursor ?? undefined,
    complete: page.complete,
    turnCount: page.turnCount,
    requestedTurnLimit: input.limit,
  }
}

export type ProductionTranscriptStack = {
  repository: QueryTranscriptRepository
  destroy: () => void
}

export type MountProductionTranscriptStackInput = {
  client?: QueryClient
  childStores: ChildStoreManager
  getViewedSession?: () => { directory: string; sessionID: string } | null
  getViewedSessions?: () => readonly { directory: string; sessionID: string }[]
  /**
   * Optional settled-transcript cache. Omitted mounts the production runtime
   * adapter (Electron local HTTP/SQLite, otherwise IndexedDB). Injected stores
   * win so tests can stay in-memory.
   */
  durableStore?: TranscriptDurableStore
}

/**
 * Create and bind the production Query transcript stack.
 * Cleanup: cancel compensation → unregister controller → destroy repo → unbind.
 */
export function mountProductionTranscriptStack(
  input: MountProductionTranscriptStackInput,
): ProductionTranscriptStack {
  const client = input.client ?? defaultQueryClient
  const activeRegistry = createTranscriptActiveScopeRegistry()
  const cacheBudget = createTranscriptQueryCacheBudget({
    client,
    activeRegistry,
  })

  const repository = createQueryTranscriptRepository({
    client,
    cacheBudget,
    activeRegistry,
    // Live probes — never pin creation-time transport/generation.
    probe: {
      getTransport: getRuntimeTransportIdentity,
      getGeneration: getRuntimeGeneration,
    },
    fetcher: (args) =>
      fetchProductionTranscriptTransportPage({
        directory: args.directory,
        sessionID: args.sessionID,
        limit: args.limit,
        pageSize: args.pageSize,
        before: args.before,
        signal: args.signal,
      }),
    initialLimit: getInitialSessionTurnLimit(),
    historyLimit: getHistorySessionTurnLimit(),
    durableStore: input.durableStore ?? createRuntimeTranscriptDurableStore(),
    // Durable rows follow the stable runtime instance so settled bodies survive
    // app restarts and LAN⇄relay swaps (transport/generation are per process).
    durablePartition: getRuntimeKey,
  })

  const compensation = createTranscriptReconnectCompensationController({
    client,
    repository: repository as import("./session-transcript-reconnect-compensation").QueryTranscriptCompensationRepository,
    listDirectories: () => Array.from(input.childStores.children.keys()),
    getBusyOrRetrySessionIDs: (directory) => {
      const store = input.childStores.getChild(directory)
      if (!store) return []
      const status = store.getState().session_status ?? {}
      const ids: string[] = []
      for (const [sessionID, entry] of Object.entries(status)) {
        if (entry && (entry.type === "busy" || entry.type === "retry")) {
          ids.push(sessionID)
        }
      }
      return ids
    },
    getViewedSession: () => input.getViewedSession?.() ?? null,
    getViewedSessions: input.getViewedSessions
      ? () => input.getViewedSessions!()
      : undefined,
    cacheBudget,
    probe: {
      getTransport: getRuntimeTransportIdentity,
      getGeneration: getRuntimeGeneration,
    },
    confirmSessionStatus: async (ref, hint) => {
      const store = input.childStores.getChild(ref.directory)
      if (!store) return
      const current = store.getState().session_status?.[ref.sessionID]
      // Only confirm when there is something to fix: an open turn tail that must
      // not be downgraded to idle, or a stale busy/retry entry that should
      // converge. Idle-with-closed-tail needs no extra fetch churn.
      if (!hint.tailOpen && current?.type !== "busy" && current?.type !== "retry") return
      await resyncDirectorySessionStatuses(
        ref.directory,
        store,
        [ref.sessionID],
        hint.tailOpen ? { tailOpenSessionIds: new Set([ref.sessionID]) } : {},
      )
    },
  })

  bindTranscriptRepositoryInstance(repository)
  registerTranscriptReconnectCompensationController(compensation)

  return {
    repository,
    destroy: () => {
      // Drop Query observers and compensation only. The durable cache is the
      // user's continuity store and must survive SyncProvider remounts.
      compensation.cancelAll("dispose")
      registerTranscriptReconnectCompensationController(null)
      repository.destroy()
      unbindTranscriptRepository()
    },
  }
}

/** Apply HTTP transport page to the production Query repository. */
export function applyProductionHttpPage(input: {
  directory: string
  sessionID: string
  purpose: SessionMessagePagePurpose
  page: TranscriptTransportPage
  capturedLiveRevision?: number
  liveRevision?: number
  skipPartTypes?: ReadonlySet<string>
  optimistic?: readonly { message: Message; parts: Part[] }[]
}) {
  return requireTranscriptRepository().apply(
    transcriptScope(input.directory, input.sessionID),
    {
      type: "http-page",
      purpose: input.purpose,
      page: input.page,
      capturedLiveRevision: input.capturedLiveRevision,
      liveRevision: input.liveRevision,
      skipPartTypes: input.skipPartTypes,
      optimistic: input.optimistic,
    },
  )
}
