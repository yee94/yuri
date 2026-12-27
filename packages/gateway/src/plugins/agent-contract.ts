/** Internal, per-turn interface. Never accept implementations or launch details over HTTP. */
export interface AgentExtensionTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface AgentExtensions {
  readonly tools: readonly AgentExtensionTool[];
  readonly system: string;
  readonly developer: string;
  readonly context: string;
  readonly signal: AbortSignal;
  readonly call: (callID: string, name: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
}

export interface AgentPluginScope {
  readonly instanceID: string;
  readonly directory: string;
  readonly sessionID: string;
  readonly messageID: string;
  readonly engine: string;
  readonly signal: AbortSignal;
  readonly approve: (id: string, description: string, signal?: AbortSignal) => Promise<boolean>;
  readonly skills?: readonly string[];
  readonly delegate?: (engine: string, task: string, signal: AbortSignal) => Promise<string>;
}

export type AgentHookName = 'turn.before' | 'tool.before' | 'tool.after' | 'turn.completed' | 'turn.failed' | 'turn.cancelled';
export interface AgentHookEvent {
  readonly engine: string;
  readonly sessionID: string;
  readonly messageID: string;
  readonly signal: AbortSignal;
  readonly tool?: string;
  readonly callID?: string;
  readonly inputDigest?: string;
  readonly skillIDs?: readonly string[];
  readonly runID?: string;
  readonly elapsedMs?: number;
}
export type AgentAccess = 'read' | 'write' | 'external';
export interface PluginMethod {
  readonly id: string;
  readonly access: AgentAccess;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly execute: (input: Record<string, unknown>, scope: AgentPluginScope) => Promise<unknown>;
}
export interface AgentPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly engines: readonly string[];
  readonly skills?: readonly { id: string; summary: string; content: string }[];
  readonly methods?: readonly PluginMethod[];
  readonly tools?: readonly { name: string; description: string; method: string }[];
  readonly instructions?: readonly {
    channel: 'system' | 'developer' | 'context';
    content: string | ((event: AgentHookEvent) => Promise<string>);
    required: boolean;
  }[];
  readonly hooks?: Partial<Record<AgentHookName, (event: AgentHookEvent) => Promise<'deny' | 'ask' | void>>>;
}
