/**
 * Shared TypeScript contracts across the parallel assistant harness & clean LLM gateway streams.
 * Read-only contract during parallel stream execution; owned by coordinator.
 */
import type { CustomizationSkill } from '../gui-customization/session-skill.ts';

export interface ContactToolResult {
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>;
  readonly details?: unknown;
  readonly isError?: boolean;
  readonly terminate?: boolean;
}

export interface ContactToolDefinition {
  readonly name: string;
  readonly label?: string;
  readonly description: string;
  readonly parameters?: Record<string, unknown>;
  readonly execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
  ) => Promise<ContactToolResult>;
}

export interface ContactToolGroup {
  readonly id: string;
  readonly description: string;
  readonly tools: ReadonlyArray<ContactToolDefinition>;
}

export interface CleanLlmToolCall {
  readonly id: string;
  readonly type?: 'function';
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export interface CleanLlmMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | ReadonlyArray<Record<string, unknown>> | null;
  readonly parts?: ReadonlyArray<Record<string, unknown>>;
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: ReadonlyArray<CleanLlmToolCall>;
}

export interface CleanLlmCompletionInput {
  readonly model?: string;
  readonly providerID?: string;
  readonly modelID?: string;
  readonly variant?: string | null;
  readonly messages: ReadonlyArray<CleanLlmMessage>;
  readonly tools?: ReadonlyArray<Record<string, unknown>>;
  readonly cacheKey?: string;
  readonly maxOutputTokens?: number;
  readonly max_tokens?: number;
  readonly signal?: AbortSignal;
  readonly validateToolCalls?: boolean;
  readonly timeoutMs?: number;
  readonly retryEmptyForever?: boolean;
  readonly jsonTextEnvelope?: boolean;
}

export interface CleanLlmCompletionUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
  readonly cache_read_tokens?: number;
  readonly cache_write_tokens?: number;
}

export interface CleanLlmCompletionResponse {
  readonly firstTextMs?: number;
  readonly id?: string;
  readonly model?: string;
  readonly source?: string;
  readonly choices: ReadonlyArray<{
    readonly index?: number;
    readonly finish_reason?: string | null;
    readonly message: {
      readonly role?: string;
      readonly content: string | null;
      readonly tool_calls?: ReadonlyArray<CleanLlmToolCall>;
    };
  }>;
  readonly usage?: CleanLlmCompletionUsage;
}

export type CreateChatCompletionFn = (
  input: CleanLlmCompletionInput,
) => Promise<CleanLlmCompletionResponse>;

export interface ContactAssistantSnapshot {
  readonly id: string;
  readonly name: string;
  readonly defaultPrompt: string;
  readonly workspacePath: string | null;
  readonly managedWorkspacePath?: string | null;
  readonly effectiveWorkspacePath?: string | null;
  readonly providerID: string;
  readonly modelID: string;
  readonly agent?: string | null;
  readonly variant?: string | null;
  readonly mode?: string;
}

export interface ContactHistoryEntry {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly parts?: ReadonlyArray<Record<string, unknown>>;
}

export interface ContactTurnTrace {
  readonly completions: ReadonlyArray<Record<string, unknown>>;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly durationMs: number;
    readonly isError: boolean;
  }>;
}

export interface ContactTurnOutput {
  readonly text: string;
  readonly bubbles: ReadonlyArray<string>;
  readonly cards: ReadonlyArray<Record<string, unknown>>;
  readonly hasTool: boolean;
  readonly silent?: boolean;
  readonly clearedHistory?: boolean;
  readonly resetMemory?: boolean;
}

export interface RunContactTurnInput {
  readonly assistant: ContactAssistantSnapshot;
  readonly history: ReadonlyArray<ContactHistoryEntry>;
  readonly userText: string;
  readonly userParts?: ReadonlyArray<Record<string, unknown>>;
  readonly createChatCompletion: CreateChatCompletionFn;
  readonly tools?: ReadonlyArray<ContactToolDefinition>;
  readonly toolGroups?: ReadonlyArray<ContactToolGroup>;
  readonly projects?: ReadonlyArray<Record<string, unknown>>;
  readonly fleetContextXml?: string | null;
  readonly onTextDelta?: ((delta: string) => void) | null;
  readonly onBubbleDelta?: ((index: number, text: string, done: boolean) => void) | null;
  readonly globalEventHub?: { emit?: (event: Record<string, unknown>) => void } | null;
  readonly skillHomeDir?: string;
  readonly language?: string;
  readonly signal?: AbortSignal | null;
  readonly readOnly?: boolean;
  readonly customizationSkill?: CustomizationSkill | string | null;
  readonly allowWatchSession?: boolean;
  readonly projectReview?: boolean;
  readonly allowProjectAssignment?: boolean;
  readonly allowSilent?: boolean;
  readonly onTurnTrace?: ((trace: ContactTurnTrace) => void) | null;
}
