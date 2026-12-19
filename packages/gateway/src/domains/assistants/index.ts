import { Effect, Layer } from 'effect';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { AutoPoliciesService, AutoPoliciesServiceLive, type AutoPoliciesShape } from '../automation/auto-policies.ts';
import {
  MANAGED_SCHEDULED_TASK_PATH,
  MANAGED_SCHEDULED_TASK_TOKEN_HEADER,
  ScheduledTasksService,
  ScheduledTasksServiceLive,
  type RunQuery,
  type ScheduledTasksServiceShape,
} from '../automation/scheduled-tasks.ts';
import {
  AssistantChannelsService,
  AssistantChannelsServiceLive,
  OUTBOUND_MAX_IMAGES,
  type AssistantChannelsServiceShape,
} from './channels.ts';
import {
  AssistantsService,
  AssistantsServiceLive,
  ATTACHMENT_MAX_BYTES,
  isSafeInlineImageMime,
  type AssistantsServiceShape,
} from './service.ts';
import { httpError, invalid, isPlainObject, json, readBytes, readObject, requireText, route } from './support.ts';
import { PersonalWeixinService, PersonalWeixinServiceLive, type PersonalWeixinServiceShape } from './weixin.ts';

export * from './service.ts';
export * from './channels.ts';
export * from './channel-adapters.ts';
export * from './weixin.ts';
export * from './weixin-api.ts';
export * from './execution-target.ts';
export * from './progressive-tools.ts';
export * from './ports.ts';
export * from '../automation/ports.ts';
export * from '../automation/scheduled-tasks.ts';
export * from '../automation/auto-policies.ts';

/** Base64 expands the 50 MiB image batch by a third; the remainder covers text and JSON. */
const SEND_BODY_MAX_BYTES = 72 * 1024 * 1024;

/** Requires GatewayConfig, SqliteManager and CanonicalEventBus from the host. */
export const AssistantsAndAutomationLive = Layer.mergeAll(
  AssistantChannelsServiceLive,
  PersonalWeixinServiceLive,
  ScheduledTasksServiceLive,
  AutoPoliciesServiceLive,
).pipe(Layer.provideMerge(AssistantsServiceLive));

export interface AssistantsAndAutomationServices {
  readonly assistants: AssistantsServiceShape;
  readonly channels: AssistantChannelsServiceShape;
  readonly weixin: PersonalWeixinServiceShape;
  readonly scheduledTasks: ScheduledTasksServiceShape;
  readonly policies: AutoPoliciesShape;
}

export const assistantsAndAutomationServices = Effect.gen(function* () {
  return {
    assistants: yield* AssistantsService,
    channels: yield* AssistantChannelsService,
    weixin: yield* PersonalWeixinService,
    scheduledTasks: yield* ScheduledTasksService,
    policies: yield* AutoPoliciesService,
  } satisfies AssistantsAndAutomationServices;
});

/** Channel and WeChat responses describe credentials and QR codes, so they are never cached. */
const privateJson = (body: unknown, status = 200) => json(body, status, { 'Cache-Control': 'no-store' });

const outboundImages = (value: unknown) => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalid('images must be an array', 'images');
  if (value.length > OUTBOUND_MAX_IMAGES) {
    throw httpError(413, 'too_many_images', `At most ${OUTBOUND_MAX_IMAGES} images per batch`);
  }
  return value.map((image) => {
    if (!isPlainObject(image) || typeof image.data !== 'string' || !String(image.mimeType).startsWith('image/')) {
      throw invalid('Each image requires an image mimeType and base64 data', 'images');
    }
    return {
      name: typeof image.name === 'string' ? image.name.slice(0, 200) : 'image',
      mimeType: String(image.mimeType),
      bytes: new Uint8Array(Buffer.from(image.data, 'base64')),
    };
  });
};

const questionDirectory = (ctx: RouteContext, body: Record<string, unknown>) => {
  const explicit = ctx.query.get('directory') || (typeof body.directory === 'string' ? body.directory : '');
  if (explicit) return explicit;
  const header = ctx.headers.get('x-opencode-directory') ?? '';
  if (ctx.headers.get('x-opencode-directory-encoding') !== 'uri') return header;
  try {
    return decodeURIComponent(header);
  } catch {
    return header;
  }
};

