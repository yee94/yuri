export const TOOL_DOMAINS = {
  'yuri.projects': 'Registered projects and worktrees.',
  'yuri.assistants': 'Yuri assistants and inter-assistant messages.',
  'yuri.tasks': 'Manage session.settled triggers, scheduled assistant wake-ups, worker tasks, completion subscriptions (update_scheduled_task with reportToMe) and one-off scripts. See yuri references/automation.md.',
  'opencode.web': 'Web search and fetch.',
  'opencode.activity': 'Session activity and assigned work.',
  'opencode.catalog': 'Models, agents, skills and commands.',
} as const;

export type ToolDomain = keyof typeof TOOL_DOMAINS;

export interface ContactTool {
  readonly name: string;
  readonly description: string;
  /** Tools without a domain are always disclosed. */
  readonly domain?: ToolDomain;
  readonly parameters?: Record<string, unknown>;
  readonly execute: (params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}

export const CONTACT_TOOL_TIMEOUT_MS = 300_000;

/**
 * Turn-local disclosure of already-granted tools with one shared execution cap.
 * After a timeout the outcome is unknown, so no further tool runs in this turn.
 */
export function createProgressiveTools(
  tools: ReadonlyArray<ContactTool>,
  { timeoutMs = CONTACT_TOOL_TIMEOUT_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  let timedOut: { error: 'tool_timeout'; tool: string; timeoutMs: number; outcome: 'unknown' } | null = null;
  const loaded = new Set<ToolDomain>();

  const limit = (tool: ContactTool): ContactTool => ({
    ...tool,
    execute: async (params, callSignal) => {
      const parent = signal ? AbortSignal.any([signal, callSignal]) : callSignal;
      parent.throwIfAborted();
      if (timedOut) return timedOut;
      const controller = new AbortController();
      const combined = AbortSignal.any([parent, controller.signal]);
      let onAbort = () => {};
      const timer = setTimeout(() => {
        timedOut = { error: 'tool_timeout', tool: tool.name, timeoutMs, outcome: 'unknown' };
        controller.abort(new Error('tool_timeout'));
      }, timeoutMs);
      try {
        return await new Promise((resolve, reject) => {
          onAbort = () => reject(combined.reason);
          combined.addEventListener('abort', onAbort, { once: true });
          Promise.resolve()
            .then(() => tool.execute(params, combined))
            .then(resolve, reject);
        });
      } catch (error) {
        parent.throwIfAborted();
        if (controller.signal.aborted) return timedOut;
        throw error;
      } finally {
        clearTimeout(timer);
        combined.removeEventListener('abort', onAbort);
      }
    },
  });

  const limited = tools.map(limit);
  const domains = (Object.keys(TOOL_DOMAINS) as ToolDomain[]).filter((id) => limited.some((t) => t.domain === id));

  const loadTools: ContactTool = {
    name: 'load_tools',
    description: `Load a capability group for this assistant turn only. ${domains
      .map((id) => `${id}: ${TOOL_DOMAINS[id]}`)
      .join(' ')}`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['domain'],
      properties: { domain: { type: 'string', enum: domains } },
    },
    execute: async (params) => {
      const domain = params.domain as ToolDomain;
      if (Object.keys(params).length !== 1 || !domains.includes(domain)) return { error: 'validation_error' };
      const alreadyLoaded = loaded.has(domain);
      loaded.add(domain);
      return { domain, tools: limited.filter((t) => t.domain === domain).map((t) => t.name), alreadyLoaded };
    },
  };

  return {
    getTools: (): ContactTool[] => [
      ...limited.filter((t) => !t.domain || loaded.has(t.domain)),
      ...(domains.length ? [loadTools] : []),
    ],
    get timedOut() {
      return timedOut !== null;
    },
  };
}
