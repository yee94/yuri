import type {
  AutomationFeature,
  BackfillInput,
  Caller,
  ConsumerKind,
  ForgetMemoryInput,
  JobState,
  KnowledgeEntityType,
  KnowledgeMutateInput,
  NeedsReviewResolution,
  RestoreMemoryInput,
  RunmarkImportPayload,
  ScheduledTriggerInput,
  SwarmContext,
} from './contracts.ts';
import { asString, isRecord } from './engine.ts';

const PREFIX = '/api/yuri/swarm/automation';

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function createAutomationHttpHandler(
  context: SwarmContext,
  feature: AutomationFeature,
): (request: Request, caller: Caller) => Promise<Response> {
  return async (request: Request, caller: Caller): Promise<Response> => {
    if (caller.principal.accountId !== context.network.self.accountId) {
      return Response.json({ error: 'forbidden_account' }, { status: 403 });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    if (!pathname.startsWith(PREFIX)) {
      return Response.json({ error: 'not_found' }, { status: 404 });
    }
    const sub = pathname.slice(PREFIX.length) || '/';

    try {
      // GET /status
      if (method === 'GET' && (sub === '/status' || sub === '/')) {
        const [jobs, cursors] = await Promise.all([feature.listJobs(), feature.getCursors()]);
        const counts: Record<string, number> = {};
        for (const j of jobs) {
          counts[j.state] = (counts[j.state] ?? 0) + 1;
        }
        return Response.json({
          spaceId: feature.spaceId,
          writerEpoch: feature.writerEpoch,
          instanceId: context.network.self.instanceId,
          jobCounts: counts,
          totalJobs: jobs.length,
          cursors,
        });
      }

      // GET /jobs
      if (method === 'GET' && sub === '/jobs') {
        const state = url.searchParams.get('state') as JobState | null;
        const sid = url.searchParams.get('sid') ?? undefined;
        const consumer = url.searchParams.get('consumer') as ConsumerKind | null;
        const jobs = await feature.listJobs({
          ...(state ? { state } : {}),
          ...(sid ? { sid } : {}),
          ...(consumer ? { consumer } : {}),
        });
        return Response.json({ jobs });
      }

      // POST /jobs/backfill
      if (method === 'POST' && sub === '/jobs/backfill') {
        const body = await readJsonBody(request);
        if (!body || !asString(body.sid) || !asString(body.projectId) || !Array.isArray(body.consumers)) {
          return Response.json({ error: 'validation_error' }, { status: 400 });
        }
        const jobs = await feature.backfill(body as unknown as BackfillInput);
        return Response.json({ jobs });
      }

      // /jobs/:jobId and sub-actions
      const jobMatch = /^\/jobs\/([^/]+)(?:\/(cancel|resolve-review))?$/.exec(sub);
      if (jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]!);
        const action = jobMatch[2];
        if (method === 'GET' && !action) {
          const [job, attempts, receipt] = await Promise.all([
            feature.getJob(jobId),
            feature.getAttempts(jobId),
            feature.getJobReceipt(jobId),
          ]);
          if (!job) return Response.json({ error: 'job_not_found' }, { status: 404 });
          return Response.json({ job, attempts, receipt });
        }
        if (method === 'POST' && action === 'cancel') {
          const body = await readJsonBody(request);
          const job = await feature.cancelJob(jobId, body ? asString(body.reason) : undefined);
          if (!job) return Response.json({ error: 'job_not_found' }, { status: 404 });
          return Response.json({ job });
        }
        if (method === 'POST' && action === 'resolve-review') {
          const body = await readJsonBody(request);
          if (!body || (body.action !== 'commit' && body.action !== 'requeue')) {
            return Response.json({ error: 'validation_error' }, { status: 400 });
          }
          const job = await feature.resolveNeedsReview(jobId, body as unknown as NeedsReviewResolution);
          if (!job) return Response.json({ error: 'job_not_found' }, { status: 404 });
          return Response.json({ job });
        }
      }

      // POST /triggers/scheduled
      if (method === 'POST' && sub === '/triggers/scheduled') {
        const body = await readJsonBody(request);
        if (!body || !asString(body.taskId) || !asString(body.scheduleRevision) || !asString(body.scheduledInstant)) {
          return Response.json({ error: 'validation_error' }, { status: 400 });
        }
        const outcome = await feature.triggerScheduledRun(caller, body as unknown as ScheduledTriggerInput);
        return Response.json(outcome);
      }

      // POST /triggers/scheduled/receipt
      if (method === 'POST' && sub === '/triggers/scheduled/receipt') {
        const body = await readJsonBody(request);
        if (!body || !asString(body.taskId) || !asString(body.scheduleRevision) || !asString(body.scheduledInstant)) {
          return Response.json({ error: 'validation_error' }, { status: 400 });
        }
        const receipt = await feature.queryScheduledRunReceipt(body as unknown as ScheduledTriggerInput);
        return Response.json(receipt);
      }

      // GET /knowledge (list short index)
      if (method === 'GET' && sub === '/knowledge') {
        const typesParam = url.searchParams.get('entityTypes');
        const entityTypes = typesParam
          ? (typesParam.split(',').filter(Boolean) as KnowledgeEntityType[])
          : undefined;
        const result = await feature.knowledge.list(caller, {
          ...(entityTypes ? { entityTypes } : {}),
          ...(url.searchParams.get('scope') ? { scope: url.searchParams.get('scope')! } : {}),
          ...(url.searchParams.get('projectId') ? { projectId: url.searchParams.get('projectId')! } : {}),
          ...(url.searchParams.get('agentKey') ? { agentKey: url.searchParams.get('agentKey')! } : {}),
          ...(url.searchParams.get('sid') ? { sid: url.searchParams.get('sid')! } : {}),
          ...(url.searchParams.get('jobId') ? { jobId: url.searchParams.get('jobId')! } : {}),
          includeInvalidated: url.searchParams.get('includeInvalidated') === 'true',
        });
        return Response.json(result);
      }

      // GET /knowledge/search
      if (method === 'GET' && sub === '/knowledge/search') {
        const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? '';
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        const result = await feature.knowledge.search(caller, {
          query: q,
          ...(limit && Number.isFinite(limit) ? { limit } : {}),
          ...(url.searchParams.get('projectId') ? { projectId: url.searchParams.get('projectId')! } : {}),
          ...(url.searchParams.get('scope') ? { scope: url.searchParams.get('scope')! } : {}),
          ...(url.searchParams.get('agentKey') ? { agentKey: url.searchParams.get('agentKey')! } : {}),
        });
        return Response.json(result);
      }

      // POST /knowledge/mutate
      if (method === 'POST' && sub === '/knowledge/mutate') {
        const body = await readJsonBody(request);
        if (
          !body ||
          !asString(body.entityType) ||
          !asString(body.id) ||
          !asString(body.operationId) ||
          typeof body.expectedRevision !== 'number' ||
          !isRecord(body.patch)
        ) {
          return Response.json({ error: 'validation_error' }, { status: 400 });
        }
        const outcome = await feature.knowledge.mutate(caller, body as unknown as KnowledgeMutateInput);
        return Response.json(outcome, { status: outcome.rejectedReason === 'forbidden' ? 403 : 200 });
      }

      // POST /knowledge/memory/:id/forget or /restore
      const memActionMatch = /^\/knowledge\/memory\/([^/]+)\/(forget|restore)$/.exec(sub);
      if (method === 'POST' && memActionMatch) {
        const id = decodeURIComponent(memActionMatch[1]!);
        const action = memActionMatch[2]!;
        const body = await readJsonBody(request);
        if (!body || !asString(body.operationId)) {
          return Response.json({ error: 'validation_error' }, { status: 400 });
        }
        if (action === 'forget') {
          const report = await feature.knowledge.forget(caller, {
            id,
            operationId: body.operationId as string,
            ...(asString(body.reason) ? { reason: asString(body.reason) } : {}),
          } satisfies ForgetMemoryInput);
          return Response.json(report);
        }
        if (typeof body.expectedForgottenRevision !== 'number' || typeof body.body !== 'string') {
          return Response.json({ error: 'validation_error' }, { status: 400 });
        }
        const res = await feature.knowledge.restore(caller, {
          ...(body as unknown as Omit<RestoreMemoryInput, 'id'>),
          id,
        });
        if (!res.ok) {
          return Response.json({ error: res.code, message: res.message }, { status: res.status });
        }
        return Response.json({ ok: true, record: res.record });
      }

      // GET /knowledge/:entityType/:id
      const readMatch = /^\/knowledge\/(memory|matter|summary)\/([^/]+)$/.exec(sub);
      if (method === 'GET' && readMatch) {
        const entityType = readMatch[1] as KnowledgeEntityType;
        const id = decodeURIComponent(readMatch[2]!);
        const res = await feature.knowledge.read(caller, { entityType, id });
        if (!res.ok) {
          return Response.json({ error: res.code, message: res.message }, { status: res.status });
        }
        return Response.json({ record: res.record });
      }

      // POST /import/runmark
      if (method === 'POST' && sub === '/import/runmark') {
        const body = await readJsonBody(request);
        if (!body || !asString(body.sourceSystem) || !asString(body.watermark) || !Array.isArray(body.items)) {
          return Response.json({ error: 'validation_error' }, { status: 400 });
        }
        const report = await feature.knowledge.importRunmark(caller, body as unknown as RunmarkImportPayload);
        return Response.json(report);
      }

      // GET /import/runmark/conflicts
      if (method === 'GET' && sub === '/import/runmark/conflicts') {
        const conflicts = await feature.knowledge.listImportConflicts();
        return Response.json({ conflicts });
      }

      return Response.json({ error: 'not_found' }, { status: 404 });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'internal_error';
      if (message.startsWith('forbidden')) {
        return Response.json({ error: message }, { status: 403 });
      }
      return Response.json({ error: message }, { status: 400 });
    }
  };
}
