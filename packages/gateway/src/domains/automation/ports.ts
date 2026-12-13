import { Context } from 'effect';
import type { ScriptRunner } from '../scripts/contract.ts';

export interface UpstreamResult {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
  /** The request never left this process, so a human may safely retry. */
  readonly notSent?: boolean;
}

/** Host integration seams. An absent port makes the owning operation fail visibly or stay idle. */
export interface AutomationPortsData {
  readonly defaultInstanceId?: () => string | undefined;
  /** OpenCode HTTP access; paths are relative to the runtime API root. */
  readonly upstream?: (
    path: string,
    options?: { directory?: string; method?: 'GET' | 'POST'; body?: unknown },
  ) => Promise<UpstreamResult>;
  /** Getter because the runner's tasks handler depends on the scheduler. Script tasks fail visibly without it. */
  readonly scriptRunner?: () => ScriptRunner | null;
  readonly hasPluginTool?: (pluginId: string, name: string) => boolean | undefined;
  readonly listProjects?: () => Promise<ReadonlyArray<{ id: string; paths: ReadonlyArray<string> }>>;
  readonly managedToolToken?: string;
}

export const AutomationPorts = Context.Reference<AutomationPortsData>('@yuriai/gateway/AutomationPorts', {
  defaultValue: () => ({}),
});
