import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import type { ScheduledTasksServiceShape } from '../automation/scheduled-tasks.ts';
import { httpError, invalid, json, notFound, readObject, route } from '../assistants/support.ts';
import { validImportSessionInput } from '../gui-customization/projects-import.ts';
import { ScriptRunnerError, type JsonObject, type ScriptRunEvent, type ScriptRunner } from './contract.ts';
import type { ScriptApiMethod } from './api-registry.ts';
import type { ScriptGenerateCurrentDraft, ScriptGenerator } from './generate.ts';

const SOURCE_MAX = 256 * 1024;
const BODY_MAX = 512 * 1024;
const NAME_MAX = 200;
const GENERATE_PROMPT_MAX = 4_000;

export interface ScriptRoutesOptions {
  readonly runner: () => ScriptRunner | null;
  readonly scheduledTasks: Pick<ScheduledTasksServiceShape, 'getRun' | 'cancelRun'>;
  readonly describeApi?: (prefix?: string) => readonly ScriptApiMethod[];
  readonly generator?: () => ScriptGenerator | null;
  /** Serves `sessions.import` for scripts running on another machine (`target`). */
  readonly importSession?: (session: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>;
}

const IMPORT_BODY_MAX = 16 * 1024 * 1024;
const IMPORT_ERRORS: Record<string, number> = { validation_error: 400, session_conflict: 409, unsupported: 501 };

const wantsWait = (ctx: RouteContext) => {
  const value = ctx.query.get('wait');
  return value === '1' || value === 'true';
};

/** `/api/yuri/scripts/*`: one-off runs, run detail and cancellation. Task CRUD stays on the scheduled-task routes. */
export function registerScriptRoutes(router: GatewayRouter, { runner, scheduledTasks, describeApi, generator, importSession }: ScriptRoutesOptions): void {
  const base = '/api/yuri/scripts';
  const runId = (ctx: RouteContext) => ctx.params.runId!;

  if (describeApi) router.get(`${base}/api`, route(async ({ query }) => {
    const prefix = query.get('prefix') ?? undefined;
    if (prefix !== undefined && (!prefix.trim() || prefix.length > 512 || /[\x00-\x1f]/.test(prefix))) throw invalid('Invalid prefix.', 'prefix');
    return json({ methods: describeApi(prefix?.trim()) });
  }));

  if (generator) {
    const activeGenerator = () => {
      const instance = generator();
      if (!instance) throw httpError(503, 'script_generator_unavailable', 'Script generator is unavailable');
      return instance;
    };
    const optionalTrimmed = (value: unknown, max: number) =>
      typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
    const readCurrent = (raw: unknown): ScriptGenerateCurrentDraft | undefined => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const obj = raw as Record<string, unknown>;
      return {
        ...(typeof obj.projectId === 'string' ? { projectId: obj.projectId.trim().slice(0, 256) } : {}),
        ...(typeof obj.name === 'string' ? { name: obj.name.trim().slice(0, NAME_MAX) } : {}),
        ...(obj.schedule && typeof obj.schedule === 'object' && !Array.isArray(obj.schedule)
          ? { schedule: obj.schedule as Record<string, unknown> }
          : {}),
        ...(typeof obj.source === 'string' ? { source: obj.source.slice(0, 32 * 1024) } : {}),
      };
    };

    router.get(`${base}/generation-model`, route(async ({ request }) =>
      json({ model: await activeGenerator().defaultModel(request.signal) })));

    router.post(
      `${base}/generate`,
      route(async (ctx) => {
        const body = await readObject(ctx.request, 128 * 1024);
        if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw invalid('prompt is required', 'prompt');
        if (body.prompt.length > GENERATE_PROMPT_MAX) throw invalid(`prompt exceeds ${GENERATE_PROMPT_MAX} characters`, 'prompt');
        const gen = activeGenerator();
        const { job, done } = gen.start({
          prompt: body.prompt.trim(),
          current: readCurrent(body.current),
          lockProject: body.lockProject === true,
          timezone: optionalTrimmed(body.timezone, 128),
          locale: optionalTrimmed(body.locale, 32),
          preferredProviderID: optionalTrimmed(body.preferredProviderID, 256),
          preferredModelID: optionalTrimmed(body.preferredModelID, 256),
        });
        if (wantsWait(ctx)) return json({ job: await done });
        return json({ job });
      }),
    );

    router.get(
      `${base}/generate/:jobId`,
      route(async (ctx) => {
        const job = activeGenerator().get(ctx.params.jobId!);
        if (!job) throw notFound('job');
        return json({ job });
      }),
    );

    router.post(
      `${base}/generate/:jobId/cancel`,
      route(async (ctx) => {
        const gen = activeGenerator();
        if (!gen.get(ctx.params.jobId!)) throw notFound('job');
        return json({ cancelled: gen.cancel(ctx.params.jobId!) });
      }),
    );
  }

