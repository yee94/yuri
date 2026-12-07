import { Context } from 'effect';
import type { ExecutionTarget } from '../../core/types.ts';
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

export interface AssistantsPortsData {
  readonly executor?: AssistantExecutorPort;
  readonly sessions?: AssistantSessionsPort;
  readonly remote?: AssistantRemotePort;
  readonly tools?: (assistantId: string) => ReadonlyArray<ContactTool>;
  readonly allowedRoots?: () => ReadonlyArray<string>;
  readonly defaultModel?: () => Promise<{ providerID: string; modelID: string } | null>;
}

export const AssistantsPorts = Context.Reference<AssistantsPortsData>('@yuriai/gateway/AssistantsPorts', {
  defaultValue: () => ({}),
});
