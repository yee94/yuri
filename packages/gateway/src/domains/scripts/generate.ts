import crypto from 'node:crypto';
import type { ScriptApiMethod } from './api-registry.ts';

export interface GeneratedScheduleDraft {
  readonly kind: 'daily' | 'weekly' | 'once' | 'cron';
  readonly timezone: string;
  readonly times?: readonly string[];
  readonly weekdays?: readonly number[];
  readonly date?: string;
  readonly time?: string;
  readonly cron?: string;
}

export interface GeneratedTaskDraft {
  readonly name?: string;
  readonly projectId?: string;
  readonly schedule?: GeneratedScheduleDraft;
  readonly source: string;
}

export type ScriptGenerateErrorCode = 'no_model' | 'invalid_output' | 'generation_failed' | 'cancelled';

export interface ScriptGenerateJob {
  readonly id: string;
  readonly status: 'running' | 'done' | 'error' | 'cancelled';
  readonly draft?: GeneratedTaskDraft;
  readonly errorCode?: ScriptGenerateErrorCode;
  readonly error?: string;
  readonly createdAt: number;
  readonly finishedAt: number | null;
}

export interface ScriptGenerateCurrentDraft {
  readonly projectId?: string;
  readonly name?: string;
  readonly schedule?: Record<string, unknown>;
  readonly source?: string;
}

export interface ScriptGenerateRequest {
  readonly prompt: string;
  readonly current?: ScriptGenerateCurrentDraft;
  readonly lockProject?: boolean;
  readonly timezone?: string;
  readonly locale?: string;
  readonly preferredProviderID?: string;
  readonly preferredModelID?: string;
}

export interface ScriptGenerateProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface ScriptGenerateAssistantSummary {
  readonly id: string;
  readonly name: string;
}

export interface ScriptGenerateModelContext {
  readonly defaultModel?: string | null;
  readonly favoriteModels?: readonly string[];
  readonly sampleModels?: readonly string[];
}

export interface ScriptGenerateDeps {
  readonly complete: (
    input: { model: string; messages: Array<{ role: 'system' | 'user'; content: string }> },
    signal: AbortSignal,
  ) => Promise<{ choices?: Array<{ message?: { content?: unknown } }> }>;
  readonly resolveModel: (
    input: { preferredProviderID?: string; preferredModelID?: string },
    signal: AbortSignal,
  ) => Promise<{ providerID: string; modelID: string } | null>;
  readonly listProjects: () => Promise<readonly ScriptGenerateProjectSummary[]>;
  readonly listAssistants: () => readonly ScriptGenerateAssistantSummary[];
  readonly readModelContext?: (signal: AbortSignal) => Promise<ScriptGenerateModelContext>;
  readonly describeApi?: () => readonly ScriptApiMethod[];
  readonly now?: () => number;
}

export interface ScriptGenerator {
  readonly defaultModel: (signal: AbortSignal) => ReturnType<ScriptGenerateDeps['resolveModel']>;
  readonly start: (input: ScriptGenerateRequest) => { job: ScriptGenerateJob; done: Promise<ScriptGenerateJob> };
  readonly get: (jobId: string) => ScriptGenerateJob | null;
  readonly cancel: (jobId: string) => boolean;
}

const JOB_TTL_MS = 10 * 60_000;
const MAX_JOBS = 100;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const extractMessageText = (completion: { choices?: Array<{ message?: { content?: unknown } }> }): string => {
  const content = completion?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof (part as { text?: unknown } | null)?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
      .trim();
  }
  return '';
};

