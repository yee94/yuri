import '@/lib/brand-storage-bootstrap';
/**
 * Session UI Store — ephemeral UI state only.
 *
 * Domain data (sessions, messages, parts, permissions, questions, status)
 * lives in sync child stores. This store owns ONLY transient UI concerns:
 * current selection, draft state, viewport anchors, model/agent preferences,
 * voice state, abort prompts, attached files, worktree metadata.
 *
 * Session↔worktree attachments are the authoritative exception: they live in
 * session-worktree-store (shared sync), and session-ui-store routes through it.
 *
 * SDK-calling actions that need domain data read it from sync-refs.
 */

import { create } from "zustand"
import { movedSessionDirectory } from './session-location-authority'
import type { Session, Part, Message, TextPart } from '@/lib/opencode/v2-types'

import type { AttachedFile, SessionContextUsage, SessionWorktreeAttachment } from "@/stores/types/sessionTypes"
import type { WorktreeMetadata } from "@/types/worktree"
import { resolveAgentSendIdentity } from "@/lib/opencode/agent-identity"
import { opencodeClient } from "@/lib/opencode/client"
import { isVSCodeRuntime } from "@/lib/desktop"
import { resolveSendSelection } from "@/sync/session-send-selection"
export { resolveSendSelection } from "@/sync/session-send-selection"
import { runtimeFetch, setRuntimeInteractiveSessionRequestId } from "@/lib/runtime-fetch"
import { useConfigStore } from "@/stores/useConfigStore"
import { useProjectsStore } from "@/stores/useProjectsStore"
import { useGlobalSessionsStore, resolveGlobalSessionDirectory } from "@/stores/useGlobalSessionsStore"
import { isVisibleGlobalSession } from "@/stores/globalSessions"
import { useDirectoryStore } from "@/stores/useDirectoryStore"
import { useSessionFoldersStore } from "@/stores/useSessionFoldersStore"
import { commandQueryOptions, readCommandsSnapshot } from "@/queries/commandQueries"
import { queryClient } from "@/lib/queryRuntime"
import { installedSkillsQueryOptions, readInstalledSkillsSnapshot } from "@/queries/installedSkillsQueries"
import { unsettleSessionOnSend } from "@/queries/sessionIndexSettleQueries"
import { getDeferredSafeStorage } from "@/stores/utils/safeStorage"
import { markPendingUserSendAnimation } from "@/lib/userSendAnimation"
import { normalizePath } from "@/lib/pathNormalization"
import { waitForPendingDraftWorktreeRequest } from "@/lib/worktrees/pendingDraftWorktree"
import { waitForWorktreeBootstrap } from "@/lib/worktrees/worktreeBootstrap"
import { getWorktreeSetupWaitEnabled } from "@/lib/yuriConfig"
import { resolveProjectForSessionDirectory } from "@/lib/projectResolution"
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore'
import { scopeProjectWorktrees } from "@/lib/worktrees/projectWorktreeScope"
import { buildSessionWorktreeMetadataPatch } from "@/lib/worktrees/sessionWorktreeMetadata"
import type { ProjectEntry } from "@/lib/api/types"
import { buildWorkspacePromptContext, getWorkspacePaths, isBlankWorkspace, isMultiPathWorkspace, isWorkspaceId, readSessionWorkspaceId } from "@/lib/workspacePaths"
import { validateWorktreeDirectory } from "@/lib/gitApi"
import { useWorktreeOrderStore } from "@/stores/useWorktreeOrderStore"
import { createUuid } from "@/lib/uuid"
import { ascendingId } from "./message-id"
import { buildSessionContextUsage, scanContextTokenBaseline } from "./context-token-baseline"
import { getRegisteredRuntimeAPIs } from "@/contexts/runtimeAPIRegistry"
import type { ConversationCreateWithPromptResult, ConversationCreateWithPromptInput } from "@/lib/api/types"
import type { I18nKey } from "@/lib/i18n/messages/en"
import {
  getSyncSessions,
  getAllSyncSessions,
  getSyncMessages,
  getSyncParts,
  getDirectoryState,
} from "./sync-refs"
import { registerSessionDirectory } from "./sync-refs"
import { markSessionViewed } from "./notification-store"
import { setActiveSession } from "./sync-context"
import {
  createSession as createSessionAction,
  deleteSession as deleteSessionAction,
  archiveSession as archiveSessionAction,
  updateSessionTitle as updateSessionTitleAction,
  requestSessionSmartTitle as requestSessionSmartTitleAction,
  shareSession as shareSessionAction,
  unshareSession as unshareSessionAction,
  optimisticSend,
  rollbackOptimisticSend,
  optimisticInsertUserMessage,
  settleSessionPromptAfterSend,
  revertToMessage as revertToMessageAction,
  commitStagedRevertBeforeSend,
  stageMessageEdit,
  commitMessageEdit,
  unrevertSession as unrevertSessionAction,
  forkSession as forkSessionAction,
  unarchiveSessionOnSend,
  fetchMessagesForSession,
  fetchRecentSendConfirmationRecords,
  materializeConfirmedSendRecords,
  ensureSentUserMessagePresence,
  getSendFailureKind,
  dirStoreForDirectory,
  type OptimisticSendTicket,
} from "./session-actions"
import { useInputStore, type InputDraftRuntimeCapture, type DraftOwnershipCommitResult, type SyntheticContextPart } from "./input-store"
import { deriveNewSessionDraftID, newSessionDraftKey, sessionDraftKey, type DraftKey } from "./input-draft-types"
import { useComposerSendStore } from "./composer-send-manager"
import { useSessionGoalArmStore } from "@/stores/useSessionGoalArmStore"
import { useUIStore } from "@/stores/useUIStore"
import { resolveRevertRedoTarget, resolveRevertUndoTarget } from "./conversation-order"
import { useSelectionStore } from "./selection-store"
import { getViewportSessionMemory, useViewportStore, viewportSessionKey } from "./viewport-store"
import { useSessionWorktreeStore } from "./session-worktree-store"
import { getAttachedSessionDirectory } from "./session-worktree-contract"
import { queueScopeKey, type QueueScope } from "@/stores/messageQueueStore"
import { setSessionOpener } from "./session-opener"
import { getRuntimeGeneration, getRuntimeKey, getRuntimeTransportIdentity } from "@/lib/runtime-switch"
import { rememberRuntimeLiveStatus } from "./runtime-live-memory"
import { isSessionRevertBusyError } from "./session-revert-api"
import { beginSessionSwitchMeasure } from "@/lib/sessionSwitchPerf"
import { parseSlashCommandInvocation } from "@/composer/inline-visual"
import { skillAttachmentsFromText } from "@/composer/skill-attachments"
import { announceSessionSwitchIntent } from "@/lib/sessionSwitchIntent"

/** Fallback abort-block duration when server idle is delayed or missing. */
export const QUEUE_ABORT_BLOCK_FALLBACK_MS = 6000

export type QueueAbortBlock = {
  token: string
  expiresAt: number
  directory: string
  sessionID: string
}

export type { AttachedFile }

export type MessageEditSnapshot = {
  info: Message
  /**
   * Visible-row parts at click time. Omit when the child store had no part key
   * yet — absence is distinct from an empty `[]` for user messages.
   */
  parts?: Part[]
}

export type PendingUserMessagePresentation = {
  info: Message
  parts: Part[]
}

export function createPendingUserMessagePresentation(input: {
  messageID: string
  sessionID: string
  providerID: string
  modelID: string
  agent?: string
  text?: string
  attachments?: readonly AttachedFile[]
  additionalParts?: readonly { text: string; attachments?: readonly AttachedFile[]; synthetic?: boolean }[]
  agentMentionName?: string
  parts?: readonly Part[]
}): PendingUserMessagePresentation {
  const parts: Part[] = input.parts ? input.parts.map((part) => ({ ...part } as Part)) : []
  if (input.parts) {
    return {
      info: {
        id: input.messageID,
        role: "user",
        sessionID: input.sessionID,
        parentID: "",
        modelID: input.modelID,
        providerID: input.providerID,
        system: "",
        agent: input.agent ?? "",
        model: { providerID: input.providerID, modelID: input.modelID },
        metadata: {},
        time: { created: Date.now(), completed: 0 },
      } as unknown as Message,
      parts,
    }
  }
  if (input.text !== undefined) parts.push({ id: ascendingId("prt"), type: "text", text: input.text } as Part)
  for (const attachment of input.attachments ?? []) {
    parts.push({ id: ascendingId("prt"), type: "file", mime: attachment.mimeType, url: attachment.dataUrl, filename: attachment.filename } as Part)
  }
  for (const additionalPart of input.additionalParts ?? []) {
    parts.push({ id: ascendingId("prt"), type: "text", text: additionalPart.text, synthetic: additionalPart.synthetic } as Part)
    for (const attachment of additionalPart.attachments ?? []) {
      parts.push({ id: ascendingId("prt"), type: "file", mime: attachment.mimeType, url: attachment.dataUrl, filename: attachment.filename } as Part)
    }
  }
  if (input.agentMentionName) parts.push({ id: ascendingId("prt"), type: "agent", name: input.agentMentionName } as Part)
  return {
    info: {
      id: input.messageID,
      role: "user",
      sessionID: input.sessionID,
      parentID: "",
      modelID: input.modelID,
      providerID: input.providerID,
      system: "",
      agent: input.agent ?? "",
      model: { providerID: input.providerID, modelID: input.modelID },
      metadata: {},
      time: { created: Date.now(), completed: 0 },
    } as unknown as Message,
    parts,
  }
}

/**
 * Rebind a draft-scoped presentation ("draft:pending") to the real session id.
 * The transcript keys rows by session, so the retained row must carry the same
 * identity as the authoritative record it stands in for.
 */
function rebindPendingUserMessagePresentation(
  presentation: PendingUserMessagePresentation,
  sessionID: string,
): PendingUserMessagePresentation {
  return {
    info: { ...presentation.info, sessionID } as Message,
    parts: presentation.parts.map((part) => ({
      ...part,
      sessionID,
      messageID: presentation.info.id,
      __yuriOptimistic: true,
    } as Part)),
  }
}

/**
 * Retain a sent row as presentation for a real session until its authoritative
 * record lands. Replaces any earlier retention for the same message ID.
 */
function retainPendingUserMessageForSession(
  sessionID: string,
  presentation: PendingUserMessagePresentation,
): void {
  if (!sessionID) return
  const rebound = rebindPendingUserMessagePresentation(presentation, sessionID)
  useSessionUIStore.setState((state) => {
    const existing = state.retainedPendingUserMessages.get(sessionID) ?? []
    const next = [...existing.filter((message) => message.info.id !== rebound.info.id), rebound]
    const nextMap = new Map(state.retainedPendingUserMessages)
    nextMap.set(sessionID, next)
    return { retainedPendingUserMessages: nextMap }
  })
}

async function notifyForkSuccess(title: string | undefined): Promise<void> {
  const { toast } = await import("sonner")
  const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
  const { dictionary } = useI18nStore.getState()
  toast.success(
    title
      ? formatMessage(dictionary, "chat.fork.toast.forked", { title })
      : formatMessage(dictionary, "chat.fork.toast.forkedUntitled"),
  )
}

async function notifyForkFailure(): Promise<void> {
  const { toast } = await import("sonner")
  const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
  const { dictionary } = useI18nStore.getState()
  toast.error(formatMessage(dictionary, "chat.fork.toast.failed"))
}

async function notifyRevertFailure(error: unknown): Promise<void> {
  const { toast } = await import("sonner")
  const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
  const { dictionary } = useI18nStore.getState()
  const key = isSessionRevertBusyError(error)
    ? "chat.revert.toast.busy"
    : error instanceof Error && error.name === "SessionRevertMessageMissingRecoveredError"
      ? "chat.revert.toast.messageMissing"
      : "chat.revert.toast.failed"
  toast.error(formatMessage(dictionary, key), {
    id: "session-revert-error",
    description: error && typeof error === "object" && "message" in error ? String(error.message) : String(error),
  })
}

// ---------------------------------------------------------------------------
// Send routing — shell mode, slash commands, or normal prompt
// ---------------------------------------------------------------------------

export async function routeMessage(params: {
  sessionId: string
  directory?: string | null
  content: string
  providerID: string
  modelID: string
  agent?: string
  agentMentionName?: string
  variant?: string
  inputMode?: "normal" | "shell"
  files?: Array<{ type: "file"; mime: string; url: string; filename: string }>
  additionalParts?: Array<{ text: string; synthetic?: boolean; files?: Array<{ type: "file"; mime: string; url: string; filename: string }> }>
  optimisticParts?: readonly Part[]
  delivery?: 'steer' | 'queue'
  messageID?: string
  /** Ticket from a prior `beginOptimisticSend` — skips re-insert and reuses messageID. */
  ticket?: OptimisticSendTicket
  preserveOptimisticOnAmbiguous?: boolean
  onSendConfirmed?: (messageID: string) => void
  assertRuntime?: () => void
}): Promise<void> {
  const requestDirectory = params.directory ?? undefined
  await commitStagedRevertBeforeSend(params.sessionId, requestDirectory)
  params.assertRuntime?.()
  const onSendConfirmed = createConfirmedSendCallback(params.sessionId, params.onSendConfirmed)
  let content = params.content
  const sendAgent = resolveAgentSendIdentity(useConfigStore.getState().agents, params.agent) ?? params.agent
  // Ticket 01: native queue inherits session config at consumption — do not
  // switch model/agent on enqueue. Steer (and idle default) still apply the
  // composer pick before prompt. Host/Assistant captured queues are separate.
  const applyComposerSelection = params.delivery !== "queue"
  const sendSelection = applyComposerSelection
    ? resolveSendSelection(params.sessionId, requestDirectory, {
      providerID: params.providerID,
      modelID: params.modelID,
      variant: params.variant,
      agent: sendAgent,
    })
    : { model: undefined, agent: undefined }
  if (params.inputMode === "shell") {
    const messageID = params.messageID ?? ascendingId("msg")
    return opencodeClient.shellSession({
      sessionId: params.sessionId,
      directory: requestDirectory,
      agent: sendAgent ?? "",
      model: { providerID: params.providerID, modelID: params.modelID },
      command: params.content,
    }).then(() => {
      onSendConfirmed(messageID)
    })
  }

  // Slash commands — fire and forget, SSE delivers messages and status.
  // Reserved-slot chips (`/\u2003name`) must not treat the icon em-space as the
  // first argument separator; that path is common after chip copy/paste.
  const slashInvocation = parseSlashCommandInvocation(params.content)
  if (slashInvocation?.commandName.toLowerCase() === 'goal') {
    // Native goals create synthetic notices, not authored user rows.
    if (params.ticket) rollbackOptimisticSend(params.ticket)
    if (applyComposerSelection && (sendSelection.model || sendSelection.agent)) {
      await opencodeClient.applySendSelection(params.sessionId, { model: sendSelection.model, agent: sendSelection.agent }, requestDirectory)
    }
    params.assertRuntime?.()
    const messageID = await opencodeClient.sendCommand({
      id: params.sessionId, providerID: params.providerID, modelID: params.modelID,
      command: 'goal', arguments: slashInvocation.argumentsText,
      directory: requestDirectory, files: params.files, delivery: params.delivery,
    })
    useSessionUIStore.getState().clearRetainedPendingUserMessages(params.sessionId, [params.messageID ?? messageID])
    onSendConfirmed(messageID)
    return
  }
  if (slashInvocation) {
    // Match composer/autocomplete: catalog names are case-insensitive. Keep the
    // catalog's canonical `command.name` for sendCommand / [command:…] rewrite so
    // hand-typed `/LOOP` takes the same path as `/loop` and chip display works.
    const cmdNameLower = slashInvocation.commandName.toLowerCase()
    const argumentsText = slashInvocation.argumentsText

    // Resolve installed skills before commands and serialize the invocation as
    // a canonical chip; the client converts it to a native V2 skill attachment.
    const queryDirectory = requestDirectory ?? useDirectoryStore.getState().currentDirectory ?? null
    const transport = getRuntimeTransportIdentity()
    const commandsQuery = commandQueryOptions(queryDirectory, transport)
    const skillsQuery = installedSkillsQueryOptions(queryDirectory, transport)
    const commandsQueryState = queryClient.getQueryState(commandsQuery.queryKey)
    const skillsQueryState = queryClient.getQueryState(skillsQuery.queryKey)
    const hasCommandsSnapshot = commandsQueryState?.data !== undefined
    const hasSkillsSnapshot = skillsQueryState?.data !== undefined
    const [commands, installedSkills] = await Promise.all([
      hasCommandsSnapshot
        ? Promise.resolve(readCommandsSnapshot(queryDirectory, transport))
        : queryClient.fetchQuery({ ...commandsQuery, staleTime: Infinity }),
      hasSkillsSnapshot
        ? Promise.resolve(readInstalledSkillsSnapshot(queryClient, queryDirectory, transport))
        : queryClient.fetchQuery({ ...skillsQuery, staleTime: Infinity }),
    ])

    if (getRuntimeTransportIdentity() !== transport) {
      throw new Error("Runtime changed while resolving slash command")
    }
    params.assertRuntime?.()

    const skill = installedSkills.find((skill) => skill.name.toLowerCase() === cmdNameLower)
    if (skill) content = `[skill:${skill.name}]${argumentsText ? ` ${argumentsText}` : ""}`
    const command = skill
      ? undefined
      : commands.find((candidate) => candidate.name.toLowerCase() === cmdNameLower)

    if (command?.isBuiltIn === false) {
      content = `[command:${command.reference ?? command.name}]${argumentsText ? ` ${argumentsText}` : ""}`
    } else if (command) {
      return optimisticSend({
        sessionId: params.sessionId,
        delivery: params.delivery,
        content: params.content,
        providerID: params.providerID,
        modelID: params.modelID,
        agent: sendAgent,
        directory: requestDirectory,
        files: params.files,
        messageID: params.messageID,
        ticket: params.ticket,
        preserveOptimisticOnAmbiguous: params.preserveOptimisticOnAmbiguous,
        onSendConfirmed,
        send: async (messageID) => {
          params.assertRuntime?.()
          // Steer/idle only: switch before command so the turn runs on the pick.
          // Queue delivery must not reconfigure the active turn (ticket 01).
          if (applyComposerSelection && (sendSelection.model || sendSelection.agent)) {
            await opencodeClient.applySendSelection(
              params.sessionId,
              { model: sendSelection.model, agent: sendSelection.agent },
              requestDirectory,
            )
          }
          params.assertRuntime?.()
          await opencodeClient.sendCommand({
            id: params.sessionId,
            providerID: params.providerID,
            modelID: params.modelID,
            command: command.name,
            arguments: argumentsText,
            agent: sendAgent,
            variant: params.variant,
            files: params.files,
            messageId: messageID,
            directory: requestDirectory,
          })
        },
      })
    }
  }

  // Direct prompts paint immediately; native queue admission stays off the transcript.
  return optimisticSend({
    sessionId: params.sessionId,
    delivery: params.delivery,
    content,
    providerID: params.providerID,
    modelID: params.modelID,
    agent: sendAgent,
    directory: requestDirectory,
    files: params.files,
    parts: params.optimisticParts,
    messageID: params.messageID,
    ticket: params.ticket,
    preserveOptimisticOnAmbiguous: params.preserveOptimisticOnAmbiguous,
    onSendConfirmed,
    send: async (messageID) => {
      params.assertRuntime?.()
      const inboxID = await opencodeClient.sendMessage({
        id: params.sessionId,
        providerID: params.providerID,
        modelID: params.modelID,
        text: content,
        agent: sendAgent,
        // Queue: omit switch so client also skips applySendSelection.
        ...(applyComposerSelection
          ? { switchModel: sendSelection.model, switchAgent: sendSelection.agent }
          : {}),
        agentMentions: params.agentMentionName ? [{ name: params.agentMentionName }] : undefined,
        variant: params.variant,
        files: params.files,
        additionalParts: params.additionalParts,
        delivery: params.delivery,
        messageId: messageID,
        directory: requestDirectory,
      })
      await settleSessionPromptAfterSend({
        sessionId: params.sessionId,
        directory: requestDirectory,
        optimisticID: messageID,
        inboxID,
        text: content,
        delivery: params.delivery,
      })
    },
  })
}

