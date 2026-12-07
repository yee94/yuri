import { Context } from 'effect';
import type { ScheduledTask } from './scheduled-tasks.ts';

export interface UpstreamResult {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
  /** The request never left this process, so a human may safely retry. */
  readonly notSent?: boolean;
}

/** Host integration seams. An absent port makes the owning operation fail visibly or stay idle. */
export interface AutomationPortsData {
  /** OpenCode HTTP access; paths are relative to the runtime API root. */
  readonly upstream?: (
    path: string,
    options?: { directory?: string; method?: 'GET' | 'POST'; body?: unknown },
  ) => Promise<UpstreamResult>;
  readonly executor?: {
    /** Returns once the session accepted the prompt; `status` is set only if already terminal. */
    readonly start: (input: {
      projectId: string;
      directory: string;
      runId: string;
      task: ScheduledTask;
    }) => Promise<{ sessionId: string; status?: 'success' | 'error'; error?: string }>;
  };
  readonly listProjects?: () => Promise<ReadonlyArray<{ id: string; paths: ReadonlyArray<string> }>>;
  readonly managedToolToken?: string;
}

export const AutomationPorts = Context.Reference<AutomationPortsData>('@yuriai/gateway/AutomationPorts', {
  defaultValue: () => ({}),
});