  if (importSession) {
    router.post(
      '/api/yuri/sessions/import',
      route(async (ctx) => {
        const body = await readObject(ctx.request, IMPORT_BODY_MAX);
        if (!validImportSessionInput(body)) throw invalid('Invalid session import input.');
        try {
          return json(await importSession(body, AbortSignal.any([ctx.request.signal, AbortSignal.timeout(60_000)])));
        } catch (error) {
          const code = String((error as { code?: unknown } | null)?.code ?? '');
          if (Object.hasOwn(IMPORT_ERRORS, code)) throw httpError(IMPORT_ERRORS[code]!, code, 'Session import was not confirmed.');
          throw httpError(503, 'import_failed', 'Session import was not confirmed; inspect the target Host before retrying.');
        }
      }),
    );
  }

  router.post(
    `${base}/run`,
    route(async (ctx) => {
      const body = await readObject(ctx.request, BODY_MAX);
      if (typeof body.source !== 'string' || !body.source.trim()) throw invalid('source is required', 'source');
      if (body.source.length > SOURCE_MAX) throw invalid(`source exceeds ${SOURCE_MAX} characters`, 'source');
      if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim() || body.name.length > NAME_MAX)) {
        throw invalid(`name must be a non-empty string of at most ${NAME_MAX} characters`, 'name');
      }
      if (body.assistantId !== undefined && (typeof body.assistantId !== 'string' || !body.assistantId.trim() || body.assistantId.length > 256)) {
        throw invalid('assistantId must be a non-empty string', 'assistantId');
      }
      let event: ScriptRunEvent | undefined;
      if (body.event !== undefined && body.event !== null) {
        if (typeof body.event !== 'object' || Array.isArray(body.event)) {
          throw invalid('event must be a JSON object', 'event');
        }
        const raw = body.event as Record<string, unknown>;
        const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 128) : 'session';
        const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 128) : 'session.settled';
        const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 256) : `dry_${Date.now()}`;
        const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : Date.now();
        const data = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? (raw.data as JsonObject) : {};
        if (Buffer.byteLength(JSON.stringify(data), 'utf8') > 64 * 1024) {
          throw invalid('event.data exceeds 64 KB', 'event');
        }
        event = { source, name, id, at, data };
      }
      const active = runner();
      if (!active) throw httpError(503, 'script_runtime_unavailable', 'Script runtime is unavailable');
      let handle;
      try {
        handle = await active.start({
          source: body.source,
          ...(typeof body.name === 'string' ? { name: body.name.trim() } : {}),
          ...(typeof body.assistantId === 'string' ? { assistantId: body.assistantId.trim() } : {}),
          ...(event ? { event } : {}),
          trigger: 'adhoc',
          caller: { kind: 'user' },
          task: null,
        });
      } catch (error) {
        if (error instanceof ScriptRunnerError) {
          if (error.code === 'overlap') throw httpError(409, 'already_running', error.message);
          throw invalid(error.message);
        }
        throw error;
      }
      if (wantsWait(ctx)) await handle.done;
      const run = await scheduledTasks.getRun(handle.runId);
      if (!run) throw httpError(500, 'run_not_recorded', 'The run was not recorded');
      return json({ run });
    }),
  );

  router.get(
    `${base}/runs/:runId`,
    route(async (ctx) => {
      const run = await scheduledTasks.getRun(runId(ctx));
      if (!run) throw notFound('run');
      return json({ run });
    }),
  );

  router.post(
    `${base}/runs/:runId/cancel`,
    route(async (ctx) => {
      if (!(await scheduledTasks.getRun(runId(ctx)))) throw notFound('run');
      return json({ cancelled: await scheduledTasks.cancelRun(runId(ctx)) });
    }),
  );
}