export function registerAssistantsAndAutomationRoutes(
  router: GatewayRouter,
  services: AssistantsAndAutomationServices,
): GatewayRouter {
  registerAssistantRoutes(router, services);
  registerChannelRoutes(router, services);
  registerScheduledTaskRoutes(router, services.scheduledTasks);
  registerPolicyRoutes(router, services.policies);
  return router;
}

function registerAssistantRoutes(
  router: GatewayRouter,
  { assistants, channels, weixin, scheduledTasks }: AssistantsAndAutomationServices,
) {
  const base = '/api/yuri/assistants';
  const one = `${base}/:assistantID`;
  const id = (ctx: RouteContext) => ctx.params.assistantID!;
  const body = (ctx: RouteContext) => readObject(ctx.request);

  const gone = route(() => json({ error: 'Assistant topics were removed', code: 'topics_removed' }, 410));
  for (const path of [`${base}/topics`, `${base}/topics/*`, `${one}/topics`, `${one}/topics/*`]) router.all(path, gone);

  const snapshot = route(async () => {
    await assistants.ensureDefaultAssistant();
    const raw = assistants.snapshot();
    const enterpriseSummaries = channels.summaries();
    const weixinSummaries = weixin.summaries();
    if (!enterpriseSummaries.size && !weixinSummaries.size) return json(raw);
    return json({
      ...raw,
      assistants: (raw.assistants as ReadonlyArray<Record<string, unknown>>).map((entry) => {
        const assistantID = String(entry.id ?? '');
        const ent = enterpriseSummaries.get(assistantID);
        const wx = weixinSummaries.get(assistantID);
        if (!ent && !wx) return entry;
        return {
          ...entry,
          channels: {
            ...(ent ?? {}),
            ...(wx ? { weixin: wx } : {}),
          },
        };
      }),
    });
  });
  router.get(base, snapshot);
  router.get(`${base}/snapshot`, snapshot);
  router.get(`${base}/capability`, route(() => json(assistants.capability())));
  router.post(base, route(async (ctx) => json(assistants.createAssistant(await body(ctx)), 201)));
  router.put(`${base}/settings`, route(async (ctx) => json(assistants.setSettings(await body(ctx)))));
  router.get(
    `${base}/share-operations/:operationID`,
    route((ctx) => json(assistants.shareOperation(ctx.params.operationID!))),
  );

  router.patch(one, route(async (ctx) => json(assistants.updateAssistant(id(ctx), await body(ctx)))));
  router.delete(
    one,
    route(async (ctx) => {
      const input = await body(ctx);
      const expected = input.expectedRevision ?? Number(ctx.query.get('expectedRevision') ?? Number.NaN);
      const result = assistants.removeAssistant(id(ctx), expected);
      await Promise.all([channels.forget(id(ctx)), weixin.forget(id(ctx))]);
      return json(result);
    }),
  );

  router.post(`${one}/session/ensure`, route(async (ctx) => json(await assistants.ensure(id(ctx)))));
  router.post(`${one}/session/new`, route(async (ctx) => json(await assistants.createNew(id(ctx)))));
  router.post(`${one}/session/compact`, route(async (ctx) => json(await assistants.compact(id(ctx), await body(ctx)))));
  router.post(`${one}/session/abort`, route(async (ctx) => json(await assistants.abort(id(ctx), await body(ctx)))));

  router.get(
    `${one}/messages`,
    route(async (ctx) => json(await assistants.historicalMessages(id(ctx), Object.fromEntries(ctx.query)))),
  );
  router.post(`${one}/messages`, route(async (ctx) => json(await assistants.send(id(ctx), await body(ctx)), 202)));

  router.get(
    `${one}/contact/messages`,
    route((ctx) =>
      json(
        assistants.contactMessages(id(ctx), {
          before: ctx.query.get('before'),
          cursor: ctx.query.get('cursor'),
          limit: ctx.query.get('limit'),
          messageID: ctx.query.get('messageID'),
        }),
      ),
    ),
  );
  router.post(`${one}/contact/clear-memory`, route((ctx) => json(assistants.clearContactMemory(id(ctx)))));
  router.post(`${one}/contact/reset`, route((ctx) => json(assistants.resetContact(id(ctx)))));
  router.post(`${one}/contact/read`, route(async (ctx) => json(assistants.markContactRead(id(ctx), await body(ctx)))));
  router.post(
    `${one}/contact/cards`,
    route(async (ctx) => json(await assistants.appendContactCard(id(ctx), await body(ctx)), 201)),
  );
  router.post(
    `${one}/contact/dm`,
    route(async (ctx) => json(await assistants.deliverPeerMessage(id(ctx), await body(ctx)), 201)),
  );
  router.post(`${one}/share`, route(async (ctx) => json(await assistants.share(id(ctx), await body(ctx)), 202)));

  const upload = (param: string) =>
    route(async (ctx) => {
      const filename = ctx.headers.get('x-attachment-filename') ?? ctx.query.get('filename');
      let decoded = filename;
      try {
        decoded = filename === null ? null : decodeURIComponent(filename);
      } catch {
        // Keep the literal header value when it is not URI encoded.
      }
      const shaHeader = ctx.headers.get('x-content-sha256');
      const lenHeader = ctx.headers.get('content-length');
      const declaredSize = lenHeader && /^\d+$/.test(lenHeader.trim()) ? Number(lenHeader.trim()) : null;
      const useStream = Boolean(ctx.request.body && shaHeader && declaredSize !== null && declaredSize > 0);
      const mime = ctx.headers.get('content-type') || 'application/octet-stream';
      const generation = ctx.headers.get('x-contact-generation') ?? ctx.query.get('generation');
      const result = await assistants.putAttachment(id(ctx), ctx.params[param]!, {
        ...(useStream
          ? { stream: ctx.request.body as unknown as AsyncIterable<Uint8Array>, size: declaredSize }
          : { bytes: await readBytes(ctx.request, ATTACHMENT_MAX_BYTES) }),
        mime,
        filename: decoded,
        sha256: shaHeader,
        generation,
        signal: ctx.request.signal,
      });
      return json(result, 201);
    });
  router.put(`${one}/contact/attachments/uploads/:uploadID`, upload('uploadID'));
  router.get(
    `${one}/contact/attachments/uploads/:uploadID`,
    route((ctx) => json(assistants.getAttachmentReceipt(id(ctx), ctx.params.uploadID!))),
  );
  router.delete(
    `${one}/contact/attachments/uploads/:uploadID`,
    route(async (ctx) => {
      const input = await body(ctx).catch(() => ({}));
      const generation =
        (input as Record<string, unknown>).generation ??
        ctx.headers.get('x-contact-generation') ??
        ctx.query.get('generation');
      const descriptor =
        isPlainObject((input as Record<string, unknown>).descriptor)
          ? ((input as Record<string, unknown>).descriptor as Record<string, unknown>)
          : null;
      return json(assistants.retireAttachment(id(ctx), ctx.params.uploadID!, { generation: generation as any, descriptor }));
    }),
  );
  router.put(`${one}/contact/attachments/:attachmentID`, upload('attachmentID'));
  router.get(
    `${one}/contact/attachments/:attachmentID`,
    route(async (ctx) => {
      const file = await assistants.getAttachment(id(ctx), ctx.params.attachmentID!);
      const disposition = isSafeInlineImageMime(file.mime) ? 'inline' : 'attachment';
      const safeName = file.filename ?? 'attachment';
      return new Response(new Uint8Array(file.bytes), {
        headers: {
          'Content-Type': file.mime,
          'Content-Length': String(file.size),
          ETag: file.etag,
          'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(safeName)}`,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        },
      });
    }),
  );

  router.get(
    `${one}/scheduled-tasks`,
    route((ctx) => {
      const links = assistants.listScheduledTaskLinks(id(ctx));
      const enriched = links.map((link) => {
        let task = null;
        try {
          task = scheduledTasks.get(link.taskID, link.projectID).task;
        } catch {
          task = null;
        }
        return { ...link, task };
      });
      return json({ tasks: enriched, complete: enriched.every((entry) => entry.task !== null) });
    }),
  );

  // Assistant Code Mode Triggers (`/api/yuri/assistants/:assistantID/triggers*`)
  const triggersBase = `${one}/triggers`;
  const triggerId = (ctx: RouteContext) => ctx.params.triggerId!;
  router.get(
    triggersBase,
    route((ctx) => json({ triggers: assistants.listTriggers(id(ctx)), kinds: assistants.listTriggerKinds() })),
  );
  router.post(
    triggersBase,
    route(async (ctx) => json({ trigger: assistants.createTrigger(id(ctx), await body(ctx)) }, 201)),
  );
  router.get(
    `${triggersBase}/:triggerId`,
    route((ctx) => json({ trigger: assistants.getTrigger(id(ctx), triggerId(ctx)) })),
  );
  router.patch(
    `${triggersBase}/:triggerId`,
    route(async (ctx) => json({ trigger: assistants.updateTrigger(id(ctx), triggerId(ctx), await body(ctx)) })),
  );
  router.delete(
    `${triggersBase}/:triggerId`,
    route((ctx) => json(assistants.removeTrigger(id(ctx), triggerId(ctx)))),
  );
  router.post(
    `${triggersBase}/:triggerId/test`,
    route(async (ctx) => {
      const input: Record<string, unknown> = await readObject(ctx.request).catch(() => ({}));
      const waitParam = ctx.query.get('wait');
      const wait = waitParam === '1' || waitParam === 'true' || input.wait === true;
      const event = isPlainObject(input.event) ? (input.event as Record<string, unknown>) : undefined;
      return json(await assistants.testTrigger(id(ctx), triggerId(ctx), { ...(event ? { event } : {}), wait }));
    }),
  );
  router.get(
    `${triggersBase}/:triggerId/runs`,
    route((ctx) => {
      const limitRaw = ctx.query.get('limit');
      const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
      const before = ctx.query.get('before');
      const detail = ctx.query.get('detail') === '1' || ctx.query.get('detail') === 'true';
      return json(assistants.listTriggerRuns(id(ctx), triggerId(ctx), { limit, before, detail }));
    }),
  );
}

function registerChannelRoutes(router: GatewayRouter, { channels, weixin }: AssistantsAndAutomationServices) {
  const one = '/api/yuri/assistants/:assistantID';
  const channel = `${one}/channels/:provider`;
  const id = (ctx: RouteContext) => ctx.params.assistantID!;
  const provider = (ctx: RouteContext) => ctx.params.provider!;
  const body = (ctx: RouteContext) => readObject(ctx.request);

  const status = route((ctx) => privateJson(channels.status(id(ctx), provider(ctx))));
  router.get(channel, status);
  router.get(`${channel}/status`, status);
  router.put(channel, route(async (ctx) => privateJson(await channels.save(id(ctx), provider(ctx), await body(ctx)))));
  router.delete(channel, route(async (ctx) => privateJson(await channels.remove(id(ctx), provider(ctx)))));
  const reconnect = route(async (ctx) => privateJson(await channels.connect(id(ctx), provider(ctx))));
  router.post(`${channel}/connect`, reconnect);
  router.post(`${channel}/retry`, reconnect);
  router.post(
    `${channel}/disconnect`,
    route(async (ctx) => privateJson(await channels.disconnect(id(ctx), provider(ctx)))),
  );
  router.post(`${channel}/test`, route(async (ctx) => privateJson(await channels.test(id(ctx), provider(ctx)))));
  router.post(
    `${channel}/transfer`,
    route(async (ctx) => privateJson(await channels.transfer(id(ctx), provider(ctx), await body(ctx)))),
  );
  router.post(
    `${channel}/discover`,
    route(async (ctx) =>
      privateJson(await channels.discover(id(ctx), provider(ctx), await body(ctx), ctx.request.signal)),
    ),
  );
  router.post(`${channel}/discovery`, route(async (ctx) => privateJson(channels.startDiscovery(id(ctx), provider(ctx), await body(ctx)))));
  router.get(`${channel}/discovery/:id`, route((ctx) => privateJson(channels.discoveryStatus(id(ctx), provider(ctx), ctx.params.id!))));
  router.delete(`${channel}/discovery/:id`, route(async (ctx) => privateJson(await channels.cancelDiscovery(id(ctx), provider(ctx), ctx.params.id!))));
  router.post(
    `${channel}/send`,
    route(async (ctx) => {
      const input = await readObject(ctx.request, SEND_BODY_MAX_BYTES);
      return privateJson(
        await channels.send(id(ctx), provider(ctx), {
          deliveryId: requireText(input.deliveryId, 'deliveryId'),
          text: typeof input.text === 'string' ? input.text : undefined,
          chatId: typeof input.chatId === 'string' ? input.chatId : undefined,
          images: outboundImages(input.images),
        }),
      );
    }),
  );

  const wx = `${one}/weixin`;
  const login = route(async (ctx) => privateJson(await weixin.startLogin(id(ctx), (await body(ctx)).language)));
  router.get(wx, route((ctx) => privateJson(weixin.status(id(ctx)))));
  router.post(wx, login);
  router.delete(wx, route(async (ctx) => privateJson(await weixin.disconnect(id(ctx)))));
  router.post(`${wx}/login`, login);
  router.delete(`${wx}/login`, route(async (ctx) => privateJson(await weixin.cancelLogin(id(ctx)))));
  router.post(`${wx}/verify`, route(async (ctx) => privateJson(weixin.verify(id(ctx), (await body(ctx)).code))));
  router.post(`${wx}/retry`, route((ctx) => privateJson(weixin.retry(id(ctx)))));
  router.post(`${wx}/transfer`, route(async (ctx) => privateJson(await weixin.transfer(id(ctx), await body(ctx)))));
}

function registerScheduledTaskRoutes(router: GatewayRouter, tasks: ScheduledTasksServiceShape) {
  const base = '/api/yuri/scheduled-tasks';
  const one = `${base}/:taskId`;
  const taskId = (ctx: RouteContext) => ctx.params.taskId!;
  const projectId = (ctx: RouteContext) => ctx.query.get('projectId');
  const body = (ctx: RouteContext) => readObject(ctx.request, 1024 * 1024);
  const runQuery = (ctx: RouteContext): RunQuery => ({
    before: ctx.query.get('before'),
    limit: ctx.query.get('limit'),
    projectId: ctx.query.get('projectId'),
    taskId: ctx.query.get('taskId'),
  });
  /** The body is either the task itself or `{ projectId, task }`. */
  const taskInput = (input: Record<string, unknown>) => {
    if (isPlainObject(input.task)) return input.task;
    const { projectId: _projectId, ...task } = input;
    return task;
  };

  router.get(base, route(() => json({ tasks: tasks.list(), failedProjectIds: [] })));
  router.post(
    base,
    route(async (ctx) => {
      const input = await body(ctx);
      const project =
        input.projectId === undefined || input.projectId === null || input.projectId === ''
          ? ''
          : requireText(input.projectId, 'projectId');
      const result = await tasks.upsert(project, taskInput(input));
      return json(result, result.created ? 201 : 200);
    }),
  );
  router.get(`${base}/status`, route(() => json(tasks.status())));
  router.get(one, route((ctx) => json(tasks.get(taskId(ctx), projectId(ctx)))));
  router.patch(
    one,
    route(async (ctx) => {
      const input = await body(ctx);
      const project = projectId(ctx) ?? (typeof input.projectId === 'string' ? input.projectId : null);
      return json(await tasks.patch(taskId(ctx), taskInput(input), project));
    }),
  );
  router.delete(one, route(async (ctx) => json(await tasks.remove(taskId(ctx), projectId(ctx)))));
  router.post(`${one}/run`, route(async (ctx) => json(await tasks.runNow(taskId(ctx), projectId(ctx)))));
  router.post(`${one}/pause`, route(async (ctx) => json(await tasks.setEnabled(taskId(ctx), false, projectId(ctx)))));
  router.post(`${one}/resume`, route(async (ctx) => json(await tasks.setEnabled(taskId(ctx), true, projectId(ctx)))));

  router.get('/api/yuri/scheduled-task-runs', route((ctx) => json(tasks.listRuns(runQuery(ctx)))));
  router.get('/api/yuri/scheduled-task-runs/pending', route((ctx) => json(tasks.listPendingResults(runQuery(ctx)))));

  const project = '/api/projects/:projectId/scheduled-tasks';
  const projectOne = `${project}/:taskId`;
  router.get(project, route(async (ctx) => json({ tasks: await tasks.listForProject(ctx.params.projectId!) })));
  router.post(
    project,
    route(async (ctx) => {
      const result = await tasks.upsert(ctx.params.projectId!, taskInput(await body(ctx)));
      return json(result, result.created ? 201 : 200);
    }),
  );
  router.put(
    project,
    route(async (ctx) => {
      const result = await tasks.upsert(ctx.params.projectId!, taskInput(await body(ctx)));
      return json(result, result.created ? 201 : 200);
    }),
  );
  router.patch(
    project,
    route(async (ctx) => {
      const input = taskInput(await body(ctx));
      const id = requireText(input.id, 'id');
      return json(await tasks.patch(id, input, ctx.params.projectId!));
    }),
  );
  router.get(projectOne, route((ctx) => json(tasks.get(ctx.params.taskId!, ctx.params.projectId!))));
  router.put(
    projectOne,
    route(async (ctx) => {
      const result = await tasks.upsert(ctx.params.projectId!, { ...taskInput(await body(ctx)), id: ctx.params.taskId! });
      return json(result, result.created ? 201 : 200);
    }),
  );
  router.patch(
    projectOne,
    route(async (ctx) => json(await tasks.patch(ctx.params.taskId!, taskInput(await body(ctx)), ctx.params.projectId!))),
  );
  router.delete(projectOne, route(async (ctx) => json(await tasks.remove(ctx.params.taskId!, ctx.params.projectId!))));
  router.post(
    `${projectOne}/run`,
    route(async (ctx) => json(await tasks.runNow(ctx.params.taskId!, ctx.params.projectId!))),
  );
  router.post(
    `${projectOne}/pause`,
    route(async (ctx) => json(await tasks.setEnabled(ctx.params.taskId!, false, ctx.params.projectId!))),
  );
  router.post(
    `${projectOne}/resume`,
    route(async (ctx) => json(await tasks.setEnabled(ctx.params.taskId!, true, ctx.params.projectId!))),
  );

  router.post(
    MANAGED_SCHEDULED_TASK_PATH,
    route(async (ctx) => {
      const result = await tasks.managedTool(
        ctx.headers.get(MANAGED_SCHEDULED_TASK_TOKEN_HEADER),
        await readObject(ctx.request, 64 * 1024),
      );
      return json(result.body, result.status);
    }),
  );
}

function registerPolicyRoutes(router: GatewayRouter, { permission, question }: AutoPoliciesShape) {
  const body = (ctx: RouteContext) => readObject(ctx.request, 1024 * 1024);

  router.get('/api/permission-auto-accept', route(async () => json(await permission.snapshot())));
  router.put(
    '/api/permission-auto-accept/sessions/:id',
    route(async (ctx) => {
      const input = await body(ctx);
      const directory = typeof input.directory === 'string' ? input.directory : undefined;
      return json(await permission.setSessionPolicy(ctx.params.id!, input.enabled, directory));
    }),
  );

  router.get('/api/question-auto-delegate', route(() => json(question.snapshot())));
  router.put(
    '/api/question-auto-delegate',
    route(async (ctx) => json(await question.setEnabled((await body(ctx)).enabled))),
  );
  router.get('/api/question-auto-delegate/requests', route(() => json({ requests: question.snapshot().requests })));
  router.post(
    '/api/question-auto-delegate/requests/:requestID/pause',
    route(async (ctx) => {
      const input = await body(ctx);
      return json(
        question.pause({
          requestID: ctx.params.requestID!,
          sessionID: typeof input.sessionID === 'string' ? input.sessionID : undefined,
          directory: questionDirectory(ctx, input) || undefined,
          reason: input.reason,
        }),
      );
    }),
  );

  for (const kind of ['reply', 'reject'] as const) {
    router.post(
      `/api/question/:requestID/${kind}`,
      route(async (ctx) => {
        const input = await body(ctx);
        const result = await question.submit({
          requestID: ctx.params.requestID!,
          sessionID: typeof input.sessionID === 'string' ? input.sessionID : undefined,
          directory: questionDirectory(ctx, input) || undefined,
          kind,
          authority: 'manual',
          answers: input.answers,
        });
        return json(result.body, result.status);
      }),
    );
  }
}
