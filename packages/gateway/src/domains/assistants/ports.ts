import { Context } from 'effect';
import type { ExecutionTarget } from '../../core/types.ts';
import type { CustomizationSkill } from '../gui-customization/session-skill.ts';
import type { FleetSkillAdapter } from '../gui-customization/fleet.ts';
import type { ScriptRunOutcome, ScriptRunner } from '../scripts/contract.ts';
import type { YuriPluginHostService } from '../../plugins/plugin-host.ts';
import type { CreateChatCompletionFn } from './harness-types.ts';
import type { ContactTool } from './progressive-tools.ts';

/**
 * Host integration seams. Every port is optional; an absent port makes the owning
 * operation fail visibly instead of inventing an empty or successful result.
 */
export interface ContactReplyInput {
  readonly assistant: Record<string, unknown>;
  readonly turnId: string;
  readonly parts: ReadonlyArray<Record<string, unknown>>;
  readonly history: ReadonlyArray<Record<string, unknown>>;
  readonly summary: string | null;
  readonly tools: ReadonlyArray<ContactTool>;
  readonly signal: AbortSignal;
}

/** Explicit test/override contact executor; production runs the built-in Contact Harness via `createChatCompletion`. */
export interface AssistantExecutorPort {
  readonly reply: (input: ContactReplyInput) => Promise<{ readonly bubbles: ReadonlyArray<string> }>;
}

export interface AssistantSessionsPort {
  readonly create: (input: {
    assistantId: string;
    directory: string;
    providerID: string;
    modelID: string;
    agent: string | null;
    variant: string | null;
  }) => Promise<{ sessionId: string }>;
  readonly exists: (sessionId: string, directory: string) => Promise<boolean>;
  readonly compact: (sessionId: string) => Promise<void>;
  readonly abort: (sessionId: string) => Promise<void>;
  readonly prompt: (input: {
    sessionId: string;
    directory: string;
    messageId: string;
    parts: ReadonlyArray<Record<string, unknown>>;
  }) => Promise<void>;
  readonly history: (sessionId: string, query: Record<string, string>) => Promise<Record<string, unknown>>;
}

export interface AssistantRemotePort {
  readonly hubId: string;
  readonly send: (
    target: ExecutionTarget,
    input: { assistantId: string; messageId: string; parts: ReadonlyArray<Record<string, unknown>> },
  ) => Promise<{ sessionId: string; directory?: string }>;
}