const stripCodeFence = (raw: string): string => {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:javascript|js|ts|typescript)?\s*\n([\s\S]*?)\n?```$/i);
  return (fenced ? fenced[1]! : trimmed).trim();
};

const extractJsonObject = (raw: string): Record<string, unknown> | null => {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1]! : raw).trim();
  const start = candidate.indexOf('{');
  if (start < 0) return null;
  for (let end = candidate.length; end > start; end--) {
    if (candidate[end - 1] !== '}') continue;
    try {
      const parsed = JSON.parse(candidate.slice(start, end));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Keep scanning backwards in case trailing prose contains a closing brace.
    }
  }
  return null;
};

const isValidAsyncScriptSyntax = (source: string): boolean => {
  try {
    // QuickJS runs scripts inside an async wrapper with top-level await.
    new Function(`return async () => {\n${source}\n}`);
    return true;
  } catch {
    return false;
  }
};

const normalizeSchedule = (raw: unknown, fallbackTimezone: string): GeneratedScheduleDraft | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  const timezone = typeof obj.timezone === 'string' && obj.timezone.trim() ? obj.timezone.trim().slice(0, 128) : fallbackTimezone;
  if (kind === 'daily' || kind === 'weekly') {
    const rawTimes = Array.isArray(obj.times) ? obj.times : typeof obj.time === 'string' ? [obj.time] : [];
    const times = [...new Set(rawTimes.filter((v): v is string => typeof v === 'string' && TIME_RE.test(v.trim())).map((v) => v.trim()))].sort();
    if (!times.length) return undefined;
    if (kind === 'daily') return { kind, timezone, times };
    const weekdays = Array.isArray(obj.weekdays)
      ? [...new Set(obj.weekdays.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6))].sort((a, b) => a - b)
      : [];
    if (!weekdays.length) return undefined;
    return { kind, timezone, times, weekdays };
  }
  if (kind === 'once') {
    const date = typeof obj.date === 'string' ? obj.date.trim() : '';
    const time = typeof obj.time === 'string' ? obj.time.trim() : '';
    if (!DATE_RE.test(date) || !TIME_RE.test(time)) return undefined;
    return { kind, timezone, date, time };
  }
  if (kind === 'cron') {
    const cron = typeof obj.cron === 'string' ? obj.cron.trim().replace(/\s+/g, ' ') : '';
    const fields = cron.split(' ');
    if (!cron || fields.length !== 5 || cron.length > 256) return undefined;
    return { kind, timezone, cron };
  }
  return undefined;
};

const resolveProjectId = (
  raw: unknown,
  projects: readonly ScriptGenerateProjectSummary[],
  lockedProjectId: string | undefined,
): string | undefined => {
  if (lockedProjectId !== undefined) return lockedProjectId;
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (value === '') return '';
  if (projects.some((p) => p.id === value)) return value;
  const byPath = projects.find((p) => p.path === value);
  if (byPath) return byPath.id;
  const lower = value.toLowerCase();
  const byName = projects.filter((p) => p.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!.id;
  return undefined;
};

export function parseGeneratedTaskDraft(
  rawText: string,
  options: {
    projects: readonly ScriptGenerateProjectSummary[];
    fallbackTimezone: string;
    lockedProjectId?: string;
  },
): GeneratedTaskDraft | null {
  const parsed = extractJsonObject(rawText);
  if (!parsed) return null;
  const rawSource = typeof parsed.source === 'string' ? parsed.source : typeof parsed.script === 'string' ? parsed.script : '';
  const source = stripCodeFence(rawSource);
  if (!source || !isValidAsyncScriptSyntax(source)) return null;

  const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 120) : undefined;
  const projectId = resolveProjectId(parsed.projectId, options.projects, options.lockedProjectId);
  const schedule = normalizeSchedule(parsed.schedule, options.fallbackTimezone);
  return {
    ...(name ? { name } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(schedule ? { schedule } : {}),
    source: source.endsWith('\n') ? source : `${source}\n`,
  };
}

function buildSystemPrompt(context: {
  projects: readonly ScriptGenerateProjectSummary[];
  assistants: readonly ScriptGenerateAssistantSummary[];
  models: ScriptGenerateModelContext;
  api: readonly ScriptApiMethod[];
  timezone: string;
  locale: string;
  todayIso: string;
  lockProject: boolean;
  current?: ScriptGenerateCurrentDraft;
}): string {
  const apiLines = context.api.slice(0, 80).map((m) => `- ${m.name.slice(0, m.name.lastIndexOf('.') + 1)}${m.signature}: ${m.description}`);
  return [
    'You configure Yuri scheduled script tasks from a user’s natural-language description.',
    'Return ONLY a single JSON object (no surrounding markdown prose) with this shape:',
    '{"name": string, "projectId": string, "schedule"?: {"kind":"daily"|"weekly"|"once"|"cron","timezone":string,"times"?:string[],"weekdays"?:number[],"date"?:string,"time"?:string,"cron"?:string}, "source": string}',
    '',
    'Rules:',
    '1. Users do not know internal IDs. Pick real project IDs ONLY from Registered projects below (use "" for global/multi-project/assistant-only tasks). When passing a project ID in code, add a short inline comment with the project name, e.g. project: "prj_123", // yuri.',
    context.lockProject
      ? `2. This is an existing task whose projectId is locked to ${JSON.stringify(context.current?.projectId ?? '')}. Keep projectId exactly equal to that value.`
      : '2. Choose the matching projectId if the task targets one project; otherwise use "" (global).',
    '3. Model selection: If the user does not specify a model, OMIT `model` so the Host uses the default model automatically. If the user asks for a specific model or tier (e.g. "auto deepseek flash", "sonnet", "flash"), use `await yuri.models.match(\'auto deepseek flash\')` or a fallback array `await yuri.models.match([\'auto deepseek flash\', \'deepseek flash\'])`. NEVER invent cryptic `@default` / `@favorite` tokens or use `models.pick`.',
    '4. Error handling: `yuri.sessions.create({ wait: true })`, `yuri.sessions.prompt(..., { wait: true })`, `yuri.sessions.command(..., { wait: true })`, and `yuri.sessions.wait(...)` automatically throw `session_failed` when the session fails. NEVER write `if (res.status === \'failed\') throw ...` boilerplate.',
    '5. Notifications: There is NO `yuri.notify`. Notify the user via `yuri.assistants.send(assistantNameOrId, message)` using a real assistant from Configured assistants below (if none exists, omit notifying or explain briefly in a comment).',
    '6. Sandbox: Top-level `await` is supported. No `fs`, `fetch`, `setTimeout`, `require`, or `import`. Use `run.skip(reason)` when a condition is not met, and `run.state` (JSON object) to remember values across runs.',
    '7. Schedule: Include `schedule` whenever the user mentions timing/frequency (or keep/update the current schedule). Times use 24-hour "HH:mm". `weekdays` uses 0=Sun..6=Sat. `cron` uses standard 5-field cron (minute hour dom month dow). Default timezone is the user timezone below.',
    `8. Match the user’s language (locale hint: ${context.locale}) for task name, prompts, and comments.`,
    '9. For a greeting, reminder or assistant-led check, use a single await yuri.assistants.send(id, instructions); with a configured assistant. For a daily morning greeting without an exact time, use the current morning time or 09:00. Use sessions.create when the user wants a coding session every run. Pass visible: true and an explicit per-item title (e.g. including issue/PR number) when the user wants those sessions visible in the outer session/task view; omit visible (default hidden) for background checks. Treat starter code as an example only.',
    '10. For yuri.fleet.delegate, use yuri.fleet.list({ host, directory }) on the target to discover terminals and model keys. Select an available engine, including target-specific acp-* IDs. For CLI defaults omit model. Keep native model prefixes and omit CLI variants. Never silently substitute a different terminal. Without engine use explicit model, host default, then parent model. Scheduled tasks have no parent model. In assistant mode omit engine and model. Delegation waits synchronously unless wait is "async".',
    '',
    `Current date (UTC): ${context.todayIso}`,
    `User timezone: ${context.timezone}`,
    `Registered projects: ${JSON.stringify(context.projects)}`,
    `Configured assistants: ${JSON.stringify(context.assistants)}`,
    `Model preferences: ${JSON.stringify(context.models)}`,
    ...(context.current ? [`Current editor state: ${JSON.stringify(context.current)}`] : []),
    ...(apiLines.length ? ['', 'Available yuri.* APIs:', ...apiLines] : []),
  ].join('\n');
}