type SendMessageOptions = {
  sessionId?: string
  directoryHint?: string | null
  draftSubmission?: DraftSubmissionClaim
  onDraftSessionSent?: (sessionId: string, directory: string | null) => void
  onDraftMoved?: (destination: DraftKey) => void
  /** Embedded session sends do not consume the main composer's goal or promote its project. */
  preservePrimaryContext?: boolean
  delivery?: 'steer' | 'queue'
  commitStagedMessageEdit?: boolean
  messageID?: string
  /** Ticket from a prior `beginOptimisticSend` — passed through to routeMessage / optimisticSend. */
  ticket?: OptimisticSendTicket
  preserveOptimisticOnAmbiguous?: boolean
  onSendConfirmed?: (messageID: string) => void
}

export function notifyConfirmedMessageSent(sessionId: string, messageID: string): void {
  runtimeFetch(`/api/sessions/${sessionId}/message-sent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messageID }),
  })
    .catch(() => { /* ignore */ })
}

function createConfirmedSendCallback(
  sessionId: string,
  onSendConfirmed?: (messageID: string) => void,
): (messageID: string) => void {
  let confirmed = false
  return (messageID) => {
    if (confirmed) return
    confirmed = true
    try {
      onSendConfirmed?.(messageID)
    } finally {
      notifyConfirmedMessageSent(sessionId, messageID)
    }
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { SyntheticContextPart } from "./input-store"
export type { SessionMemoryState } from "./viewport-store"

export type NewSessionDraftState = {
  /** Whether the new-session draft composer is currently open (no real session yet). */
  open: boolean
  /**
   * Stable identity for this open draft. Created on first open; retained across
   * idle re-opens; rotated when opening while a submission is in flight; cleared on close.
   */
  draftID: string | null
  /** Project the draft is bound to (Welcome / sidebar / deep-link target). */
  selectedProjectId?: string | null
  /** Explicit working directory for the session that will be created from this draft. */
  directoryOverride: string | null
  /** When true, auto-accept permissions once the draft materializes into a session. */
  permissionAutoAcceptEnabled?: boolean
  /**
   * In-flight worktree creation request id. resolveDraftDirectory waits on it
   * before create/prompt so the new session lands in the pending worktree.
   */
  pendingWorktreeRequestId?: string | null
  /**
   * Directory that should become the draft target after async bootstrap
   * (e.g. worktree prep) finishes; preferred over directoryOverride while set.
   */
  bootstrapPendingDirectory?: string | null
  /**
   * When true, keep directoryOverride even if project selection would otherwise
   * rewrite the draft directory (deep-link / explicit path targets).
   */
  preserveDirectoryOverride?: boolean
  /** Parent session id when this draft is a child/fork create, else null. */
  parentID: string | null
  /** Optional title applied at session create time. */
  title?: string
  /** Optional seed prompt retained with the draft (not the live composer text). */
  initialPrompt?: string
  /**
   * Synthetic context parts (conflict resolution, handoff, etc.) merged into
   * the first send when the draft is claimed.
   */
  syntheticParts?: SyntheticContextPart[]
  /** Sidebar folder to place the created session into after materialization. */
  targetFolderId?: string
  /**
   * Monotonic claim token for this draftID. Incremented by claimDraftSubmission;
   * CAS restore/finalization require draftID + token (+ runtime) to match.
   */
  submissionToken?: number
  /**
   * True after claimDraftSubmission owns the send: full-screen establishing UI
   * until a real session id is selected. Blocks concurrent draft sends.
   */
  draftSubmitting?: boolean
  /**
   * UI-only prelude before claimDraftSubmission: ChatInput paints the
   * establishing page while it still awaits response-style prep.
   * Cleared when the real claim takes over or the send aborts.
   */
  draftEstablishing?: boolean
  /** Stable first-turn presentation shown while createWithPrompt is in flight. */
  pendingUserMessage?: PendingUserMessagePresentation
}

export type ForkTransitionStage = "preparing" | "copying" | "opening" | "loading"

export type ForkTransitionState = {
  operationId: number
  sourceSessionId: string
  /** Populated once the runtime returns the forked session id. */
  targetSessionId: string | null
  directory: string
  stage: ForkTransitionStage
}

type OpenNewSessionDraftOptions = Omit<Partial<NewSessionDraftState>, "draftID" | "open" | "submissionToken" | "draftSubmitting" | "draftEstablishing"> & {
  /**
   * An explicit directory from an external deep link represents a project
   * target. If it is not already covered by a project or worktree, register
   * it before creating the draft so the first session appears in the sidebar.
   */
  ensureProjectForDirectory?: boolean
}

type SetCurrentSessionOptions = {
  /**
   * Skip the active-project correction that normally follows the session's
   * directory. Callers that opened the session from a cross-project list
   * ("All" / "Pinned") pass `true` so the user's current project stays put:
   * the conversation is a read/navigate target, not a project switch.
   * Default false — the active project follows the selected session.
   */
  preserveActiveProject?: boolean
  /**
   * Skip the same-tick `fetchMessagesForSession` kickoff. Fork uses this so
   * route selection can happen as soon as OpenCode returns the id, while the
   * caller owns the later destructiveReset + bounded tail load.
   */
  skipMessageFetch?: boolean
}

export type ViewportAnchor = {
  sessionId: string
  value: number
}

export type SessionHistoryMeta = {
  limit: number
  hasMore: boolean
  complete: boolean
  isLoading: boolean
  loading?: boolean
  nextCursor?: string
}

export type SessionUIState = {
  currentSessionId: string | null
  currentSessionDirectory: string | null
  newSessionDraft: NewSessionDraftState
  /**
   * Sent user rows kept as presentation only, per session, until the same
   * message ID materializes authoritatively. This is what covers the window
   * between selecting a freshly created session and the arrival of its first
   * records — nothing here is ever written into the sync store.
   */
  retainedPendingUserMessages: Map<string, PendingUserMessagePresentation[]>
  clearRetainedPendingUserMessages: (sessionId: string, messageIDs: readonly string[]) => void
  forkTransition: ForkTransitionState | null
  abortPromptSessionId: string | null
  abortPromptExpiresAt: number | null
  error: string | null
  worktreeMetadata: Map<string, WorktreeMetadata>
  availableWorktrees: WorktreeMetadata[]
  availableWorktreesByProject: Map<string, WorktreeMetadata[]>
  webUICreatedSessions: Set<string>
  sessionAbortFlags: Map<string, { timestamp: number; acknowledged: boolean }>
  queueAbortBlocks: Map<string, QueueAbortBlock>
  abortControllers: Map<string, AbortController>
  isLoading: boolean
  lastLoadedDirectory: string | null

  // Non-Git mode: dismissed signature hash per session, hides bar until new turn arrives
  pendingChangesBarDismissed: Map<string, string>
  stagedMessageEdit: { sessionId: string; messageId: string } | null
  /** Target painted as "editing" while its commit + replacement send are in flight. */
  messageEditCommitting: { sessionId: string; messageId: string } | null
  pendingSendMessageIDs: Map<string, string>
  dismissPendingChangesBar: (sessionId: string, signature: string | null) => void
  markMessageSending: (sessionId: string, messageID: string) => void
  clearMessageSending: (sessionId: string, messageID: string) => void
  /** Drop the armed staged edit so a later ordinary send cannot commit it. */
  clearStagedMessageEdit: (sessionId?: string) => void
  beginMessageEditCommit: (sessionId: string, messageId: string) => void
  endMessageEditCommit: (sessionId: string, messageId: string) => void

  // Actions — UI state management
  setCurrentSession: (id: string | null, directoryHint?: string | null, options?: SetCurrentSessionOptions) => void
  prepareForRuntimeSwitch: (apiBaseUrl?: string | null) => void
  restoreForRuntimeSwitch: (apiBaseUrl?: string | null) => void
  openNewSessionDraft: (options?: OpenNewSessionDraftOptions) => void
  closeNewSessionDraft: () => void
  setNewSessionDraftTarget: (target: { projectId?: string | null; selectedProjectId?: string | null; directoryOverride?: string | null }, options?: { force?: boolean; preserveDirectoryOverride?: boolean }) => void
  setDraftPreserveDirectoryOverride: (value: boolean) => void
  setDraftPermissionAutoAcceptEnabled: (enabled: boolean) => void
  acknowledgeSessionAbort: (sessionId: string) => void
  beginQueueAbortBlock: (scope: Extract<QueueScope, { state: "bound" }>, durationMs?: number) => string
  clearQueueAbortBlock: (scope: Extract<QueueScope, { state: "bound" }>, token: string) => void
  pruneQueueAbortBlocks: (now?: number) => void
  releaseQueueAbortBlocksForServerIdle: (directory: string, sessionID: string) => void
  clearAbortPrompt: () => void
  armAbortPrompt: (durationMs?: number) => number | null
  clearError: () => void
  markSessionAsYuriCreated: (sessionId: string) => void
  isYuriCreatedSession: (sessionId: string) => boolean
  getContextUsage: (contextLimit: number, outputLimit: number) => SessionContextUsage | null
  initializeNewYuriSession: (sessionId: string, agents: unknown[]) => void
  setWorktreeMetadata: (sessionId: string, metadata: WorktreeMetadata | null) => void
  overrideNewSessionDraftTarget: (options: Record<string, unknown>) => void
  resolvePendingDraftWorktreeTarget: (requestId: string, directory: string | null, options?: Record<string, unknown>) => void
  setDraftBootstrapPendingDirectory: (directory: string | null) => void
  setPendingDraftWorktreeRequest: (requestId: string | null) => void
  getWorktreeMetadata: (sessionId: string) => WorktreeMetadata | undefined

  // Actions — SDK-calling operations (read domain data from sync-refs)
  sendMessage: (
    content: string,
    providerID: string,
    modelID: string,
    agent?: string,
    attachments?: AttachedFile[],
    agentMentionName?: string,
    additionalParts?: Array<{ text: string; attachments?: AttachedFile[]; synthetic?: boolean }>,
    variant?: string,
    inputMode?: "normal" | "shell",
    options?: SendMessageOptions,
  ) => Promise<void>

  createSession: (title?: string, directoryOverride?: string | null, parentID?: string | null, metadata?: Record<string, unknown>) => Promise<Session | null>
  deleteSession: (id: string, options?: Record<string, unknown>) => Promise<boolean>
  deleteSessions: (ids: string[], options?: Record<string, unknown>) => Promise<{ deletedIds: string[]; failedIds: string[] }>
  archiveSession: (id: string) => Promise<boolean>
  archiveSessions: (ids: string[], options?: Record<string, unknown>) => Promise<{ archivedIds: string[]; failedIds: string[] }>
  updateSessionTitle: (sessionId: string, title: string) => Promise<void>
  requestSessionSmartTitle: (sessionId: string) => Promise<void>
  shareSession: (sessionId: string) => Promise<Session | null>
  unshareSession: (sessionId: string) => Promise<Session | null>
  revertToMessage: (sessionId: string, messageId: string, options?: { skipRedoPush?: boolean; directory?: string }) => Promise<void>
  editMessagePreservingChanges: (sessionId: string, messageId: string, snapshot?: MessageEditSnapshot) => Promise<void>
  forkFromMessage: (sessionId: string, messageId: string, options?: { directory?: string }) => Promise<void>
  forkCurrentSession: (sessionId: string) => Promise<void>
  handleSlashUndo: (sessionId: string) => Promise<void>
  handleSlashRedo: (sessionId: string, options?: { fullUnrevert?: boolean }) => Promise<void>

  // Data access helpers (read from sync)
  getSessionsByDirectory: (directory: string) => Session[]
  getAuthoritativeDirectoryForSession: (sessionId: string) => string | null
  getDirectoryForSession: (sessionId: string) => string | null
  getLastUserChoice: (sessionId: string) => { id?: string; agent?: string; providerID?: string; modelID?: string; variant?: string } | null
  getCurrentAgent: (sessionId: string) => string | undefined
  debugSessionMessages: (sessionId: string) => Promise<void>
  pollForTokenUpdates: () => void
  setSessionDirectory: (sessionId: string, directory: string | null) => void
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------


const resolveDirectoryKey = (session: Session): string | null => {
  const sessionRecord = session as Session & {
    directory?: string | null
    project?: { worktree?: string | null } | null
  }
  return normalizePath(sessionRecord.directory ?? null)
    ?? normalizePath(sessionRecord.project?.worktree ?? null)
}

const safeStorage = getDeferredSafeStorage()
const DRAFT_TARGET_STORAGE_KEY = "yuri.chatInput.lastDraftTarget"

type PersistedDraftTarget = { projectId: string | null; directory: string | null }

const readPersistedDraftTarget = (): PersistedDraftTarget | null => {
  try {
    const raw = safeStorage.getItem(DRAFT_TARGET_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { projectId?: unknown; directory?: unknown }
    return {
      projectId: typeof parsed?.projectId === "string" ? parsed.projectId : null,
      directory: normalizePath(typeof parsed?.directory === "string" ? parsed.directory : null),
    }
  } catch {
    return null
  }
}

const persistDraftTarget = (target: PersistedDraftTarget): void => {
  try {
    safeStorage.setItem(DRAFT_TARGET_STORAGE_KEY, JSON.stringify(target))
  } catch { /* ignored */ }
}

const resolveDraftProjectForDirectory: typeof resolveProjectForSessionDirectory = (projects, worktrees, directory) =>
  resolveProjectForSessionDirectory(projects.filter((project) => !project.hostId), worktrees, directory)

// A session created outside every registered project never appears in the project list
// (e.g. the runtime root on a fresh install), so the draft target is registered on send.
const draftLacksLocalProject = (draft: NewSessionDraftState, directory: string | null): boolean => {
  if (isVSCodeRuntime()) return false
  const projects = useProjectsStore.getState().projects.filter((project) => !project.hostId)
  if (draft.selectedProjectId && projects.some((project) => project.id === draft.selectedProjectId)) return false
  return resolveDraftProjectForDirectory(projects, useSessionUIStore.getState().availableWorktreesByProject, directory) === null
}

const getAttachmentForSession = (sessionId: string | null | undefined): SessionWorktreeAttachment | undefined => {
  if (!sessionId) return undefined
  return useSessionWorktreeStore.getState().getAttachment(sessionId)
}

const resolveSessionDirectory = (
  sessionId: string | null | undefined,
  getWtMeta: (id: string) => WorktreeMetadata | undefined,
  options?: { includeRuntimeMemory?: boolean },
): string | null => {
  if (!sessionId) return null
  const attachmentDirectory = getAttachedSessionDirectory(getAttachmentForSession(sessionId))
  if (attachmentDirectory) return attachmentDirectory
  const metaPath = getWtMeta(sessionId)?.path
  if (typeof metaPath === "string" && metaPath.trim().length > 0) return normalizePath(metaPath)
  if (options?.includeRuntimeMemory !== false) {
    const runtimeMemory = runtimeSessionMemory.get(runtimeMemoryKey())
    if (runtimeMemory?.sessionId === sessionId && runtimeMemory.directory) {
      return normalizePath(runtimeMemory.directory)
    }
  }
  const sessions = getAllSyncSessions()
  const target = sessions.find((s) => s.id === sessionId)
  if (!target) return null
  return resolveDirectoryKey(target)
}

/** Best-effort session snapshot for fork toasts — live child store, then global index. */
const resolveForkSourceSessionSnapshot = (sessionId: string): Session | null => {
  const fromSync = getAllSyncSessions().find((session) => session.id === sessionId)
  if (fromSync) return fromSync
  const global = useGlobalSessionsStore.getState()
  return [...global.activeSessions, ...global.archivedSessions].find((session) => session.id === sessionId) ?? null
}

const activateConfigForDirectory = async (
  directory: string | null | undefined,
  options?: { refreshProviders?: boolean; source?: string },
): Promise<void> => {
  await useConfigStore.getState().activateDirectory(normalizePath(directory), options)
}

const DEFAULT_DRAFT: NewSessionDraftState = {
  open: false,
  draftID: null,
  selectedProjectId: null,
  directoryOverride: null,
  pendingWorktreeRequestId: null,
  bootstrapPendingDirectory: null,
  preserveDirectoryOverride: false,
  parentID: null,
  draftSubmitting: false,
  draftEstablishing: false,
}

const activeSessionByRuntime = new Map<string, string | null>()
let nextForkOperationId = 0
type RuntimeSessionMemory = {
  sessionId: string | null
  directory: string | null
  draft: NewSessionDraftState
}
const runtimeSessionMemory = new Map<string, RuntimeSessionMemory>()

const runtimeMemoryKey = (value?: string | null): string => {
  const key = (value ?? getRuntimeKey()).trim()
  return key || "default"
}

const cloneDraft = (draft: NewSessionDraftState): NewSessionDraftState => ({ ...draft })

const writeRuntimeSessionMemory = (key: string, patch: Partial<RuntimeSessionMemory>): void => {
  const current = runtimeSessionMemory.get(key)
  runtimeSessionMemory.set(key, {
    sessionId: current?.sessionId ?? null,
    directory: current?.directory ?? null,
    draft: current?.draft ? cloneDraft(current.draft) : { ...DEFAULT_DRAFT },
    ...patch,
  })
}

type MaterializedDraftSession = {
  sessionId: string
  directory: string | null
  agent?: string
  syntheticParts?: SyntheticContextPart[]
  /** Hidden multi-path/0-path workspace context for the first prompt. */
  workspaceContext?: string | null
}

export type DraftSubmissionClaim = {
  token: number
  draftID: string
  draft: NewSessionDraftState
  runtime: InputDraftRuntimeCapture
  runtimeMemoryKey: string
  directoryFallback: string | null
  goalArm: ReturnType<typeof useSessionGoalArmStore.getState>
  source: { key: DraftKey; revision: number } | null
}

const resolveProjectRefForWorktreeDirectory = (directory: string | null, projectId?: string | null): { id: string; path: string } | null => {
  const projectsState = useProjectsStore.getState()
  if (projectId) {
    const project = projectsState.projects.find((entry) => entry.id === projectId && !entry.hostId)
    if (project?.path) return { id: project.id, path: project.path }
  }
  const resolved = resolveProjectForSessionDirectory(projectsState.projects.filter((project) => !project.hostId), useSessionUIStore.getState().availableWorktreesByProject, directory)
  return resolved?.path ? { id: resolved.id, path: resolved.path } : null
}

const waitForWorktreeBootstrapIfConfigured = async (directory: string | null, projectId?: string | null): Promise<void> => {
  if (!directory) return
  const project = resolveProjectRefForWorktreeDirectory(directory, projectId)
  const worktree = project
    ? useSessionUIStore.getState().availableWorktreesByProject.get(normalizePath(project.path) ?? project.path)
      ?.find((entry) => normalizePath(entry.path) === normalizePath(directory))
    : undefined
  if (project && await getWorktreeSetupWaitEnabled(project)) {
    await waitForWorktreeBootstrap(worktree?.worktreeRoot ?? directory)
  }
  if (worktree?.relativePath) {
    const validation = await validateWorktreeDirectory(directory, worktree.worktreeRoot ?? directory)
    if (!validation.valid || !validation.insideWorktreeRoot) {
      throw new Error(`Worktree subdirectory is unavailable: ${directory}`)
    }
  }
}

/**
 * Owning project recorded as `metadata.yuri.workspaceId` on every session Yuri
 * creates (single-path projects included), so a later move outside the
 * project's paths (OpenCode worktrees, sandboxes) cannot detach it. A project
 * that was not chosen explicitly must contain the session directory.
 */
export const resolveNewSessionWorkspaceId = (
  project: ProjectEntry | null | undefined,
  directory: string | null | undefined,
  explicit: boolean,
): string | undefined => {
  if (!project || project.hostId) return undefined
  if (explicit || isWorkspaceId(project.id) || isMultiPathWorkspace(project) || isBlankWorkspace(project)) return project.id
  const normalizedDirectory = normalizePath(directory ?? null)
  const owned = normalizedDirectory && getWorkspacePaths(project).some((root) => (
    normalizedDirectory === root || normalizedDirectory.startsWith(root === "/" ? "/" : `${root}/`)
  ))
  return owned ? project.id : undefined
}

export const promoteProjectForConversation = (
  directory: string | null,
  availableWorktreesByProject: Map<string, WorktreeMetadata[]>,
  session: Session | null | undefined,
): void => {
  if (!session || !isVisibleGlobalSession(session) || (session.time?.archived ?? 0) > 0) return
  const projectsState = useProjectsStore.getState()
  const localProjects = projectsState.projects.filter((project) => !project.hostId)
  const workspaceId = readSessionWorkspaceId(session)
  const explicitProject = workspaceId
    ? localProjects.find((project) => project.id === workspaceId) ?? null
    : null
  const project = explicitProject ?? resolveProjectForSessionDirectory(
    localProjects,
    availableWorktreesByProject,
    directory,
  )
  if (project) {
    useWorktreeOrderStore.getState().promoteWorktree(
      project.id, project.path, directory,
      availableWorktreesByProject.get(normalizePath(project.path) ?? project.path) ?? [],
    )
    projectsState.moveProjectToTop(project.id)
  }
}

const sameRuntimeCapture = (a: InputDraftRuntimeCapture, b: InputDraftRuntimeCapture): boolean =>
  a.transportIdentity === b.transportIdentity && a.generation === b.generation

const hasClaimDraftIdentity = (draft: NewSessionDraftState, claim: DraftSubmissionClaim): boolean =>
  draft.open
    && draft.draftSubmitting === true
    && draft.draftID === claim.draftID
    && draft.submissionToken === claim.token

const isCurrentClaimDraft = (draft: NewSessionDraftState, claim: DraftSubmissionClaim): boolean =>
  hasClaimDraftIdentity(draft, claim)
    && sameRuntimeCapture(useInputStore.getState().captureDraftRuntime(), claim.runtime)

/**
 * Publish the draft transcript in the submit event. claimDraftSubmission
 * still owns admission and idempotency.
 */
export function beginDraftEstablishingPaint(input?: {
  messageID: string
  providerID: string
  modelID: string
  agent?: string
  text?: string
  attachments?: readonly AttachedFile[]
  additionalParts?: readonly { text: string; attachments?: readonly AttachedFile[]; synthetic?: boolean }[]
  agentMentionName?: string
}): boolean {
  let started = false
  useSessionUIStore.setState((s) => {
    const d = s.newSessionDraft
    if (!d?.open || !d.draftID || d.draftSubmitting || d.draftEstablishing) return {}
    started = true
    const pendingUserMessage = input ? createPendingUserMessagePresentation({
      ...input,
      sessionID: "draft:pending",
    }) : d.pendingUserMessage
    const nextDraft: NewSessionDraftState = { ...d, draftEstablishing: true, ...(pendingUserMessage ? { pendingUserMessage } : {}) }
    writeRuntimeSessionMemory(runtimeMemoryKey(), { draft: nextDraft })
    return { newSessionDraft: nextDraft }
  })
  return started
}

export function clearDraftEstablishingPaint(messageID?: string): void {
  useSessionUIStore.setState((s) => {
    const d = s.newSessionDraft
    if (!d?.draftEstablishing || (messageID && d.pendingUserMessage?.info.id !== messageID)) return {}
    const nextDraft: NewSessionDraftState = { ...d, draftEstablishing: false, pendingUserMessage: undefined }
    writeRuntimeSessionMemory(runtimeMemoryKey(), { draft: nextDraft })
    return { newSessionDraft: nextDraft }
  })
}

let lastDraftSubmissionToken = 0

export function claimDraftSubmission(pendingUserMessage?: PendingUserMessagePresentation): DraftSubmissionClaim | null {
  let claim: DraftSubmissionClaim | null = null
  useSessionUIStore.setState((s) => {
    const d = s.newSessionDraft
    // draftEstablishing is UI prelude only — still allow the real claim.
    if (!d?.open || d.draftSubmitting || !d.draftID) return {}
    const nextToken = lastDraftSubmissionToken = Math.max(lastDraftSubmissionToken, d.submissionToken ?? 0) + 1
    const nextDraft: NewSessionDraftState = {
      ...d,
      draftSubmitting: true,
      draftEstablishing: false,
      submissionToken: nextToken,
      ...(pendingUserMessage ? { pendingUserMessage } : {}),
    }
    const memoryKey = runtimeMemoryKey()
    const runtime = useInputStore.getState().captureDraftRuntime()
    const sourceKey = newSessionDraftKey(runtime, d.draftID)
    const source = useInputStore.getState().getDraft(sourceKey)
    claim = { token: nextToken, draftID: d.draftID, draft: cloneDraft(nextDraft), runtime, runtimeMemoryKey: memoryKey,
      directoryFallback: opencodeClient.getDirectory() ?? useDirectoryStore.getState().currentDirectory ?? null,
      goalArm: useSessionGoalArmStore.getState(),
      source: source ? { key: sourceKey, revision: source.revision } : null }
    writeRuntimeSessionMemory(memoryKey, { draft: nextDraft })
    return { newSessionDraft: nextDraft }
  })
  return claim
}

function assertDraftSubmissionRuntime(claim: DraftSubmissionClaim): void {
  if (!sameRuntimeCapture(useInputStore.getState().captureDraftRuntime(), claim.runtime)) throw new Error('chat-input-delivery-runtime-stale')
}

async function prepareDraftSubmission(claim: DraftSubmissionClaim, pending?: PendingUserMessagePresentation): Promise<void> {
  if (pending) useSessionUIStore.setState((state) => isCurrentClaimDraft(state.newSessionDraft, claim)
    ? { newSessionDraft: { ...state.newSessionDraft, pendingUserMessage: pending } } : {})
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  assertDraftSubmissionRuntime(claim)
}

export function restoreDraftSubmission(claim: DraftSubmissionClaim): void {
  useSessionUIStore.setState((s) => {
    const d = s.newSessionDraft
    if (isCurrentClaimDraft(d, claim)) {
      const restored: NewSessionDraftState = { ...d, draftSubmitting: false, draftEstablishing: false, pendingUserMessage: undefined }
      const memory = runtimeSessionMemory.get(claim.runtimeMemoryKey)
      if (memory && hasClaimDraftIdentity(memory.draft, claim)) {
        writeRuntimeSessionMemory(claim.runtimeMemoryKey, { draft: restored })
      }
      return { newSessionDraft: restored }
    }
    return {}
  })
  const memory = runtimeSessionMemory.get(claim.runtimeMemoryKey)
  if (memory && hasClaimDraftIdentity(memory.draft, claim)) {
    writeRuntimeSessionMemory(claim.runtimeMemoryKey, { draft: { ...memory.draft, draftSubmitting: false, draftEstablishing: false, pendingUserMessage: undefined } })
  }
}

function clearStaleClaimMemory(claim: DraftSubmissionClaim): void {
  const memory = runtimeSessionMemory.get(claim.runtimeMemoryKey)
  if (memory && hasClaimDraftIdentity(memory.draft, claim)) {
    writeRuntimeSessionMemory(claim.runtimeMemoryKey, { draft: { ...DEFAULT_DRAFT } })
  }
}

async function finalizeClaimedDraftOwnership(
  claim: DraftSubmissionClaim,
  sessionID: string,
  disposition: "preserve" | "consume",
): Promise<DraftOwnershipCommitResult | null> {
  if (!claim.source) return null
  let result: DraftOwnershipCommitResult
  try {
    result = await useInputStore.getState().finalizeDraftOwnership({
      source: claim.source.key,
      destination: sessionDraftKey(claim.runtime, sessionID),
      expectedSourceRevision: claim.source.revision,
      disposition,
      runtime: claim.runtime,
    })
  } catch {
    console.warn("[session-ui-store] draft ownership finalization rejected", {
      disposition,
      sessionID,
      draftID: claim.draftID,
    })
    return null
  }
  if (result.status !== "committed") {
    console.warn("[session-ui-store] draft ownership finalization did not commit", {
      status: result.status,
      disposition,
      sessionID,
      draftID: claim.draftID,
    })
  }
  return result
}

async function preserveClaimedDraft(claim: DraftSubmissionClaim, sessionID: string, onDraftMoved?: (destination: DraftKey) => void): Promise<void> {
  const result = await finalizeClaimedDraftOwnership(claim, sessionID, "preserve")
  if (result?.status === "committed" && result.current) onDraftMoved?.(sessionDraftKey(claim.runtime, sessionID))
}

interface FinalizeDraftSessionParams {
  directory: string | null
  agent?: string
  draftProjectId?: string | null
  targetFolderId?: string
  draftSyntheticParts?: SyntheticContextPart[]
}

function recordCreatedSession(created: Session, directory: string | null): void {
  const sessionDir = directory ?? (created as { directory?: string }).directory ?? null
  if (sessionDir) {
    registerSessionDirectory(created.id, sessionDir)
  }
  useGlobalSessionsStore.getState().upsertSession(created)
  useSessionUIStore.getState().markSessionAsYuriCreated(created.id)
}

async function finalizeDraftSession(
  created: Session,
  selection: { providerID: string; modelID: string; agent?: string; variant?: string },
  params: FinalizeDraftSessionParams,
  claim?: DraftSubmissionClaim,
): Promise<MaterializedDraftSession & { selected: boolean }> {
  const store = useSessionUIStore.getState()
  const { targetFolderId, draftProjectId, draftSyntheticParts } = params
  const createdDirectory = normalizePath(params.directory ?? created.directory ?? null)
  const currentDraft = store.newSessionDraft
  const draftPermissionAutoAcceptEnabled = currentDraft.permissionAutoAcceptEnabled === true
  const ownsDraft = claim !== undefined && isCurrentClaimDraft(currentDraft, claim)
  const stale = claim !== undefined && (!ownsDraft || !!useSessionNavigationStore.getState().remoteSession)
  recordCreatedSession(created, createdDirectory)
  const configState = useConfigStore.getState()
  const effectiveDraftAgent = params.agent ?? configState.currentAgentName
  if (targetFolderId) {
    const scopeKey = params.directory || useSessionUIStore.getState().lastLoadedDirectory || (created as { directory?: string }).directory
    if (scopeKey) {
      useSessionFoldersStore.getState().addSessionToFolder(scopeKey, targetFolderId, created.id)
    }
  }
  if (!stale) {
    persistDraftTarget({ projectId: draftProjectId ?? null, directory: createdDirectory })
    void activateConfigForDirectory(createdDirectory).catch((error) => { console.warn("Failed to activate directory after creating session:", error) })
    useSelectionStore.getState().saveSessionModelSelection(created.id, selection.providerID, selection.modelID)
    if (effectiveDraftAgent) {
      useSelectionStore.getState().saveSessionAgentSelection(created.id, effectiveDraftAgent)
      useSelectionStore.getState().saveAgentModelForSession(created.id, effectiveDraftAgent, selection.providerID, selection.modelID)
      useSelectionStore.getState().saveAgentModelVariantForSession(created.id, effectiveDraftAgent, selection.providerID, selection.modelID, selection.variant)
    }
    store.initializeNewYuriSession(created.id, configState.agents ?? [])
    store.setCurrentSession(created.id, createdDirectory)
    promoteProjectForConversation(createdDirectory, useSessionUIStore.getState().availableWorktreesByProject, created)
    if (draftPermissionAutoAcceptEnabled) {
      void import("@/stores/permissionStore")
        .then(({ usePermissionStore }) => usePermissionStore.getState().setSessionAutoAccept(created.id, true))
        .catch((error) => {
          console.warn("Failed to apply draft permission auto-accept to new session:", error)
        })
    }
  }
  if (stale && claim) {
    if (ownsDraft) store.closeNewSessionDraft()
    else clearStaleClaimMemory(claim)
  }
  return {
    sessionId: created.id,
    directory: createdDirectory,
    agent: effectiveDraftAgent,
    syntheticParts: draftSyntheticParts,
    selected: !stale,
  }
}

async function resolveDraftDirectory(claim: DraftSubmissionClaim): Promise<{ directory: string | null; projectId: string | null }> {
  const { draft } = claim
  let directoryOverride = draft.bootstrapPendingDirectory ?? draft.directoryOverride ?? null
  let projectId = draft.selectedProjectId ?? null
  if (draft.pendingWorktreeRequestId) {
    directoryOverride = await waitForPendingDraftWorktreeRequest(draft.pendingWorktreeRequestId)
    assertDraftSubmissionRuntime(claim)
    useSessionUIStore.getState().resolvePendingDraftWorktreeTarget(draft.pendingWorktreeRequestId, directoryOverride)
  }
  await waitForWorktreeBootstrapIfConfigured(directoryOverride, projectId)
  assertDraftSubmissionRuntime(claim)
  const resolvedDir = directoryOverride ?? claim.directoryFallback
  const directory = normalizePath(resolvedDir)
  if (directory && draftLacksLocalProject(draft, directory)) {
    projectId = useProjectsStore.getState().addProject(directory)?.id ?? projectId
  }
  return { directory, projectId }
}

async function materializeClaimedDraftSession(selection: {
  providerID: string; modelID: string; agent?: string; variant?: string
}, pendingUserMessage?: PendingUserMessagePresentation, submission?: DraftSubmissionClaim): Promise<{ materialized: MaterializedDraftSession; claim: DraftSubmissionClaim } | null> {
  const claimed = submission ?? claimDraftSubmission(pendingUserMessage)
  if (!claimed) return null
  const { draft } = claimed
  const trimmedAgent = typeof selection.agent === "string" && selection.agent.trim().length > 0 ? selection.agent.trim() : undefined
  try {
    await prepareDraftSubmission(claimed, pendingUserMessage)
    const { directory, projectId } = await resolveDraftDirectory(claimed)
    const dir = directory ?? claimed.directoryFallback ?? undefined
    const normalizedDir = normalizePath(dir)
    const projects = useProjectsStore.getState().projects
    const targetProject = (projectId ? projects.find((entry) => entry.id === projectId) : undefined)
      ?? (draft.selectedProjectId ? projects.find((entry) => entry.id === draft.selectedProjectId) : undefined)
      ?? null
    const worktreesByProject = useSessionUIStore.getState().availableWorktreesByProject
    let matchedWorktree: WorktreeMetadata | null = null
    if (normalizedDir) {
      const targetProjectPath = normalizePath(targetProject?.path ?? null)
      if (targetProjectPath && normalizedDir !== targetProjectPath) {
        matchedWorktree = (worktreesByProject.get(targetProjectPath) ?? [])
          .find((entry) => normalizePath(entry.path) === normalizedDir) ?? null
      }
      if (!matchedWorktree) {
        for (const [projectPath, entries] of worktreesByProject.entries()) {
          if (normalizePath(projectPath) === normalizedDir) continue
          const found = entries.find((entry) => normalizePath(entry.path) === normalizedDir)
          if (found) {
            matchedWorktree = found
            break
          }
        }
      }
    }
    const worktreeProject = targetProject
      ?? (matchedWorktree
        ? projects.find((entry) => normalizePath(entry.path) === normalizePath(matchedWorktree?.projectDirectory))
        : null)
      ?? null
    const worktreeMetadataPatch = matchedWorktree
      ? buildSessionWorktreeMetadataPatch(matchedWorktree, worktreeProject)
      : undefined
    // targetProject only comes from the draft's resolved or selected project.
    const explicitWorkspaceId = resolveNewSessionWorkspaceId(targetProject, normalizedDir, true)
    const sessionMetadataPatch = (() => {
      const worktreeYuri = (worktreeMetadataPatch?.yuri && typeof worktreeMetadataPatch.yuri === "object")
        ? worktreeMetadataPatch.yuri as Record<string, unknown>
        : undefined
      if (!worktreeYuri && !explicitWorkspaceId) return undefined
      return {
        yuri: {
          ...(worktreeYuri ?? {}),
          ...(explicitWorkspaceId ? { workspaceId: explicitWorkspaceId } : {}),
        },
      }
    })()
    // Draft finalization owns selection; the general create action closes the draft too early.
    const created = await opencodeClient.createSession({
      title: draft.title,
      parentID: draft.parentID ?? undefined,
      ...(sessionMetadataPatch ? { metadata: sessionMetadataPatch } : {}),
    }, dir)
    if (!created?.id) throw new Error("Failed to create session")
    assertDraftSubmissionRuntime(claimed)
    if (matchedWorktree) {
      useSessionUIStore.getState().setWorktreeMetadata(created.id, matchedWorktree)
    }
    if (draft.permissionAutoAcceptEnabled !== true) {
      const sessionDirectory = directory ?? created.directory
      if (sessionDirectory) registerSessionDirectory(created.id, sessionDirectory)
      const { usePermissionStore } = await import("@/stores/permissionStore")
      await usePermissionStore.getState().setSessionAutoAccept(created.id, false)
    }
    assertDraftSubmissionRuntime(claimed)
    if (pendingUserMessage) {
      useSessionUIStore.getState().markMessageSending(created.id, pendingUserMessage.info.id)
      optimisticInsertUserMessage({
        sessionId: created.id,
        messageID: pendingUserMessage.info.id,
        content: "",
        providerID: selection.providerID,
        modelID: selection.modelID,
        agent: trimmedAgent,
        variant: selection.variant,
        directory: directory ?? (created as { directory?: string }).directory ?? null,
        parts: pendingUserMessage.parts,
      })
      if (isCurrentClaimDraft(useSessionUIStore.getState().newSessionDraft, claimed)) {
        // Carry the painted draft identity before selection: optimistic rows
        // alone cannot bypass the cold session-view and Markdown reveal gates.
        retainPendingUserMessageForSession(created.id, pendingUserMessage)
      }
    }
    const finalized = await finalizeDraftSession(created, selection, {
      directory: directory ?? (created as { directory?: string }).directory ?? null,
      agent: trimmedAgent,
      draftProjectId: draft.selectedProjectId,
      targetFolderId: draft.targetFolderId,
      draftSyntheticParts: draft.syntheticParts,
    }, claimed).catch((error) => {
      if (pendingUserMessage) useSessionUIStore.getState().clearMessageSending(created.id, pendingUserMessage.info.id)
      throw error
    })
    const workspaceContext = buildWorkspacePromptContext(targetProject, directory ?? (created as { directory?: string }).directory ?? dir)
    return { materialized: { ...finalized, workspaceContext }, claim: claimed }
  } catch {
    restoreDraftSubmission(claimed)
    return null
  }
}

export async function materializeOpenDraftSession(selection: {
  providerID: string; modelID: string; agent?: string; variant?: string
}): Promise<MaterializedDraftSession | null> {
  const result = await materializeClaimedDraftSession(selection)
  if (!result) return null
  await finalizeClaimedDraftOwnership(result.claim, result.materialized.sessionId, "preserve")
  return result.materialized
}

const COMBINED_RETRY_MAX = 2
const COMBINED_RETRY_DELAY_MS = 300

async function localizedSendError(key: I18nKey): Promise<Error> {
  const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
  const { dictionary } = useI18nStore.getState()
  return new Error(formatMessage(dictionary, key))
}

async function handleCombinedDraftSend(params: {
  content: string; providerID: string; modelID: string; agent?: string; agentMentionName?: string; variant?: string
  attachments?: AttachedFile[]; additionalParts?: Array<{ text: string; attachments?: AttachedFile[]; synthetic?: boolean }>
  messageID?: string
  draftSubmission?: DraftSubmissionClaim
  onDraftMoved?: (destination: DraftKey) => void
  /** Apply an armed session goal after the draft materializes into a real session. */
  onSessionReady?: (sessionId: string, directory: string | null) => void
}): Promise<void> {
  const { content, providerID, modelID, agent, agentMentionName, variant, attachments, additionalParts, onSessionReady } = params
  const draftSnapshot = params.draftSubmission?.draft ?? useSessionUIStore.getState().newSessionDraft
  const trimmedAgent = typeof agent === "string" && agent.trim().length > 0 ? agent.trim() : undefined
  const configState = useConfigStore.getState()
  // Authoritative agent id for create/prompt. Catalog name is the machine key
  // after projection; legacy display labels (e.g. "Build") remap via displayName.
  const effectiveAgent = resolveAgentSendIdentity(
    configState.agents,
    trimmedAgent ?? configState.currentAgentName,
  )
  const messageID = params.messageID ?? draftSnapshot.pendingUserMessage?.info.id ?? ascendingId("msg")
  const pendingAdditionalParts = draftSnapshot.syntheticParts?.length ? [...(additionalParts || []), ...draftSnapshot.syntheticParts] : additionalParts
  const pendingMessage = createPendingUserMessagePresentation({
    messageID,
    sessionID: "draft:pending",
    providerID,
    modelID,
    agent: effectiveAgent,
    text: content,
    attachments,
    additionalParts: pendingAdditionalParts,
    agentMentionName,
  })
  const claimed = params.draftSubmission ?? claimDraftSubmission(pendingMessage)
  if (!claimed) throw await localizedSendError("chat.chatInput.toast.messageSendFailed")
  let recoverySessionID: string | undefined
  const claimRuntimeCurrent = () => sameRuntimeCapture(useInputStore.getState().captureDraftRuntime(), claimed.runtime)
  const { draft } = claimed
  try {
    await prepareDraftSubmission(claimed, pendingMessage)
    const files: Array<{ type: "file"; mime: string; url: string; filename: string }> = attachments?.map((a: AttachedFile) => ({ type: "file" as const, mime: a.mimeType, url: a.dataUrl, filename: a.filename })) ?? []
    const mergedAdditionalParts = draft.syntheticParts?.length ? [...(additionalParts || []), ...draft.syntheticParts] : additionalParts
    const mappedAdditionalParts = mergedAdditionalParts?.map((p) => ({ text: p.text, synthetic: p.synthetic, files: p.attachments?.map((a: AttachedFile) => ({ type: "file" as const, mime: a.mimeType, url: a.dataUrl, filename: a.filename })) }))
    const agentMentions = agentMentionName ? [{ name: agentMentionName }] : undefined
    const { directory, projectId } = await resolveDraftDirectory(claimed)
    const draftWorkspaceProject = useProjectsStore.getState().projects.find((entry) => entry.id === projectId) ?? null
    const workspaceContext = buildWorkspacePromptContext(draftWorkspaceProject, directory ?? claimed.directoryFallback)
    const promptAdditionalParts = workspaceContext
      ? [...(mappedAdditionalParts ?? []), { text: workspaceContext, synthetic: true }]
      : mappedAdditionalParts
    const parts = await opencodeClient.buildMessageParts({ text: content, files: files.length > 0 ? files : undefined, additionalParts: promptAdditionalParts, agentMentions })
    assertDraftSubmissionRuntime(claimed)
    const skills = skillAttachmentsFromText(parts.flatMap((part) => part.type === 'text' && !part.synthetic ? [part.text] : []).join('\n'))
    const api = getRegisteredRuntimeAPIs()?.conversations
    if (!api?.createWithPrompt) { throw await localizedSendError("chat.chatInput.toast.messageSendFailed") }
    const resolvedDir = directory ?? claimed.directoryFallback ?? ""
    // Ensure the directory child store exists before createWithPrompt so any
    // message SSE that races the HTTP response can route into a live store.
    // bootstrap:false — only need the event target; do not start a full
    // directory bootstrap that would bypass the new-draft bootstrap gate.
    // Keep the store reference for post-success authoritative materialization.
    const preCreateStore = dirStoreForDirectory(resolvedDir, { bootstrap: false })
    const draftWorkspaceId = resolveNewSessionWorkspaceId(
      draftWorkspaceProject,
      resolvedDir,
      draft.selectedProjectId === draftWorkspaceProject?.id,
    )
    const draftWorkspaceMetadata = draftWorkspaceId ? { yuri: { workspaceId: draftWorkspaceId } } : undefined
    let result: ConversationCreateWithPromptResult | undefined
    for (let attempt = 0; attempt <= COMBINED_RETRY_MAX; attempt++) {
      if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, COMBINED_RETRY_DELAY_MS))
      assertDraftSubmissionRuntime(claimed)
      try {
        result = await api.createWithPrompt({ input: { type: 'prompt' }, directory: resolvedDir, ...(draft.title ? { title: draft.title } : {}), ...(draft.parentID ? { parentID: draft.parentID } : {}), ...(draftWorkspaceMetadata ? { metadata: draftWorkspaceMetadata } : {}), messageID, model: { providerID, modelID }, ...(effectiveAgent ? { agent: effectiveAgent } : {}), ...(variant ? { variant } : {}), ...(skills.length ? { skills } : {}), parts: parts as ConversationCreateWithPromptInput['parts'] })
        // Only `unavailable` (server busy) is retryable amongst structured failures
        if (!result || result.ok || (result as { phase?: string }).phase !== 'unavailable') break
        result = undefined
        if (attempt === COMBINED_RETRY_MAX) break
      } catch {
        if (attempt === COMBINED_RETRY_MAX) break
      }
    }
    assertDraftSubmissionRuntime(claimed)
    if (!result) { throw await localizedSendError("chat.chatInput.toast.messageSendFailed") }
    if (result.ok) {
      const session = result.session as Session
      const sessionDir = directory ?? (session as { directory?: string }).directory ?? null
      const materializeDir = sessionDir ?? resolvedDir
      // Routing first so session-directory lookups and later SSE bind correctly.
      recordCreatedSession(session, sessionDir)
      const store = materializeDir === resolvedDir
        ? preCreateStore
        : dirStoreForDirectory(materializeDir, { bootstrap: false })
      // No client-fabricated user/assistant rows and no confirmation request on
      // the happy path: the retained pending presentation covers the window
      // until SSE (or the ordinary selection page fetch) delivers the real row.
      retainPendingUserMessageForSession(session.id, pendingMessage)
      // Finalize/select first so the ordinary selection page fetch starts before
      // any local busy inference; then fill-void busy for sidebar/queue gating
      // only when session_status still has no key for this session.
      const finalized = await finalizeDraftSession(session, { providerID, modelID, agent: effectiveAgent, variant }, { directory: sessionDir, agent: effectiveAgent, draftProjectId: draft.selectedProjectId, targetFolderId: draft.targetFolderId, draftSyntheticParts: draft.syntheticParts }, claimed)
      {
        const statusState = store.getState()
        if (!Object.prototype.hasOwnProperty.call(statusState.session_status ?? {}, session.id)) {
          store.setState({
            session_status: {
              ...statusState.session_status,
              [session.id]: { type: "busy" as const },
            },
            session_status_observed_at: {
              ...statusState.session_status_observed_at,
              [session.id]: Date.now(),
            },
          })
        }
      }
      await finalizeClaimedDraftOwnership(claimed, session.id, "consume")
      notifyConfirmedMessageSent(session.id, messageID)
      if (finalized.selected) markPendingUserSendAnimation(session.id)
      // Remediation is reactive: only a real presence miss inside the grace
      // window pulls authoritative records, and it still forges nothing.
      // Runtime-scoped: stop and never write the captured store after a switch.
      void ensureSentUserMessagePresence({
        store,
        sessionId: session.id,
        messageID,
        directory: materializeDir,
        isCurrent: claimRuntimeCurrent,
      }).then((outcome) => {
        if (outcome !== "missing") return
        // One structured warning on bounded miss (no user body text).
        // Retained presentation stays on screen until the same ID materializes.
        console.warn("[combined] sent user message never materialized", {
          sessionId: session.id,
          messageID,
          directory: materializeDir,
        })
      }).catch((error) => {
        // One structured warning on exception (no user body text).
        console.warn("[combined] sent user message presence check failed", {
          sessionId: session.id,
          messageID,
          directory: materializeDir,
          error: error instanceof Error ? error.message : String(error),
        })
      })
      // Armed goals were consumed before createWithPrompt; attach them now that
      // the real session id exists (legacy draft path does the same after routeMessage).
      onSessionReady?.(session.id, sessionDir)
      return
    }
    if (!result.ok) {
      const phase = (result as { ok: false; phase: string }).phase
      if (phase === 'create' || phase === 'validate' || phase === 'conflict' || phase === 'unavailable' || phase === 'internal') {
        throw await localizedSendError("chat.chatInput.toast.messageSendFailed")
      }
      if (phase === 'prompt') {
        const promptResult = result as Extract<ConversationCreateWithPromptResult, { ok: false; phase: 'prompt' }>
        const session = promptResult.session as Session; const sessionDir = directory ?? (session as { directory?: string }).directory ?? null
        const finalized = await finalizeDraftSession(session, { providerID, modelID, agent: effectiveAgent, variant }, { directory: sessionDir, agent: effectiveAgent, draftProjectId: draft.selectedProjectId, targetFolderId: draft.targetFolderId, draftSyntheticParts: draft.syntheticParts }, claimed)
        if (finalized.selected) recoverySessionID = session.id
        if (promptResult.ambiguous) {
          const records = await fetchRecentSendConfirmationRecords(session.id, messageID, sessionDir, {
            isCurrent: claimRuntimeCurrent,
          })
          if (records && claimRuntimeCurrent()) {
            await finalizeClaimedDraftOwnership(claimed, session.id, "consume")
            notifyConfirmedMessageSent(session.id, messageID)
            if (finalized.selected) markPendingUserSendAnimation(session.id)
            const store = dirStoreForDirectory(sessionDir ?? resolvedDir, { bootstrap: false })
            // Gap fill only: SSE may already own rows on this page for the
            // session the prompt did reach, and those live objects are newer.
            materializeConfirmedSendRecords(store, session.id, messageID, records, {
              gapFillOnly: true,
              directory: sessionDir ?? resolvedDir,
            })
            // Session exists and the prompt likely landed — still attach the armed goal.
            onSessionReady?.(session.id, sessionDir)
            return
          }
          await preserveClaimedDraft(claimed, session.id, params.onDraftMoved)
          throw await localizedSendError("chat.chatInput.toast.sendStatusUnknown")
        }
        await preserveClaimedDraft(claimed, session.id, params.onDraftMoved)
        throw await localizedSendError("chat.chatInput.toast.messageSendFailed")
      }
    }
  } catch (error) {
    const state = useSessionUIStore.getState()
    if (!params.draftSubmission && claimRuntimeCurrent()
      && (isCurrentClaimDraft(state.newSessionDraft, claimed) || (recoverySessionID && state.currentSessionId === recoverySessionID))) {
      useInputStore.getState().setPendingInputText(content)
    }
    restoreDraftSubmission(claimed)
    throw error
  }
}


// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Persisted worktree map (stale-while-revalidate)
//
// Worktree discovery is async (git), so the worktree→project map isn't ready at
// startup. Persist it so (a) the sidebar worktree list paints instantly, and
// (b) useConfigStore.resolveConfigDirectory can map a worktree to its project on
// the FIRST launch — yielding a single project-scoped config load instead of a
// worktree+project double-load. Discovery refreshes it in the background.
// ---------------------------------------------------------------------------
const WORKTREE_MAP_STORAGE_KEY = 'yuri.worktreeMap'

const loadPersistedWorktreeMap = (): Map<string, WorktreeMetadata[]> => {
  try {
    const raw = getDeferredSafeStorage().getItem(WORKTREE_MAP_STORAGE_KEY)
    if (!raw) return new Map()
    const entries = JSON.parse(raw) as Array<[string, WorktreeMetadata[]]>
    if (!Array.isArray(entries)) return new Map()
    return new Map(
      entries.filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1]))
        .map(([project, worktrees]) => [project, scopeProjectWorktrees(project, worktrees)]),
    )
  } catch {
    return new Map()
  }
}

const persistWorktreeMap = (serialized: string): void => {
  try {
    getDeferredSafeStorage().setItem(WORKTREE_MAP_STORAGE_KEY, serialized)
  } catch {
    // quota / serialization error — ignore; discovery still refreshes at runtime
  }
}

const flattenWorktreeMap = (map: Map<string, WorktreeMetadata[]>): WorktreeMetadata[] => {
  const out: WorktreeMetadata[] = []
  for (const list of map.values()) out.push(...list)
  return out
}

const PERSISTED_WORKTREE_MAP = loadPersistedWorktreeMap()

export const useSessionUIStore = create<SessionUIState>()((set, get) => ({
  currentSessionId: null,
  currentSessionDirectory: null,
  newSessionDraft: { ...DEFAULT_DRAFT },
  retainedPendingUserMessages: new Map(),
  forkTransition: null,
  abortPromptSessionId: null,
  abortPromptExpiresAt: null,
  error: null,
  worktreeMetadata: new Map(),
  availableWorktrees: flattenWorktreeMap(PERSISTED_WORKTREE_MAP),
  availableWorktreesByProject: PERSISTED_WORKTREE_MAP,
  webUICreatedSessions: new Set(),
  sessionAbortFlags: new Map(),
  queueAbortBlocks: new Map(),
  abortControllers: new Map(),
  isLoading: false,
  lastLoadedDirectory: null,
  pendingChangesBarDismissed: new Map(),
  stagedMessageEdit: null,
  messageEditCommitting: null,
  pendingSendMessageIDs: new Map(),

  // ---------------------------------------------------------------------------
  // clearRetainedPendingUserMessages
  //
  // Called by the transcript once the same message IDs exist authoritatively.
  // Presentation-only bookkeeping: a retained row that never materializes stays
  // visible on purpose, so a sent message is never silently lost from the body.
  // ---------------------------------------------------------------------------
  clearRetainedPendingUserMessages: (sessionId, messageIDs) => {
    if (!sessionId || messageIDs.length === 0) return
    set((state) => {
      const retained = state.retainedPendingUserMessages.get(sessionId)
      if (!retained?.length) return state
      const removed = new Set(messageIDs)
      const next = retained.filter((message) => !removed.has(message.info.id))
      if (next.length === retained.length) return state
      const nextMap = new Map(state.retainedPendingUserMessages)
      if (next.length === 0) nextMap.delete(sessionId)
      else nextMap.set(sessionId, next)
      return { retainedPendingUserMessages: nextMap }
    })
  },

  clearStagedMessageEdit: (sessionId) => {
    set((state) => {
      if (!state.stagedMessageEdit) return state
      if (sessionId && state.stagedMessageEdit.sessionId !== sessionId) return state
      return { stagedMessageEdit: null }
    })
  },

  beginMessageEditCommit: (sessionId, messageId) => {
    set({ messageEditCommitting: { sessionId, messageId } })
  },

  endMessageEditCommit: (sessionId, messageId) => {
    set((state) => {
      const committing = state.messageEditCommitting
      if (!committing || committing.sessionId !== sessionId || committing.messageId !== messageId) return state
      return { messageEditCommitting: null }
    })
  },

  markMessageSending: (sessionId, messageID) => {
    set((state) => {
      if (state.pendingSendMessageIDs.get(sessionId) === messageID) return state
      const pendingSendMessageIDs = new Map(state.pendingSendMessageIDs)
      pendingSendMessageIDs.set(sessionId, messageID)
      return { pendingSendMessageIDs }
    })
  },

  clearMessageSending: (sessionId, messageID) => {
    set((state) => {
      if (state.pendingSendMessageIDs.get(sessionId) !== messageID) return state
      const pendingSendMessageIDs = new Map(state.pendingSendMessageIDs)
      pendingSendMessageIDs.delete(sessionId)
      return { pendingSendMessageIDs }
    })
  },

  // ---------------------------------------------------------------------------
  // setCurrentSession
  // ---------------------------------------------------------------------------
  setCurrentSession: (id, directoryHint?: string | null, options?: SetCurrentSessionOptions) => {
    const projectsAtSelection = useProjectsStore.getState()
    const leavingRemote = Boolean(useSessionNavigationStore.getState().remoteSession || projectsAtSelection.projects.find((project) => project.id === projectsAtSelection.activeProjectId)?.hostId)
    useSessionNavigationStore.getState().clearRemoteSession()
    announceSessionSwitchIntent(id)
    setRuntimeInteractiveSessionRequestId(id)
    const previousSessionId = get().currentSessionId
    const previousDirectory = get().currentSessionDirectory
    if (previousSessionId !== id) {
      beginSessionSwitchMeasure()
      // Leaving the session disarms its staged edit: coming back and sending is
      // an ordinary message, never a delete of a turn the user forgot about.
      set({ stagedMessageEdit: null, messageEditCommitting: null })
    }
    useInputStore.getState().setActiveAttachmentDraft(
      id ? sessionDraftKey({ transportIdentity: getRuntimeTransportIdentity() }, id) : null,
    )

    const key = runtimeMemoryKey()
    activeSessionByRuntime.set(key, id)

    const directoryState = useDirectoryStore.getState()

    const sessionDir = resolveSessionDirectory(
      id,
      (sid) => get().worktreeMetadata.get(sid),
    )
    const fallbackDir = opencodeClient.getDirectory() ?? directoryState.currentDirectory ?? null
    const resolvedDir = (directoryHint ? normalizePath(directoryHint) : null) ?? sessionDir ?? fallbackDir
    const projectsState = useProjectsStore.getState()
    const sessionProject = resolvedDir
      ? resolveProjectForSessionDirectory(
        projectsState.projects.filter((project) => !project.hostId),
        get().availableWorktreesByProject,
        resolvedDir,
      )
      : null

    if (leavingRemote) {
      if (sessionProject) projectsState.setActiveProjectIdOnly(sessionProject.id)
      else useProjectsStore.setState({ activeProjectId: null })
    }

    // Set the directory together with the session id so chat hooks read the
    // same child store that send/SSE events will update during startup races.
    const closedDraft = id ? { newSessionDraft: cloneDraft(DEFAULT_DRAFT) } : undefined
    set({ currentSessionId: id, currentSessionDirectory: id ? resolvedDir ?? null : null, ...closedDraft })
    writeRuntimeSessionMemory(key, { sessionId: id, directory: resolvedDir ?? null, ...(closedDraft ? { draft: closedDraft.newSessionDraft } : {}) })

    // Workspace panels (context/subagent/file preview + right sidebar git/files)
    // are session-correlated: hide when leaving, restore when returning.
    if (previousSessionId !== id) {
      useUIStore.getState().syncWorkspacePanelsForSessionSwitch({
        previousSessionId,
        previousDirectory,
        nextSessionId: id,
        nextDirectory: id ? resolvedDir ?? null : null,
      })
    }

    // Kick off the message fetch on the same tick, before React commits the
    // state change and fires ChatContainer.useEffect. The fetch is
    // fire-and-forget — any transient failure gets retried by the reactive path.
    // Fork skips this so it can select the new session immediately and then
    // own destructiveReset + the bounded tail load without racing this fetch.
    if (id && options?.skipMessageFetch !== true) {
      void fetchMessagesForSession(id, resolvedDir)
    }

    try {
      if (resolvedDir && directoryState.currentDirectory !== resolvedDir) {
        directoryState.setDirectory(resolvedDir, { showOverlay: false })
      }
      // Cross-project list scopes ("All" / "Pinned") open a session without
      // adopting its project: the panel is a navigation surface, and moving the
      // active project there would silently change the user's working context.
      // Everything else keeps the active project aligned with the session.
      if (sessionProject && options?.preserveActiveProject !== true
        && projectsState.activeProjectId !== sessionProject.id) {
        projectsState.setActiveProjectIdOnly(sessionProject.id)
      }
      opencodeClient.setDirectory(resolvedDir ?? undefined)
    } catch (e) {
      console.warn("Failed to set OpenCode directory for session switch:", e)
    }

    // Defer viewport anchor save for previous session — not needed for the
    // skeleton to render and reads messages which can be expensive.
    if (previousSessionId && previousSessionId !== id) {
      const prevId = previousSessionId
      setTimeout(() => {
        const memState = getViewportSessionMemory(prevId)
        if (!memState?.isStreaming) {
          const prevMessages = getSyncMessages(prevId)
          if (prevMessages.length > 0) {
            useViewportStore.getState().updateViewportAnchor(prevId, prevMessages.length - 1)
          }
        }
      }, 0)
    }

    // Mark session viewed in notification store + update active session ref
    if (id) {
      markSessionViewed(id)
      setActiveSession(resolvedDir ?? "", id)
    }
  },

  prepareForRuntimeSwitch: (apiBaseUrl?: string | null) => {
    const key = runtimeMemoryKey(apiBaseUrl)
    const directory = useDirectoryStore.getState().currentDirectory || null
    const currentSessionId = get().currentSessionId
    const directorySnapshot = directory ? getDirectoryState(directory) : null
    rememberRuntimeLiveStatus({
      runtimeKey: key,
      directory,
      sessionId: currentSessionId,
      status: currentSessionId ? directorySnapshot?.session_status?.[currentSessionId] : null,
    })
    activeSessionByRuntime.set(key, get().currentSessionId)
    writeRuntimeSessionMemory(key, {
      sessionId: currentSessionId,
      directory,
      draft: cloneDraft(get().newSessionDraft),
    })
    set({ queueAbortBlocks: new Map() })
  },

  restoreForRuntimeSwitch: (apiBaseUrl?: string | null) => {
    const key = runtimeMemoryKey(apiBaseUrl)
    const memory = runtimeSessionMemory.get(key)
    const restoredSessionId = memory?.sessionId ?? activeSessionByRuntime.get(key) ?? null
    announceSessionSwitchIntent(restoredSessionId)
    setRuntimeInteractiveSessionRequestId(restoredSessionId)
    const restoredDraft = memory?.draft ? cloneDraft(memory.draft) : { ...DEFAULT_DRAFT }
    const restoredDirectory = memory?.directory ?? null
    if (restoredDirectory) {
      useDirectoryStore.getState().setDirectory(restoredDirectory, { showOverlay: false })
    }
    set({
      currentSessionId: restoredSessionId,
      currentSessionDirectory: restoredSessionId ? restoredDirectory : null,
      newSessionDraft: restoredSessionId ? { ...DEFAULT_DRAFT } : restoredDraft,
      forkTransition: null,
      abortPromptSessionId: null,
      abortPromptExpiresAt: null,
      error: null,
      sessionAbortFlags: new Map(),
      queueAbortBlocks: new Map(),
      pendingChangesBarDismissed: new Map(),
      // Retained rows belong to the runtime that sent them; the new runtime
      // reads its own transcript from the store.
      retainedPendingUserMessages: new Map(),
      stagedMessageEdit: null,
      messageEditCommitting: null,
      pendingSendMessageIDs: new Map(),
    })
    useInputStore.getState().setActiveAttachmentDraft(
      restoredSessionId
        ? sessionDraftKey({ transportIdentity: getRuntimeTransportIdentity() }, restoredSessionId)
        : restoredDraft.open && restoredDraft.draftID
          ? newSessionDraftKey({ transportIdentity: getRuntimeTransportIdentity() }, restoredDraft.draftID)
          : null,
    )
    if (restoredSessionId) {
      setActiveSession(restoredDirectory ?? opencodeClient.getDirectory() ?? "", restoredSessionId)
    } else {
      setActiveSession("", "")
    }
  },

  // ---------------------------------------------------------------------------
  // openNewSessionDraft
  // ---------------------------------------------------------------------------
  openNewSessionDraft: (options) => {
    const projectsAtOpen = useProjectsStore.getState()
    const requestedProject = options?.selectedProjectId ? projectsAtOpen.projects.find((project) => project.id === options.selectedProjectId) : undefined
    const remoteProject = requestedProject?.hostId ? requestedProject
      : options?.directoryOverride === undefined && !options?.selectedProjectId ? projectsAtOpen.getActiveProject() : undefined
    if (remoteProject?.hostId) {
      const transport = getRuntimeTransportIdentity()
      const generation = getRuntimeGeneration()
      const selected = useSessionNavigationStore.getState().remoteSession
      const directory = options?.directoryOverride ?? (selected?.projectId === remoteProject.id ? selected.location.directory : remoteProject.path)
      void import('@/queries/remoteProjectQueries').then(async ({ ensureRemoteHostCatalog }) => {
        const catalog = await ensureRemoteHostCatalog()
        if (transport !== getRuntimeTransportIdentity() || generation !== getRuntimeGeneration()
          || useProjectsStore.getState().activeProjectId !== projectsAtOpen.activeProjectId) return
        if (!catalog.supported || catalog.hubId !== remoteProject.hubId || !catalog.projects.some((project) => project.id === remoteProject.id && project.hostId === remoteProject.hostId)) throw new Error('Remote Project is not referenced by the current Hub')
        useSessionNavigationStore.getState().openRemoteSession(remoteProject, { hubId: catalog.hubId, hostId: remoteProject.hostId, directory }, null, options)
      }).catch(() => console.warn('[remote-session] Unable to open remote draft'))
      return
    }
    useSessionNavigationStore.getState().clearRemoteSession()
    // Establishing create+prompt owns the draft identity. Rotating here would
    // clear draftSubmitting/draftEstablishing and allow a second createSession.
    if (useComposerSendStore.getState().shouldBlockNewSessionDraftOpen()) {
      return
    }
    const existingDraft = get().newSessionDraft
    // While a claim/create flight holds the draft, keep that identity — do not
    // rotate to a derived key for another project/plus click mid-submit.
    // Bail before any disarm: nothing is being switched away from here.
    if (existingDraft.draftSubmitting || existingDraft.draftEstablishing) {
      return
    }
    // Same boundary as setCurrentSession: announce before dropping the session so
    // session-scoped popups dismiss while their trigger is still mounted.
    announceSessionSwitchIntent(null)
    // Same disarm as a session switch — this path does not go through setCurrentSession.
    get().clearStagedMessageEdit()
    let projectsState = useProjectsStore.getState()
    const projects = projectsState.projects.filter((project) => !project.hostId)
    const availableWorktreesByProject = get().availableWorktreesByProject
    // Prefer the active conversation workspace over the directory store / last draft
    // target so Mod+N (and other unscoped "new session" entry points) land on Welcome
    // already switched to the project the user was just talking in.
    const conversationDirectory = normalizePath(get().currentSessionDirectory ?? null)
    const currentDirectory = normalizePath(useDirectoryStore.getState().currentDirectory ?? null)
    const persistedTarget = readPersistedDraftTarget()

    const explicitDirectory = options?.directoryOverride !== undefined
      ? normalizePath(options.directoryOverride)
      : null
    const inferredProjectFromDir = resolveDraftProjectForDirectory(projects, availableWorktreesByProject, explicitDirectory)
    const ensuredProject = options?.ensureProjectForDirectory && explicitDirectory && !inferredProjectFromDir
      ? projectsState.addProject(explicitDirectory)
      : null

    // addProject synchronously activates and persists the project. Re-read
    // before resolving draft defaults so this draft binds to the new entry.
    if (ensuredProject) {
      projectsState = useProjectsStore.getState()
    }
    const resolvedProjects = projectsState.projects.filter((project) => !project.hostId)
    const active = projectsState.getActiveProject()
    const activeProject = active?.hostId ? null : active
    const explicitProject = options?.selectedProjectId
      ? resolvedProjects.find((p) => p.id === options.selectedProjectId) ?? null
      : null

    const fallbackProject = (() => {
      if (activeProject) return activeProject
      if (projectsState.activeProjectId) return resolvedProjects.find((p) => p.id === projectsState.activeProjectId) ?? null
      return resolvedProjects[0] ?? null
    })()

    const persistedProjectById = persistedTarget?.projectId
      ? resolvedProjects.find((p) => p.id === persistedTarget.projectId) ?? null
      : null
    const persistedProjectByDir = resolveDraftProjectForDirectory(resolvedProjects, availableWorktreesByProject, persistedTarget?.directory ?? null)
    const conversationProject = resolveDraftProjectForDirectory(resolvedProjects, availableWorktreesByProject, conversationDirectory)
    const currentDirProject = resolveDraftProjectForDirectory(resolvedProjects, availableWorktreesByProject, currentDirectory)

    const selectedProject = (() => {
      if (explicitProject) return explicitProject
      if (explicitDirectory !== null) return ensuredProject ?? inferredProjectFromDir
      // Live conversation wins over directory-store / last-draft heuristics.
      if (conversationProject) return conversationProject
      // Preserve orphan-directory behavior: a known cwd that matches no project
      // must not silently inherit the active project.
      if (currentDirectory) return currentDirProject
      return persistedProjectByDir ?? persistedProjectById ?? fallbackProject
    })()

    if (projectsState.getActiveProject()?.hostId) {
      if (selectedProject) projectsState.setActiveProjectIdOnly(selectedProject.id)
      else useProjectsStore.setState({ activeProjectId: null })
    }

    const directory = (() => {
      if (explicitDirectory !== null) return explicitDirectory
      if (explicitProject) return normalizePath(explicitProject.path ?? null)
      // Keep the conversation directory (incl. worktree) when starting from a live session.
      if (conversationDirectory) return conversationDirectory
      if (currentDirectory) return currentDirectory
      if (persistedTarget?.directory) return persistedTarget.directory
      return normalizePath(selectedProject?.path ?? null)
    })()

    persistDraftTarget({ projectId: selectedProject?.id ?? null, directory })

    // Mirror sidebar "new session" behavior: switch the active project to the Welcome target.
    if (selectedProject && projectsState.activeProjectId !== selectedProject.id) {
      projectsState.setActiveProjectIdOnly(selectedProject.id)
    }

    // Stable ownerID from project (preferred) or normalized directory so close +
    // same-project reopen reuses the durable input-store body. Runtime isolation
    // remains on DraftKey.transportIdentity.
    const draftID = deriveNewSessionDraftID({
      projectId: selectedProject?.id ?? null,
      directory,
    })
    const draftKey = newSessionDraftKey({ transportIdentity: getRuntimeTransportIdentity() }, draftID)
    const existingDurableDraft = useInputStore.getState().getDraft(draftKey)

    const nextDraft: NewSessionDraftState = {
      open: true,
      draftID,
      selectedProjectId: selectedProject?.id ?? null,
      directoryOverride: directory,
      permissionAutoAcceptEnabled: options?.permissionAutoAcceptEnabled === true,
      pendingWorktreeRequestId: options?.pendingWorktreeRequestId ?? null,
      bootstrapPendingDirectory: normalizePath(options?.bootstrapPendingDirectory ?? null),
      preserveDirectoryOverride: options?.preserveDirectoryOverride === true,
      parentID: options?.parentID ?? null,
      title: options?.title,
      initialPrompt: options?.initialPrompt,
      syntheticParts: options?.syntheticParts,
      targetFolderId: options?.targetFolderId,
      submissionToken: existingDraft.open && existingDraft.draftID === draftID
        ? existingDraft.submissionToken
        : 0,
      draftSubmitting: false,
      draftEstablishing: false,
    }

    // Capture before clearing so right-side workspace panels can hide/restore
    // the same way session-to-session switches do via setCurrentSession().
    const previousSessionId = get().currentSessionId
    const previousDirectory = get().currentSessionDirectory

    set({
      newSessionDraft: {
        ...nextDraft,
      },
      currentSessionId: null,
      currentSessionDirectory: null,
      error: null,
    })
    setRuntimeInteractiveSessionRequestId(null)
    // Leave schedule/assistant exclusive surfaces so the welcome composer mounts.
    useUIStore.getState().setActiveMainTab('chat')

    // Workspace panels (context/subagent/file preview + right sidebar git/files)
    // are session-correlated. openNewSessionDraft bypasses setCurrentSession, so
    // it must call the same switch boundary or open panels bleed onto the draft.
    if (previousSessionId) {
      useUIStore.getState().syncWorkspacePanelsForSessionSwitch({
        previousSessionId,
        previousDirectory,
        nextSessionId: null,
        nextDirectory: null,
      })
    }

    writeRuntimeSessionMemory(runtimeMemoryKey(), { sessionId: null, directory, draft: nextDraft })
    useInputStore.getState().setActiveAttachmentDraft(draftKey)
    // Reopening a durable project/directory draft must keep body + attachments.
    // Only clear attachments when this is a fresh key (e.g. different project).
    if (!existingDurableDraft) {
      useInputStore.getState().clearAttachedFiles()
    }

    if (options?.initialPrompt) {
      useInputStore.getState().setPendingInputText(options.initialPrompt)
    }

    // Selection (last model ID / agent) is per Project. The provider catalog is
    // global — activateDirectory restores this Project's last pick without
    // refetching the catalog. Then re-apply the default cascade so a fresh
    // draft starts from defaults, not the previous session's live selection.
    const configDirectory = normalizePath(selectedProject?.path ?? null) ?? directory
    const normalizedConfigDirectory = selectedProject ? normalizePath(configDirectory) : null
    const openedDraftID = nextDraft.draftID
    const transportIdentity = getRuntimeTransportIdentity()
    void activateConfigForDirectory(configDirectory, { source: 'newSessionDraft' }).then(() => {
      const currentDraft = get().newSessionDraft
      const activeConfigDirectory = normalizePath(useConfigStore.getState().activeDirectoryKey)
      if (
        !currentDraft.open
        || currentDraft.draftID !== openedDraftID
        || getRuntimeTransportIdentity() !== transportIdentity
        || !normalizedConfigDirectory
        || activeConfigDirectory !== normalizedConfigDirectory
      ) return
      useConfigStore.getState().applyDefaultModelAgentSelection({
        projectDefaultModel: selectedProject?.defaultModel,
      })
    })

    if (directory && directory !== useDirectoryStore.getState().currentDirectory) {
      useDirectoryStore.getState().setDirectory(directory)
    }
  },

  // ---------------------------------------------------------------------------
  // closeNewSessionDraft
  // ---------------------------------------------------------------------------
  closeNewSessionDraft: () => {
    const nextDraft = cloneDraft(DEFAULT_DRAFT)
    set({
      newSessionDraft: nextDraft,
    })
    writeRuntimeSessionMemory(runtimeMemoryKey(), { draft: nextDraft })
  },

  setNewSessionDraftTarget: (target, options) => {
    let nextDirectory: string | null = null
    set((s) => {
      nextDirectory = normalizePath(target.directoryOverride ?? s.newSessionDraft.directoryOverride)
      // Explicit picks release the previous bootstrap target, which otherwise
      // takes precedence over directoryOverride. A newly discovered checkout
      // may need its own preservation until the catalog catches up.
      const force = options?.force === true
      return {
        newSessionDraft: {
          ...s.newSessionDraft,
          selectedProjectId: target.projectId ?? target.selectedProjectId ?? s.newSessionDraft.selectedProjectId,
          directoryOverride: target.directoryOverride ?? s.newSessionDraft.directoryOverride,
          ...(force
            ? {
                bootstrapPendingDirectory: null,
                preserveDirectoryOverride: options?.preserveDirectoryOverride ?? false,
              }
            : {}),
        },
      }
    })
    void activateConfigForDirectory(nextDirectory, { source: 'setNewSessionDraftTarget' })

    if (nextDirectory && nextDirectory !== useDirectoryStore.getState().currentDirectory) {
      useDirectoryStore.getState().setDirectory(nextDirectory)
    }
  },

  setDraftPreserveDirectoryOverride: (value) =>
    set((s) => {
      if (!s.newSessionDraft?.open) return s
      return { newSessionDraft: { ...s.newSessionDraft, preserveDirectoryOverride: value } }
    }),

  setDraftPermissionAutoAcceptEnabled: (enabled) =>
    set((s) => {
      if (!s.newSessionDraft?.open) return s
      return { newSessionDraft: { ...s.newSessionDraft, permissionAutoAcceptEnabled: enabled } }
    }),

  acknowledgeSessionAbort: (sessionId) =>
    set((s) => {
      const flags = new Map(s.sessionAbortFlags)
      const existing = flags.get(sessionId)
      if (existing) flags.set(sessionId, { ...existing, acknowledged: true })
      return { sessionAbortFlags: flags }
    }),

  beginQueueAbortBlock: (scope, durationMs = QUEUE_ABORT_BLOCK_FALLBACK_MS) => {
    const token = createUuid()
    const key = queueScopeKey(scope)
    set((state) => {
      const queueAbortBlocks = new Map(state.queueAbortBlocks)
      queueAbortBlocks.set(key, {
        token,
        expiresAt: Date.now() + durationMs,
        directory: scope.directory,
        sessionID: scope.sessionID,
      })
      return { queueAbortBlocks }
    })
    return token
  },

  clearQueueAbortBlock: (scope, token) =>
    set((state) => {
      const key = queueScopeKey(scope)
      if (state.queueAbortBlocks.get(key)?.token !== token) return state
      const queueAbortBlocks = new Map(state.queueAbortBlocks)
      queueAbortBlocks.delete(key)
      return { queueAbortBlocks }
    }),

  pruneQueueAbortBlocks: (now = Date.now()) =>
    set((state) => {
      let queueAbortBlocks: Map<string, QueueAbortBlock> | undefined
      for (const [key, block] of state.queueAbortBlocks) {
        if (block.expiresAt > now) continue
        if (!queueAbortBlocks) queueAbortBlocks = new Map(state.queueAbortBlocks)
        queueAbortBlocks.delete(key)
      }
      return queueAbortBlocks ? { queueAbortBlocks } : state
    }),

  releaseQueueAbortBlocksForServerIdle: (directory, sessionID) =>
    set((state) => {
      let queueAbortBlocks: Map<string, QueueAbortBlock> | undefined
      const now = Date.now()
      for (const [key, block] of state.queueAbortBlocks) {
        if (block.directory !== directory || block.sessionID !== sessionID) continue
        if (block.expiresAt <= now) continue
        if (!queueAbortBlocks) queueAbortBlocks = new Map(state.queueAbortBlocks)
        queueAbortBlocks.delete(key)
      }
      return queueAbortBlocks ? { queueAbortBlocks } : state
    }),

  clearAbortPrompt: () => set({ abortPromptSessionId: null, abortPromptExpiresAt: null }),

  armAbortPrompt: (durationMs = 5000) => {
    const { currentSessionId } = get()
    if (!currentSessionId) return null
    const expiresAt = Date.now() + durationMs
    set({ abortPromptSessionId: currentSessionId, abortPromptExpiresAt: expiresAt })
    return expiresAt
  },

  clearError: () => set({ error: null }),

  markSessionAsYuriCreated: (sessionId) =>
    set((s) => {
      const next = new Set(s.webUICreatedSessions)
      next.add(sessionId)
      return { webUICreatedSessions: next }
    }),

  isYuriCreatedSession: (sessionId) => get().webUICreatedSessions.has(sessionId),

  getContextUsage: (contextLimit: number, outputLimit: number) => {
    if (get().newSessionDraft?.open) return null
    const sessionId = get().currentSessionId
    if (!sessionId) return null

    const messages = getSyncMessages(sessionId)
    if (messages.length === 0) return null

    // A compaction row newer than the last token-bearing assistant resets the
    // baseline: pre-compaction counts no longer describe the live context
    // window, so usage stays unknown until a post-compaction assistant
    // publishes tokens.
    const baseline = scanContextTokenBaseline(messages, (messageId) => getSyncParts(messageId))
    return buildSessionContextUsage(baseline, contextLimit, outputLimit)
  },

  initializeNewYuriSession: () => {
    // Stub — was a no-op in old store
  },

  setWorktreeMetadata: (sessionId, metadata) => {
    // Write to authoritative session-worktree-store
    if (metadata) {
      useSessionWorktreeStore.getState().setAttachment(sessionId, {
        worktreeRoot: metadata.worktreeRoot ?? metadata.path ?? null,
        cwd: metadata.path ?? null,
        branch: metadata.branch ?? null,
        headState: metadata.headState ?? (metadata.branch ? 'branch' : 'detached'),
        worktreeStatus: metadata.worktreeStatus ?? 'ready',
        worktreeSource: metadata.worktreeSource ?? null,
        legacy: false,
        degraded: false,
      })
    } else {
      useSessionWorktreeStore.getState().clearAttachment(sessionId)
    }
    // Also keep local map for backward compatibility
    set((s) => {
      const map = new Map(s.worktreeMetadata)
      if (metadata) map.set(sessionId, metadata)
      else map.delete(sessionId)
      return { worktreeMetadata: map }
    })
  },

  overrideNewSessionDraftTarget: (options) => {
    let nextDirectory: string | null = null
    set((s) => {
      const nextDraft = { ...s.newSessionDraft, ...options }
      nextDirectory = normalizePath(
        typeof nextDraft.directoryOverride === "string" ? nextDraft.directoryOverride : null,
      )
      return { newSessionDraft: nextDraft }
    })
    void activateConfigForDirectory(nextDirectory, { source: 'overrideNewSessionDraftTarget' })

    if (nextDirectory && nextDirectory !== useDirectoryStore.getState().currentDirectory) {
      useDirectoryStore.getState().setDirectory(nextDirectory)
    }
  },

  resolvePendingDraftWorktreeTarget: (requestId, directory, options) =>
    set((s) => {
      if (!s.newSessionDraft?.open || s.newSessionDraft.pendingWorktreeRequestId !== requestId) return s
      return {
        newSessionDraft: {
          ...s.newSessionDraft,
          selectedProjectId: (options as Record<string, unknown> | undefined)?.projectId as string ?? s.newSessionDraft.selectedProjectId ?? null,
          directoryOverride: normalizePath(directory),
          pendingWorktreeRequestId: null,
          bootstrapPendingDirectory: normalizePath((options as Record<string, unknown> | undefined)?.bootstrapPendingDirectory as string ?? s.newSessionDraft.bootstrapPendingDirectory ?? null),
          preserveDirectoryOverride: ((options as Record<string, unknown> | undefined)?.preserveDirectoryOverride ?? true) as boolean,
        },
      }
    }),

  setDraftBootstrapPendingDirectory: (directory) =>
    set((s) => {
      if (!s.newSessionDraft?.open) return s
      return { newSessionDraft: { ...s.newSessionDraft, bootstrapPendingDirectory: normalizePath(directory) } }
    }),

  setPendingDraftWorktreeRequest: (requestId) =>
    set((s) => {
      if (!s.newSessionDraft?.open) return s
      return { newSessionDraft: { ...s.newSessionDraft, pendingWorktreeRequestId: requestId } }
    }),

  getWorktreeMetadata: (sessionId) => get().worktreeMetadata.get(sessionId),

  dismissPendingChangesBar: (sessionId, signature) => {
    const map = new Map(get().pendingChangesBarDismissed);
    if (signature === null) {
      map.delete(sessionId);
    } else {
      map.set(sessionId, signature);
    }
    set({ pendingChangesBarDismissed: map });
  },

  // ---------------------------------------------------------------------------
  // sendMessage — calls SDK, reads domain data from sync
  // ---------------------------------------------------------------------------
  // Armed UI flows submit the objective through OpenCode's native /goal command.
  sendMessage: async (
    content: string,
    providerID: string,
    modelID: string,
    agent?: string,
    attachments?: AttachedFile[],
    agentMentionName?: string,
    additionalParts?: Array<{ text: string; attachments?: AttachedFile[]; synthetic?: boolean }>,
    variant?: string,
    inputMode?: "normal" | "shell",
    options?: SendMessageOptions,
  ) => {
    const stagedMessageEdit = get().stagedMessageEdit
    const requestedSessionId = options?.sessionId ?? get().currentSessionId
    // OpenCode rejects revert while the session is busy (HTTP 409).
    // Keep `messageEditCommitting` painted, interrupt → idle → commit old tail,
    // then dispatch the replacement. Waiting is expected UX for edit commit.
    const pendingStagedEdit =
      options?.commitStagedMessageEdit
      && stagedMessageEdit
      && stagedMessageEdit.sessionId === requestedSessionId
        ? stagedMessageEdit
        : null

    // Clear non-Git changed-files bar on new user message for current session
    const sid = options?.sessionId ?? get().currentSessionId;
    if (sid) {
      const map = new Map(get().pendingChangesBarDismissed);
      map.delete(sid);
      set({ pendingChangesBarDismissed: map });
    }

    const draft = options?.draftSubmission?.draft ?? get().newSessionDraft
    const trimmedAgent = typeof agent === "string" && agent.trim().length > 0 ? agent.trim() : undefined

    const goalArm = !options?.preservePrimaryContext && inputMode !== "shell" && content.trim().length > 0
      ? options?.draftSubmission?.goalArm ?? useSessionGoalArmStore.getState()
      : { armed: false, objectiveOverride: null }
    const goalArmed = goalArm.armed
    if (goalArmed) content = `/goal ${goalArm.objectiveOverride?.trim() || content}`

    // ---- New session from draft ----
    if (!options?.sessionId && draft?.open) {
      // Combined admission cannot install an explicit deny before its first prompt executes.
      const canUseCombined =
        draft.permissionAutoAcceptEnabled === true &&
        inputMode !== "shell" &&
        !content.trimStart().startsWith("/") &&
        !options?.delivery &&
        getRegisteredRuntimeAPIs()?.conversations?.createWithPrompt;

      if (canUseCombined) {
        await handleCombinedDraftSend({
          content,
          providerID,
          modelID,
          agent: trimmedAgent,
          agentMentionName,
          variant,
          attachments,
          additionalParts,
          messageID: options?.messageID,
          draftSubmission: options?.draftSubmission,
          onSessionReady: options?.onDraftSessionSent,
          onDraftMoved: options?.onDraftMoved,
        })
        return
      }

      const fallbackMessageID = options?.messageID ?? draft.pendingUserMessage?.info.id ?? ascendingId("msg")
      const fallbackAdditionalParts = draft.syntheticParts?.length ? [...(additionalParts || []), ...draft.syntheticParts] : additionalParts
      const fallbackPendingMessage = createPendingUserMessagePresentation({
        messageID: fallbackMessageID,
        sessionID: "draft:pending",
        providerID,
        modelID,
        agent: trimmedAgent,
        text: content,
        attachments,
        additionalParts: fallbackAdditionalParts,
        agentMentionName,
      })
      const materialized = await materializeClaimedDraftSession({
        providerID,
        modelID,
        agent: trimmedAgent,
        variant,
      }, fallbackPendingMessage, options?.draftSubmission)
      if (!materialized) throw new Error("Failed to create session")
      const { materialized: createdDraftSession, claim } = materialized

      const mergedAdditionalParts = createdDraftSession.syntheticParts?.length
        ? [...(additionalParts || []), ...createdDraftSession.syntheticParts]
        : additionalParts

      const files = attachments?.map((a) => ({
        type: "file" as const,
        mime: a.mimeType,
        url: a.dataUrl,
        filename: a.filename,
      }))

      try {
        assertDraftSubmissionRuntime(claim)
        await routeMessage({
        sessionId: createdDraftSession.sessionId,
        directory: createdDraftSession.directory,
        content,
        providerID,
        modelID,
        agent: createdDraftSession.agent,
        agentMentionName,
        variant,
        inputMode,
        files,
        delivery: options?.delivery,
        messageID: fallbackMessageID,
        optimisticParts: fallbackPendingMessage.parts,
        preserveOptimisticOnAmbiguous: options?.preserveOptimisticOnAmbiguous,
        onSendConfirmed: options?.onSendConfirmed,
        assertRuntime: () => assertDraftSubmissionRuntime(claim),
        additionalParts: !mergedAdditionalParts && !createdDraftSession.workspaceContext ? undefined : [
          ...(mergedAdditionalParts ?? []).map((p) => ({
            text: p.text,
            synthetic: p.synthetic,
            files: p.attachments?.map((a: AttachedFile) => ({
              type: "file" as const,
              mime: a.mimeType,
              url: a.dataUrl,
              filename: a.filename,
            })),
          })),
          ...(createdDraftSession.workspaceContext ? [{ text: createdDraftSession.workspaceContext, synthetic: true }] : []),
        ],
        })
        await finalizeClaimedDraftOwnership(claim, createdDraftSession.sessionId, "consume")
        options?.onDraftSessionSent?.(createdDraftSession.sessionId, createdDraftSession.directory)
      } catch (error) {
        if (
          sameRuntimeCapture(useInputStore.getState().captureDraftRuntime(), claim.runtime)
          && !(options?.preserveOptimisticOnAmbiguous && getSendFailureKind(error) === 'ambiguous-dispatched')
        ) {
          get().clearRetainedPendingUserMessages(createdDraftSession.sessionId, [fallbackMessageID])
        }
        await preserveClaimedDraft(claim, createdDraftSession.sessionId, options?.onDraftMoved)
        throw error
      } finally {
        get().clearMessageSending(createdDraftSession.sessionId, fallbackMessageID)
      }
      if (get().currentSessionId === createdDraftSession.sessionId) promoteProjectForConversation(createdDraftSession.directory, get().availableWorktreesByProject,
        getSyncSessions(createdDraftSession.directory ?? undefined).find((session) => session.id === createdDraftSession.sessionId)
          ?? useGlobalSessionsStore.getState().sessionsByDirectory.get(createdDraftSession.directory ?? '')?.find((session) => session.id === createdDraftSession.sessionId))
      if (goalArmed && useSessionGoalArmStore.getState() === goalArm) useSessionGoalArmStore.getState().consume()
      return
    }

    // ---- Existing session ----
    const targetSessionId = options?.sessionId ?? get().currentSessionId
    const sessionAgentSelection = targetSessionId
      ? useSelectionStore.getState().getSessionAgentSelection(targetSessionId)
      : null
    const configState = useConfigStore.getState()
    const configAgentName = options?.preservePrimaryContext ? undefined : configState.currentAgentName
    const effectiveAgent = resolveAgentSendIdentity(
      configState.agents,
      trimmedAgent || sessionAgentSelection || configAgentName || undefined,
    )

    if (targetSessionId) {
      useSelectionStore.getState().saveSessionModelSelection(targetSessionId, providerID, modelID, undefined,
        options?.preservePrimaryContext ? { rememberAsDefault: false } : undefined)
    }

    if (targetSessionId && effectiveAgent) {
      useSelectionStore.getState().saveSessionAgentSelection(targetSessionId, effectiveAgent)
      useSelectionStore.getState().saveAgentModelForSession(targetSessionId, effectiveAgent, providerID, modelID)
      useSelectionStore.getState().saveAgentModelVariantForSession(targetSessionId, effectiveAgent, providerID, modelID, variant)
    }

    if (targetSessionId) {
      const viewportState = useViewportStore.getState()
      const memState = getViewportSessionMemory(targetSessionId)
      if (!memState || !memState.lastUserMessageAt) {
        const newMemState = new Map(viewportState.sessionMemoryState)
        newMemState.set(viewportSessionKey(targetSessionId), {
          viewportAnchor: 0,
          isStreaming: false,
          lastAccessedAt: Date.now(),
          backgroundMessageCount: 0,
          ...memState,
          lastUserMessageAt: Date.now(),
        })
        useViewportStore.setState({ sessionMemoryState: newMemState })
      }
    }

    const currentSessionDirectory = targetSessionId
      ? normalizePath(options?.directoryHint) ?? normalizePath(get().getDirectoryForSession(targetSessionId))
      : null
    if (targetSessionId && !options?.ticket && options?.delivery !== 'queue') {
      markPendingUserSendAnimation(targetSessionId)
    }
    if (targetSessionId) {
      unarchiveSessionOnSend(targetSessionId)
      unsettleSessionOnSend(targetSessionId)
    }

    const files = attachments?.map((a) => ({
      type: "file" as const,
      mime: a.mimeType,
      url: a.dataUrl,
      filename: a.filename,
    }))

    // Commit the edited target + old forward tail while still idle, then send.
    // `messageEditCommitting` stays set through interrupt/stage/commit (ChatInput
    // paints it before calling sendMessage).
    const editTransport = getRuntimeTransportIdentity()
    const editGeneration = getRuntimeGeneration()
    const isEditRuntimeCurrent = () => editTransport === getRuntimeTransportIdentity() && editGeneration === getRuntimeGeneration()
    if (pendingStagedEdit) {
      try {
        await commitMessageEdit(pendingStagedEdit.sessionId, pendingStagedEdit.messageId, {
          directory: currentSessionDirectory ?? undefined,
        })
        if (!isEditRuntimeCurrent()) {
          throw new Error("Session history mutation aborted because the runtime changed")
        }
        if (get().stagedMessageEdit === pendingStagedEdit) {
          set({ stagedMessageEdit: null })
        }
      } catch (error) {
        // A stale completion must not clear a newer runtime's editing indicator.
        if (isEditRuntimeCurrent()) {
          get().endMessageEditCommit(pendingStagedEdit.sessionId, pendingStagedEdit.messageId)
        }
        throw error
      }
    }

    try {
      await routeMessage({
        sessionId: targetSessionId || "",
        directory: currentSessionDirectory,
        content,
        providerID,
        modelID,
        agent: effectiveAgent,
        agentMentionName,
        variant,
        inputMode,
        files,
        delivery: pendingStagedEdit ? 'steer' : options?.delivery,
        messageID: options?.messageID,
        ticket: options?.ticket,
        preserveOptimisticOnAmbiguous: options?.preserveOptimisticOnAmbiguous,
        onSendConfirmed: options?.onSendConfirmed,
        additionalParts: additionalParts?.map((p) => ({
          text: p.text,
          synthetic: p.synthetic,
          files: p.attachments?.map((a) => ({
            type: "file" as const,
            mime: a.mimeType,
            url: a.dataUrl,
            filename: a.filename,
          })),
        })),
      })
    } finally {
      // Replacement path ends the "editing" paint whether send succeeds or fails.
      // On success the old tail is already gone; on send failure the composer draft
      // still holds the replacement text for an ordinary resend.
      if (pendingStagedEdit && isEditRuntimeCurrent()) {
        get().endMessageEditCommit(pendingStagedEdit.sessionId, pendingStagedEdit.messageId)
      }
    }

    if (!options?.preservePrimaryContext) {
      promoteProjectForConversation(currentSessionDirectory, get().availableWorktreesByProject,
        getSyncSessions(currentSessionDirectory ?? undefined).find((session) => session.id === targetSessionId)
          ?? useGlobalSessionsStore.getState().sessionsByDirectory.get(currentSessionDirectory ?? '')?.find((session) => session.id === targetSessionId))
    }
    if (goalArmed) useSessionGoalArmStore.getState().consume()
  },

  // ---------------------------------------------------------------------------
  // createSession
  // ---------------------------------------------------------------------------
  createSession: async (title, directoryOverride, parentID, metadata) => {
    const draft = get().newSessionDraft
    const targetFolderId = draft.targetFolderId
    const hadDraft = draft.open
    const draftSnapshot = hadDraft ? { ...draft } : null

    get().closeNewSessionDraft()

    try {
      const dir = directoryOverride ?? opencodeClient.getDirectory()
      if (dir && get().availableWorktrees.some((entry) => entry.path === dir && entry.relativePath)) {
        await waitForWorktreeBootstrapIfConfigured(dir)
      }
      const session = await createSessionAction(title, dir, parentID ?? null, metadata)
      if (!session) {
        if (draftSnapshot && !get().newSessionDraft.open && !get().currentSessionId) {
          set({ newSessionDraft: { ...draftSnapshot, draftSubmitting: false, draftEstablishing: false } })
          writeRuntimeSessionMemory(runtimeMemoryKey(), { draft: { ...draftSnapshot, draftSubmitting: false, draftEstablishing: false } })
        }
        return null
      }

      if (targetFolderId) {
        const scopeKey = directoryOverride || get().lastLoadedDirectory || session.directory
        if (scopeKey) {
          useSessionFoldersStore.getState().addSessionToFolder(scopeKey, targetFolderId, session.id)
        }
      }

      return session
    } catch (e) {
      console.error("[session-ui-store] createSession failed", e)
      if (draftSnapshot && !get().newSessionDraft.open && !get().currentSessionId) {
        set({ newSessionDraft: { ...draftSnapshot, draftSubmitting: false, draftEstablishing: false } })
        writeRuntimeSessionMemory(runtimeMemoryKey(), { draft: { ...draftSnapshot, draftSubmitting: false, draftEstablishing: false } })
      }
      return null
    }
  },

  // ---------------------------------------------------------------------------
  // deleteSession — calls SDK, SSE event updates child store
  // ---------------------------------------------------------------------------
  deleteSession: (id) => deleteSessionAction(id),

  deleteSessions: async (ids) => {
    const deletedIds: string[] = []
    const failedIds: string[] = []
    for (const id of ids) {
      const ok = await deleteSessionAction(id)
      if (ok) deletedIds.push(id)
      else failedIds.push(id)
    }
    return { deletedIds, failedIds }
  },

  archiveSession: (id) => archiveSessionAction(id),

  archiveSessions: async (ids) => {
    const archivedIds: string[] = []
    const failedIds: string[] = []
    for (const id of ids) {
      const ok = await archiveSessionAction(id)
      if (ok) archivedIds.push(id)
      else failedIds.push(id)
    }
    return { archivedIds, failedIds }
  },

  // ---------------------------------------------------------------------------
  // updateSessionTitle — calls SDK, SSE event updates child store
  // ---------------------------------------------------------------------------
  updateSessionTitle: async (sessionId, title) => {
    await updateSessionTitleAction(sessionId, title)
  },

  // requestSessionSmartTitle — metadata titleRefresh.requestedAt triggers server generation
  requestSessionSmartTitle: async (sessionId) => {
    await requestSessionSmartTitleAction(sessionId)
  },

  shareSession: async (sessionId) => {
    return shareSessionAction(sessionId)
  },

  unshareSession: async (sessionId) => {
    return unshareSessionAction(sessionId)
  },

  // ---------------------------------------------------------------------------
  // revertToMessage — delegates to session-actions (single implementation)
  // ---------------------------------------------------------------------------
  revertToMessage: async (sessionId, messageId, options) => {
    // Successful stage is marker-only. The action owns targeted recovery for
    // an authoritative MessageNotFoundError, preserving conversation order.
    try {
      await revertToMessageAction(sessionId, messageId, options?.directory)
    } catch (error) {
      await notifyRevertFailure(error)
      throw error
    }
  },

  editMessagePreservingChanges: async (sessionId, messageId, snapshot) => {
    // Stage only after the draft commit succeeds so a failed restore cannot
    // leave a staged edit pointing at an unchanged composer.
    await stageMessageEdit(sessionId, messageId, snapshot)
    set({ stagedMessageEdit: { sessionId, messageId } })
  },

  // ---------------------------------------------------------------------------
  // handleSlashUndo — reads from sync, records history for redo
  // ---------------------------------------------------------------------------
  handleSlashUndo: async (sessionId) => {
    const messages = getSyncMessages(sessionId)
    const sessions = getSyncSessions()
    const currentSession = sessions.find((s) => s.id === sessionId)

    const revertToId = currentSession?.revert?.messageID
    const targetMessage = resolveRevertUndoTarget(messages, revertToId)
    if (!targetMessage) return

    // Read target message parts BEFORE calling revertToMessage.
    // revertToMessage optimistically deletes messages from the sync store
    // before the API call, so getSyncParts must run first.
    const targetParts = getSyncParts(targetMessage.id)
    const textPart = targetParts.find((p: Part) => p.type === "text") as TextPart | undefined
    const preview = textPart?.text
      ? String(textPart.text).slice(0, 50) + (textPart.text.length > 50 ? "..." : "")
      : "[No text]"

    // revertToMessage handles the redo stack push internally
    try {
      await get().revertToMessage(sessionId, targetMessage.id)
    } catch (error) {
      if (isSessionRevertBusyError(error)) return
      throw error
    }

    const { toast } = await import("sonner")
    const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
    const { dictionary } = useI18nStore.getState()
    toast.success(formatMessage(dictionary, "chat.revert.toast.undo", { preview }))
  },

  // ---------------------------------------------------------------------------
  // handleSlashRedo — moves the authoritative revert marker forward
  // ---------------------------------------------------------------------------
  handleSlashRedo: async (sessionId, options) => {
    if (options?.fullUnrevert) {
      const { unrevertSession } = await import("./session-actions")
      try {
        await unrevertSession(sessionId)
      } catch (error) {
        await notifyRevertFailure(error)
        throw error
      }
      const { toast } = await import("sonner")
      const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
      const { dictionary } = useI18nStore.getState()
      toast.success(formatMessage(dictionary, "chat.revert.toast.restored"))
      return
    }

    const sessions = getSyncSessions()
    const currentSession = sessions.find((s) => s.id === sessionId)
    const revertToId = currentSession?.revert?.messageID
    if (!revertToId) return

    const messages = getSyncMessages(sessionId)
    const targetMessage = resolveRevertRedoTarget(messages, revertToId)

    if (targetMessage) {
      try {
        await get().revertToMessage(sessionId, targetMessage.id, { skipRedoPush: true })
      } catch (error) {
        if (isSessionRevertBusyError(error)) return
        throw error
      }
      const { toast } = await import("sonner")
      const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
      const { dictionary } = useI18nStore.getState()
      toast.success(formatMessage(dictionary, "chat.revert.toast.redo"))
      return
    }

    try {
      await unrevertSessionAction(sessionId)
    } catch (error) {
        await notifyRevertFailure(error)
      throw error
    }
    const { toast } = await import("sonner")
    const { useI18nStore, formatMessage } = await import("@/lib/i18n/store")
    const { dictionary } = useI18nStore.getState()
    toast.success(formatMessage(dictionary, "chat.revert.toast.restored"))
  },

  // ---------------------------------------------------------------------------
  // forkFromMessage — delegates to session-actions (handles text + sidebar)
  // ---------------------------------------------------------------------------
  forkFromMessage: async (sessionId, messageId, options) => {
    const activeTransition = get().forkTransition
    console.info("[session-fork] forkFromMessage invoked", {
      sessionId,
      messageId,
      activeOperationId: activeTransition?.operationId ?? null,
      activeStage: activeTransition?.stage ?? null,
    })
    if (activeTransition) {
      console.warn("[session-fork] forkFromMessage skipped because a transition is active", {
        sessionId,
        messageId,
        activeOperationId: activeTransition.operationId,
        activeSourceSessionId: activeTransition.sourceSessionId,
        activeStage: activeTransition.stage,
      })
      return
    }
    // Title is best-effort for the success toast. Cold start may only have the
    // session in the global index — forkSession hydrates the live child store.
    const existingSession = resolveForkSourceSessionSnapshot(sessionId)
    const operationId = ++nextForkOperationId

    try {
      const directory = options?.directory
        ?? get().getDirectoryForSession(sessionId)
        ?? opencodeClient.getDirectory()
        ?? ""
      if (!directory) {
        console.warn("[session-fork] forkFromMessage missing directory", {
          sessionId,
          messageId,
        })
        await notifyForkFailure()
        return
      }
      console.info("[session-fork] forkFromMessage starting transition", {
        operationId,
        sessionId,
        messageId,
        hasDirectory: Boolean(directory),
        hasLocalSnapshot: Boolean(existingSession),
      })
      set({
        forkTransition: {
          operationId,
          sourceSessionId: sessionId,
          targetSessionId: null,
          directory,
          stage: "preparing",
        },
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const completed = await forkSessionAction(sessionId, operationId, messageId, directory)
      if (!completed) {
        console.warn("[session-fork] forkFromMessage ended before completion", {
          operationId,
          sessionId,
          messageId,
        })
        return
      }

      console.info("[session-fork] forkFromMessage completed", {
        operationId,
        sessionId,
        messageId,
      })
      await notifyForkSuccess(existingSession?.title)
    } catch (error) {
      console.error("[session-fork] forkFromMessage failed", {
        operationId,
        sessionId,
        messageId,
        error,
      })
      await notifyForkFailure()
    } finally {
      set((state) => state.forkTransition?.operationId === operationId
        ? { forkTransition: null }
        : state)
    }
  },

  forkCurrentSession: async (sessionId) => {
    const activeTransition = get().forkTransition
    console.info("[session-fork] forkCurrentSession invoked", {
      sessionId,
      activeOperationId: activeTransition?.operationId ?? null,
      activeStage: activeTransition?.stage ?? null,
    })
    if (activeTransition) {
      console.warn("[session-fork] forkCurrentSession skipped because a transition is active", {
        sessionId,
        activeOperationId: activeTransition.operationId,
        activeSourceSessionId: activeTransition.sourceSessionId,
        activeStage: activeTransition.stage,
      })
      return
    }
    const existingSession = resolveForkSourceSessionSnapshot(sessionId)
    const operationId = ++nextForkOperationId

    try {
      const directory = get().getDirectoryForSession(sessionId)
        ?? opencodeClient.getDirectory()
        ?? ""
      if (!directory) {
        console.warn("[session-fork] forkCurrentSession missing directory", {
          sessionId,
        })
        await notifyForkFailure()
        return
      }
      console.info("[session-fork] forkCurrentSession starting transition", {
        operationId,
        sessionId,
        hasDirectory: Boolean(directory),
        hasLocalSnapshot: Boolean(existingSession),
      })
      set({
        forkTransition: {
          operationId,
          sourceSessionId: sessionId,
          targetSessionId: null,
          directory,
          stage: "preparing",
        },
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      const completed = await forkSessionAction(sessionId, operationId)
      if (!completed) {
        console.warn("[session-fork] forkCurrentSession ended before completion", {
          operationId,
          sessionId,
        })
        return
      }

      console.info("[session-fork] forkCurrentSession completed", {
        operationId,
        sessionId,
      })
      await notifyForkSuccess(existingSession?.title)
    } catch (error) {
      console.error("[session-fork] forkCurrentSession failed", {
        operationId,
        sessionId,
        error,
      })
      await notifyForkFailure()
    } finally {
      set((state) => state.forkTransition?.operationId === operationId
        ? { forkTransition: null }
        : state)
    }
  },

  // ---------------------------------------------------------------------------
  // Data access helpers — read from sync
  // ---------------------------------------------------------------------------
  getSessionsByDirectory: (directory) => {
    const nd = normalizePath(directory)
    if (!nd) return []
    const sessions = getAllSyncSessions()
    return sessions.filter((s) => resolveDirectoryKey(s) === nd)
  },

  getAuthoritativeDirectoryForSession: (sessionId) => {
    const resolved = resolveSessionDirectory(
      sessionId,
      (sid) => get().worktreeMetadata.get(sid),
      { includeRuntimeMemory: false },
    )
    if (resolved) return resolved
    const globalStore = useGlobalSessionsStore.getState()
    const globalSession = [...globalStore.activeSessions, ...globalStore.archivedSessions]
      .find((s) => s.id === sessionId)
    return globalSession ? resolveGlobalSessionDirectory(globalSession) : null
  },

  getDirectoryForSession: (sessionId) => {
    const movedDirectory = movedSessionDirectory(sessionId)
    if (movedDirectory) return movedDirectory
    if (sessionId === get().currentSessionId && get().currentSessionDirectory) {
      return get().currentSessionDirectory
    }
    const resolved = resolveSessionDirectory(sessionId, (sid) => get().worktreeMetadata.get(sid))
    if (resolved) return resolved
    return get().getAuthoritativeDirectoryForSession(sessionId)
  },

  getLastUserChoice: (sessionId) => {
    const directory = get().getDirectoryForSession(sessionId) ?? undefined
    const messages = getSyncMessages(sessionId, directory)
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i] as Message & {
        model?: { providerID?: string; modelID?: string; variant?: string }
        variant?: string
        mode?: string
      }
      if (message.role !== "user") {
        continue
      }

      const providerID = typeof message.model?.providerID === "string" && message.model.providerID.trim().length > 0
        ? message.model.providerID
        : undefined
      const modelID = typeof message.model?.modelID === "string" && message.model.modelID.trim().length > 0
        ? message.model.modelID
        : undefined
      const agent = typeof message.agent === "string" && message.agent.trim().length > 0
        ? message.agent
        : (typeof message.mode === "string" && message.mode.trim().length > 0 ? message.mode : undefined)
      // OpenCode 1.4.0 moved variant from top-level to model.variant.
      // Prefer the new location, fall back to the legacy one for older servers.
      const variantCandidate = message.model?.variant ?? message.variant
      const variant = typeof variantCandidate === "string" && variantCandidate.trim().length > 0
        ? variantCandidate
        : undefined

      return {
        id: typeof message.id === "string" ? message.id : undefined,
        agent,
        providerID,
        modelID,
        variant,
      }
    }
    return null
  },

  getCurrentAgent: (sessionId) => {
    return useSelectionStore.getState().sessionAgentSelections.get(sessionId) ?? undefined
  },

  debugSessionMessages: async (sessionId) => {
    const msgs = getSyncMessages(sessionId)
    const sessions = getSyncSessions()
    const session = sessions.find((s) => s.id === sessionId)
    console.log(`Debug session ${sessionId}:`, {
      session,
      messageCount: msgs.length,
      messages: msgs.map((m) => ({
        id: m.id,
        role: m.role,
        tokens: m.role === "assistant" ? m.tokens : undefined,
      })),
    })
  },

  pollForTokenUpdates: () => {
    // Handled by sync system's SSE stream
  },

  setSessionDirectory: (sessionId, directory) => {
    const normalized = normalizePath(directory)
    if (sessionId === get().currentSessionId) {
      set({ currentSessionDirectory: normalized })
      writeRuntimeSessionMemory(runtimeMemoryKey(), { sessionId, directory: normalized })
    }
  },

}))

setSessionOpener((sessionID, directory) => {
  useSessionUIStore.getState().setCurrentSession(sessionID, directory)
})

// Write-through persist of the worktree map whenever discovery refreshes it.
// Reference-equality guard filters hot session updates; the serialized
// comparison avoids redundant localStorage writes when the Map reference
// changed but the content is identical (e.g., re-discovery that found the
// same worktrees).
let lastPersistedWorktreeSerialized = ''
useSessionUIStore.subscribe((state, prev) => {
  if (state.availableWorktreesByProject !== prev.availableWorktreesByProject) {
    const serialized = JSON.stringify([...state.availableWorktreesByProject.entries()])
    if (serialized !== lastPersistedWorktreeSerialized) {
      lastPersistedWorktreeSerialized = serialized
      persistWorktreeMap(serialized)
    }
  }
})