export interface AssistantScheduledTasksPort {
  readonly setResultSubscription?: (assistantID: string, projectID: string, taskID: string, enabled: boolean) => void;
  readonly create?: (
    projectId: string,
    task: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly list?: (projectId?: string) => Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
  readonly update?: (
    projectId: string,
    taskId: string,
    patch: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly listRuns?: (opts?: {
    readonly taskId?: string;
    readonly projectId?: string;
    readonly limit?: number;
  }) => Promise<ReadonlyArray<Record<string, unknown>>> | ReadonlyArray<Record<string, unknown>>;
}

export interface AssistantModelPreferences {
  readonly defaultModel?: unknown;
  readonly defaultVariant?: unknown;
  readonly favoriteModels?: ReadonlyArray<unknown>;
  readonly recentModels?: ReadonlyArray<unknown>;
}

export interface RemoteProjectDiscoveryFailure {
  readonly hubId?: string;
  readonly hostId: string;
  readonly hostName?: string;
  readonly error: string;
}

export interface RemoteProjectDiscoveryResult {
  readonly projects: ReadonlyArray<Record<string, unknown>>;
  readonly failed: ReadonlyArray<RemoteProjectDiscoveryFailure>;
}

/** `outcome` is present only when the run was started with `wait: true`. */
export interface ScriptRunHandleResult {
  readonly runId: string;
  readonly outcome?: ScriptRunOutcome;
}

export interface AssistantsPortsData {
  /** Optional explicit executor override (used by unit/integration mocks). Production uses `createChatCompletion` + Contact Harness. */
  readonly executor?: AssistantExecutorPort;
  /** Stateless Clean LLM Gateway completion function used by the Contact Harness and rolling summary scheduler. */
  readonly createChatCompletion?: CreateChatCompletionFn;
  /** Connected model catalog loader (supports optional remote `target` & `directory`). */
  readonly loadModels?: (input?: {
    readonly target?: unknown;
    readonly directory?: string;
    readonly signal?: AbortSignal;
  }) => Promise<{
    readonly models: ReadonlyArray<Record<string, unknown>>;
    readonly connected?: ReadonlyArray<string>;
    readonly providers?: ReadonlyArray<Record<string, unknown>>;
    readonly catalogAvailable?: boolean;
  }>;
  /** Local Hub model preferences (defaultModel, defaultVariant, favoriteModels, recentModels) surfaced on local `list_models`. */
  readonly readModelPreferences?: () =>
    | Promise<AssistantModelPreferences | null>
    | AssistantModelPreferences
    | null;
  readonly sessions?: AssistantSessionsPort;
  readonly remote?: AssistantRemotePort;
  /** Official OpenCode v2 client factory for worker assignment (`assign_session`) and OpenCode contact tools. */
  readonly openCodeClient?: () => unknown;
  /** Registered projects catalog for prompt turn context and `list_projects`. */
  readonly listProjects?: (params?: Record<string, unknown>) => Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
  /** Live remote host project discovery invoked only on explicit `list_projects` tool calls (never during static prompt construction). */
  readonly discoverRemoteProjects?: (opts?: {
    readonly target?: ExecutionTarget;
    readonly signal?: AbortSignal;
  }) => Promise<RemoteProjectDiscoveryResult> | RemoteProjectDiscoveryResult;
  /** Register an existing local workspace as a Yuri project (`register_project`). */
  readonly registerProject?: (
    input: { readonly path: string; readonly label?: string },
    signal?: AbortSignal,
  ) => Promise<{ readonly project: { readonly id: string; readonly path: string; readonly label?: string }; readonly created: boolean }>;
  /** Remote host gateway bridge for `list_remote_hosts` / `register_remote_project`. */
  readonly remoteHostGateway?: Record<string, unknown>;
  /** Fleet discovery, direct host execution, and remote subagent/A2A delegation port. */
  readonly fleet?: FleetSkillAdapter & {
    readonly formatFleetContext?: () => Promise<string> | string;
  };
  /** Remote execution lease acquirer for target-scoped OpenCode tools and worker assignment. */
  readonly acquireExecution?: (target: unknown, options?: { readonly signal?: AbortSignal }) => Promise<unknown>;
  /** Host-owned session archive operation (`archive_session`). */
  readonly archiveSessionHost?: (input: {
    readonly sessionID: string;
    readonly directory?: string;
    readonly archivedAt: number;
  }) => Promise<unknown>;
  /** Idempotent Host metadata cleanup after deleting an OpenCode session (`delete_session`). */
  readonly forgetSessionHost?: (sessionID: string) => Promise<void>;
  /** Optional session index snapshot provider for fast `list_sessions` lookup. */
  readonly sessionIndexSnapshot?: () => {
    readonly directories: ReadonlyArray<{
      readonly directory: string;
      readonly sessions: ReadonlyArray<Record<string, unknown>>;
    }>;
  };
  /** Optional Host server instance ID returned by `GET /api/yuri/assistants/capability`. */
  readonly serverId?: () => string | null | Promise<string | null>;
  /** Optional turn trace sink (also auto-enabled when `YURI_ASSISTANT_TRACE=1`). */
  readonly onContactTurnTrace?: (trace: Record<string, unknown>) => void;
  readonly scheduledTasks?: AssistantScheduledTasksPort;
  /** Shared script runner used by assistant Code Mode triggers. */
  readonly scriptRunner?: () => ScriptRunner | null;
  /** Trigger run lookup & host-skip recording over the shared script run store. */
  readonly triggerRuns?: {
    readonly list: (query: {
      readonly triggerId: string;
      readonly assistantId?: string;
      readonly limit?: number;
      readonly before?: string | null;
      readonly detail?: boolean;
    }) => { readonly runs: ReadonlyArray<Record<string, unknown>>; readonly nextCursor: string | null; readonly complete: boolean };
    readonly get: (runId: string) => Record<string, unknown> | null;
    readonly recordSkip: (input: {
      readonly runId: string;
      readonly triggerId: string;
      readonly assistantId: string;
      readonly name: string;
      readonly source: string;
      readonly skipReason: string;
      readonly event?: unknown;
      readonly at: number;
    }) => Promise<void>;
  };
  /** Starts an adhoc script run on behalf of an assistant (`run_script`). */
  readonly runScript?: (input: {
    readonly source: string;
    readonly name?: string;
    readonly assistantID: string;
    readonly wait: boolean;
    readonly signal?: AbortSignal;
  }) => Promise<ScriptRunHandleResult>;
  readonly tools?: (assistantId: string) => ReadonlyArray<ContactTool>;
  readonly pluginTools?: Pick<YuriPluginHostService, 'tools' | 'getTool'>;
  readonly allowedRoots?: () => ReadonlyArray<string>;
  readonly defaultModel?: () => Promise<{ providerID: string; modelID: string } | null>;
  readonly customizationSkill?: string | CustomizationSkill | null;
  /** Dynamic per-assistant customization skill resolver evaluated before building the contact system prompt. */
  readonly resolveCustomizationSkill?: (
    assistantID: string,
  ) => Promise<string | CustomizationSkill | null> | string | CustomizationSkill | null;
  readonly onContactTurnComplete?: (payload: {
    readonly assistantID: string;
    readonly name: string;
    readonly turnID: string;
    readonly status: 'complete' | 'error';
    readonly body: string;
  }) => void | Promise<void>;
}

export const AssistantsPorts = Context.Reference<AssistantsPortsData>('@yuriai/gateway/AssistantsPorts', {
  defaultValue: () => ({}),
});