export function createScriptGenerator(deps: ScriptGenerateDeps): ScriptGenerator {
  const now = deps.now ?? (() => Date.now());
  const jobs = new Map<string, { job: ScriptGenerateJob; controller: AbortController }>();

  const prune = () => {
    const cutoff = now() - JOB_TTL_MS;
    for (const [id, entry] of jobs) {
      if (entry.job.finishedAt !== null && entry.job.finishedAt < cutoff) jobs.delete(id);
    }
    while (jobs.size >= MAX_JOBS) {
      const oldest = jobs.keys().next().value;
      if (!oldest) break;
      const entry = jobs.get(oldest);
      if (entry?.job.status === 'running') break;
      jobs.delete(oldest);
    }
  };

  return {
    defaultModel: signal => deps.resolveModel({}, signal),
    start(input) {
      prune();
      const id = `gen_${crypto.randomUUID()}`;
      const createdAt = now();
      const controller = new AbortController();
      const initial: ScriptGenerateJob = { id, status: 'running', createdAt, finishedAt: null };
      jobs.set(id, { job: initial, controller });

      const update = (next: ScriptGenerateJob) => {
        const entry = jobs.get(id);
        if (entry) entry.job = next;
        return next;
      };

      const done = (async (): Promise<ScriptGenerateJob> => {
        try {
          const signal = controller.signal;
          const resolved = await deps.resolveModel(
            { preferredProviderID: input.preferredProviderID, preferredModelID: input.preferredModelID },
            signal,
          );
          if (signal.aborted) return update({ id, status: 'cancelled', errorCode: 'cancelled', createdAt, finishedAt: now() });
          if (!resolved) {
            return update({
              id,
              status: 'error',
              errorCode: 'no_model',
              error: 'No model is available for script generation.',
              createdAt,
              finishedAt: now(),
            });
          }

          const [projects, modelContext] = await Promise.all([
            deps.listProjects().catch(() => [] as readonly ScriptGenerateProjectSummary[]),
            deps.readModelContext?.(signal).catch(() => ({} as ScriptGenerateModelContext)) ?? Promise.resolve({} as ScriptGenerateModelContext),
          ]);
          const assistants = deps.listAssistants();
          const api = deps.describeApi?.() ?? [];
          if (signal.aborted) return update({ id, status: 'cancelled', errorCode: 'cancelled', createdAt, finishedAt: now() });

          const fallbackTimezone = input.timezone?.trim() || 'UTC';
          const locale = input.locale?.trim() || 'en';
          const todayIso = new Date(now()).toISOString().slice(0, 10);
          const system = buildSystemPrompt({
            projects,
            assistants,
            models: modelContext,
            api,
            timezone: fallbackTimezone,
            locale,
            todayIso,
            lockProject: input.lockProject === true,
            current: input.current,
          });

          // Never impose a fixed timeout on model generation; only explicit cancellation aborts it.
          const completion = await deps.complete(
            {
              model: `${resolved.providerID}/${resolved.modelID}`,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: input.prompt },
              ],
            },
            signal,
          );
          if (signal.aborted) return update({ id, status: 'cancelled', errorCode: 'cancelled', createdAt, finishedAt: now() });

          const rawText = extractMessageText(completion);
          const draft = parseGeneratedTaskDraft(rawText, {
            projects,
            fallbackTimezone,
            lockedProjectId: input.lockProject === true ? (input.current?.projectId ?? '') : undefined,
          });
          if (!draft) {
            return update({
              id,
              status: 'error',
              errorCode: 'invalid_output',
              error: 'Generated response did not contain a valid script draft.',
              createdAt,
              finishedAt: now(),
            });
          }
          return update({ id, status: 'done', draft, createdAt, finishedAt: now() });
        } catch (error) {
          if (controller.signal.aborted) {
            return update({ id, status: 'cancelled', errorCode: 'cancelled', createdAt, finishedAt: now() });
          }
          const message = error instanceof Error ? error.message : String(error ?? 'Generation failed');
          return update({
            id,
            status: 'error',
            errorCode: 'generation_failed',
            error: message.slice(0, 500),
            createdAt,
            finishedAt: now(),
          });
        }
      })();

      return { job: initial, done };
    },

    get(jobId) {
      return jobs.get(jobId)?.job ?? null;
    },

    cancel(jobId) {
      const entry = jobs.get(jobId);
      if (!entry || entry.job.status !== 'running') return false;
      entry.controller.abort(new Error('cancelled'));
      entry.job = {
        id: entry.job.id,
        status: 'cancelled',
        errorCode: 'cancelled',
        createdAt: entry.job.createdAt,
        finishedAt: now(),
      };
      return true;
    },
  };
}
