import type { Effect, Scope, Stream } from 'effect';
import type { GatewayError } from './errors.ts';

/**
 * Declarative capability matrix for any Agent Runtime.
 * Orchestration and clients MUST inspect capabilities, never branch on driver name.
 */
export interface RuntimeCapabilities {
  readonly sessions: boolean;
  readonly streaming: boolean;
  readonly fork: boolean;
  readonly rewind: boolean;
  readonly midTurnSteer: boolean;
  readonly subagents: boolean;
  readonly structuredQuestions: boolean;
  readonly approvals: boolean;
  readonly nativeTools: boolean;
  readonly guiPlugins: boolean;
  readonly pty: boolean;
  readonly builtinInProcess: boolean;
  readonly extensionPassThrough: boolean;
}

export type RuntimeDriverKind = 'opencode-builtin' | 'opencode-shared-service' | 'opencode-remote' | 'acp' | `plugin:${string}`;

export interface RuntimeInstanceScope {
  readonly kind: 'builtin' | 'local' | 'remote' | 'subprocess';
  readonly endpointUrl?: string;
  readonly directory?: string;
  readonly hostId?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface RuntimeInstance {
  readonly id: string;
  readonly label: string;
  readonly driverKind: RuntimeDriverKind;
  readonly scope: RuntimeInstanceScope;
  readonly capabilities: RuntimeCapabilities;
  readonly idleTtlMs: number;
  readonly version?: string;
  readonly createdAt: number;
}

export interface RuntimeProbeResult {
  readonly available: boolean;
  readonly ready: boolean;
  readonly version: string | null;
  readonly mode: 'builtin' | 'shared-service' | 'remote' | 'acp' | 'unavailable';
  readonly error?: string;
}

export type CanonicalEventType =
  | 'session.created'
  | 'session.updated'
  | 'session.moved'
  | 'session.deleted'
  | 'session.status'
  | 'message.updated'
  | 'message.part.updated'
  | 'message.part.delta'
  | 'turn.started'
  | 'turn.completed'
  | 'turn.interrupted'
  | 'turn.failed'
  | 'runtime.request.created'
  | 'runtime.request.resolved'
  | 'yuri:session-work'
  | 'yuri:host-status'
  | 'yuri:host-event'
  | 'yuri:assistant-message'
  | 'yuri:assistants-changed'
  | 'yuri:assistant-trigger-changed'
  | 'yuri:plugins-changed'
  | 'yuri:speech-settings-changed'
  | 'yuri:contact-turn-start'
  | 'yuri:contact-bubble-delta'
  | 'yuri:contact-turn-end'
  | 'yuri:scheduled-task'
  | 'yuri:scheduled-tasks-changed'
  | 'yuri:tasks-changed'
  | 'yuri:scheduled-task-ran'
  | 'yuri:notification'
  | 'ready'
  | 'heartbeat'
  | string;

export interface CanonicalEvent {
  readonly seq: number;
  readonly id: string;
  readonly type: CanonicalEventType;
  readonly timestamp: number;
  readonly instanceId: string;
  readonly directory?: string;
  readonly sessionId?: string;
  readonly targetHostId?: string;
  readonly properties: Record<string, unknown>;
}

export type RuntimeRequestKind = 'permission' | 'question' | 'plan' | 'secret';

export interface RuntimeRequest {
  readonly id: string;
  readonly instanceId: string;
  readonly sessionId: string;
  readonly kind: RuntimeRequestKind;
  readonly status: 'pending' | 'approved' | 'rejected' | 'timed_out';
  readonly payload: Record<string, unknown>;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface OpenSessionSpec {
  readonly sessionId?: string;
  readonly directory: string;
  readonly title?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface RuntimeSessionHandle {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly directory: string;
  readonly events: Stream.Stream<CanonicalEvent, GatewayError>;
  readonly sendPrompt: (input: {
    readonly parts: ReadonlyArray<Record<string, unknown>>;
    readonly model?: string;
    readonly agent?: string;
    readonly variant?: string;
    readonly system?: string;
  }) => Effect.Effect<{ readonly messageId: string; readonly accepted: boolean }, GatewayError>;
  readonly abort: () => Effect.Effect<void, GatewayError>;
  readonly respondToRequest: (
    requestId: string,
    response: Record<string, unknown>,
  ) => Effect.Effect<void, GatewayError>;
  readonly fork?: (messageId?: string) => Effect.Effect<{ readonly sessionId: string }, GatewayError>;
  readonly rewind?: (messageId: string) => Effect.Effect<void, GatewayError>;
}

/**
 * Narrow multi-agent runtime driver contract (inspired by Hermesh Driver + T3Code ProviderAdapterV2 + OpenCode ServerFetch).
 */
export interface AgentRuntimeDriver {
  readonly kind: RuntimeDriverKind;
  readonly capabilities: () => RuntimeCapabilities;
  readonly probe: (instance: RuntimeInstance) => Effect.Effect<RuntimeProbeResult, never>;
  readonly openSession: (
    instance: RuntimeInstance,
    spec: OpenSessionSpec,
  ) => Effect.Effect<RuntimeSessionHandle, GatewayError, Scope.Scope>;
  /**
   * Direct web-standard HTTP handler (portless in-process for OpenCode Built-in, or proxied for Remote).
   */
  readonly handleRequest: (
    instance: RuntimeInstance,
    request: Request,
    strippedPath: string,
  ) => Effect.Effect<Response, GatewayError>;
  readonly shutdown?: (instance: RuntimeInstance) => Effect.Effect<void, never>;
}

export interface ExecutionTarget {
  readonly hubId: string;
  readonly hostId: string;
  readonly instanceId: string;
}

export type GuiPluginDegradationLevel = 'L0_FULL' | 'L1_SILENT_DEGRADED' | 'L2_YURI_NATIVE';

export interface GuiPluginResolution {
  readonly level: GuiPluginDegradationLevel;
  readonly pluginId: string;
  readonly supported: boolean;
  readonly reason?: string;
  readonly revision?: string;
  readonly cached?: boolean;
  readonly code?: string;
  readonly options?: Record<string, unknown>;
  readonly skillToolsAvailable: boolean;
}

export interface YuriChannelInboundMessage {
  readonly deliveryId: string;
  readonly provider: 'wecom' | 'lark' | 'dingtalk' | 'weixin';
  readonly assistantId: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly url?: string;
    readonly bytes?: Uint8Array;
  }>;
  readonly receivedAt: number;
  readonly raw?: unknown;
}

export interface YuriChannelOutboundMessage {
  readonly deliveryId: string;
  readonly chatId: string;
  readonly text: string;
  readonly images?: ReadonlyArray<{ readonly name: string; readonly mimeType: string; readonly bytes: Uint8Array }>;
  readonly replyToId?: string;
}

export interface YuriChannelTypingInput {
  readonly chatId: string;
  readonly replyToId?: string;
  readonly active: boolean;
  readonly language?: string;
}

export interface ChannelConnectHooks {
  readonly onError?: (code: string, fatal: boolean) => void;
}

export interface ChannelAdapter {
  readonly provider: 'wecom' | 'lark' | 'dingtalk' | 'weixin';
  readonly connect: (
    config: Record<string, unknown>,
    onMessage: (msg: YuriChannelInboundMessage) => Promise<void>,
    hooks?: ChannelConnectHooks,
  ) => Effect.Effect<{ readonly disconnect: () => Effect.Effect<void, never>; readonly status: () => string }, GatewayError>;
  readonly send: (
    config: Record<string, unknown>,
    message: YuriChannelOutboundMessage,
  ) => Effect.Effect<{ readonly externalMessageId: string }, GatewayError>;
  readonly setTyping?: (
    config: Record<string, unknown>,
    input: YuriChannelTypingInput,
  ) => Effect.Effect<void, never>;
}

export interface YuriPluginManifest {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly kind: 'yuri-native' | 'opencode-compat';
  readonly hasGuiBundle?: boolean;
  readonly capabilities?: ReadonlyArray<string>;
}
