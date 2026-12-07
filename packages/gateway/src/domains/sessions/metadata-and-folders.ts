import path from 'node:path';
import { Context, Effect, Layer, Stream } from 'effect';
import { GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus } from '../../core/event-bus.ts';
import type { GatewayRouter } from '../../core/router.ts';
import { SessionProjector, type SessionIndexApi } from './session-index.ts';
import {
  SessionUpstream, bodyRoute, canonical, createSerialQueue, errorStatus, isNotFound, isPlainObject, json,
  openCodeClient, readJsonFile, route, writeJsonFile, type Json, type SessionUpstreamService,
} from './shared.ts';

export type Publish = (type: string, properties: Json) => void;

/** RFC 7386 JSON merge patch. */
export const mergeMetadataPatch = (current: unknown, patch: unknown): Json => {
  const base: Json = isPlainObject(current) ? { ...current } : {};
  if (!isPlainObject(patch)) return base;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete base[key];
    else base[key] = isPlainObject(value) ? mergeMetadataPatch(base[key], value) : value;
  }
  return base;
};

/** Host archive stamp: positive = archived, 0 = explicit unarchive, absent = follow upstream. */
export const projectSessionWithMetadata = (session: Json, stored: Json | undefined): Json => {
  const metadata = stored ? mergeMetadataPatch(session.metadata, stored) : (session.metadata as Json | undefined);
  const hostArchivedAt = metadata?.yuri?.archive?.archivedAt;
  const time: Json = { ...(session.time as Json | undefined) };
  if (typeof hostArchivedAt === 'number') {
    if (hostArchivedAt > 0) time.archived = Math.trunc(hostArchivedAt);
    else delete time.archived;
  }
  const indexedActivity = (session.metadata as Json | undefined)?.yuri?.titleRefresh?.activityUpdatedAt;
  if (typeof indexedActivity === 'number' && metadata?.yuri?.titleRefresh
    && !(metadata.yuri.titleRefresh.activityUpdatedAt >= indexedActivity)) {
    metadata.yuri.titleRefresh = { ...metadata.yuri.titleRefresh, activityUpdatedAt: indexedActivity };
  }
  return { ...session, ...(metadata ? { metadata } : {}), time };
};

export const createSessionMetadata = (options: { dataDir: string; upstream: SessionUpstreamService }) => {
  const file = path.join(options.dataDir, 'sessions-metadata.json');
  const serial = createSerialQueue();
  let entries: Map<string, Json> | null = null;

  /** A failed or corrupt read is never an empty catalog: the store stays unwritable. */
  const load = async (): Promise<Map<string, Json>> => {
    if (entries) return entries;
    let parsed: unknown;
    try {
      parsed = await readJsonFile(file);
      if (parsed !== undefined && !isPlainObject(parsed)) throw new Error('not an object');
    } catch {
      throw new Error('session metadata could not be read');
    }
    entries ??= new Map(Object.entries((parsed ?? {}) as Json));
    return entries;
  };

  const write = (sessionID: string, patch: Json, { allowArchive = false } = {}) => serial(async () => {
    const current = await load();
    const client = openCodeClient(options.upstream);
    const record = (await client.session.get({ sessionID }, { signal: AbortSignal.timeout(10_000) })) as Json;
    const base = mergeMetadataPatch(current.get(sessionID), record.metadata);
    const merged = mergeMetadataPatch(base, patch);
    if (!allowArchive) {
      // Generic patches cannot set or wipe Host archive, including through null ancestor deletes.
      const archive = base.yuri?.archive;
      if (archive !== undefined) merged.yuri = { ...(merged.yuri as Json | undefined), archive };
      else if (merged.yuri) delete merged.yuri.archive;
    }
    // The OpenCode record is the durable copy; publish the side cache only after both writes land.
    await client.session.update({ sessionID, metadata: merged as never }, { signal: AbortSignal.timeout(10_000) });
    const next = new Map(current);
    if (Object.keys(merged).length) next.set(sessionID, merged);
    else next.delete(sessionID);
    await writeJsonFile(file, Object.fromEntries(next));
    entries = next;
    return { metadata: merged, record };
  });

  return {
    record: async (sessionID: string) =>
      (await openCodeClient(options.upstream).session.get({ sessionID }, { signal: AbortSignal.timeout(10_000) })) as Json,
    get: async (sessionID: string) => (await load()).get(sessionID),
    project: async (session: Json): Promise<Json> => projectSessionWithMetadata(session, (await load()).get(session.id)),
    set: write,
  };
};

export type SessionMetadataApi = ReturnType<typeof createSessionMetadata>;

const TITLE_THROTTLE_MS = 5 * 60 * 1000;

export type TitleGenerator = (input: { sessionID: string; text: string }) => Promise<string | null>;

/**
 * Sparse sidebar title hook: first user admission of a new root session, or an
 * explicit request. Background refreshes are throttled; a failed or empty
 * generation leaves the existing title untouched.
 */
export const createSessionTitles = (options: {
  upstream: SessionUpstreamService;
  now?: () => number;
}) => {
  const now = options.now ?? Date.now;
  let generator: TitleGenerator | null = null;
  const armed = new Set<string>();
  const refreshedAt = new Map<string, number>();
  const running = new Set<string>();

  const refresh = async (sessionID: string, text: string, { manual = false } = {}): Promise<boolean> => {
    if (!generator || running.has(sessionID)) return false;
    if (!manual && now() - (refreshedAt.get(sessionID) ?? -Infinity) < TITLE_THROTTLE_MS) return false;
    running.add(sessionID);
    try {
      const title = (await generator({ sessionID, text: text.slice(0, 4000) }))?.trim();
      if (!title) return false;
      await openCodeClient(options.upstream).session.update({ sessionID, title: title.slice(0, 200) });
      refreshedAt.set(sessionID, now());
      return true;
    } catch {
      return false;
    } finally {
      running.delete(sessionID);
    }
  };

  return {
    setGenerator: (next: TitleGenerator | null) => { generator = next; },
    arm: (sessionID: string) => {
      armed.add(sessionID);
      if (armed.size > 512) armed.delete(armed.values().next().value!);
    },
    observeUserMessage: async (sessionID: string, text: string) => {
      if (!generator || !armed.delete(sessionID) || !text.trim()) return false;
      return refresh(sessionID, text);
    },
    refresh,
  };
};

export type SessionTitlesApi = ReturnType<typeof createSessionTitles>;

const emptyFolders = () => ({ version: 1, foldersMap: {}, collapsedFolderIds: [], updatedAt: 0 });
const emptyOrder = () => ({ revision: 0, sessionOrderByScope: {} as Json, sessionOrderActivityByScope: {} as Json });

export const createSessionFolders = (options: { dataDir: string; publish: Publish }) => {
  const foldersFile = path.join(options.dataDir, 'sessions-directories.json');
  const orderFile = path.join(options.dataDir, 'session-order.json');
  const serial = createSerialQueue();

  const readOrder = async () => {
    const snapshot = (await readJsonFile(orderFile)) as ReturnType<typeof emptyOrder> | undefined;
    if (snapshot === undefined) return emptyOrder();
    if (!Number.isSafeInteger(snapshot?.revision) || snapshot.revision < 0
      || !isPlainObject(snapshot.sessionOrderByScope) || !isPlainObject(snapshot.sessionOrderActivityByScope)) {
      throw new Error('Invalid session order file');
    }
    return snapshot;
  };

  return {
    readFolders: () => serial(async () => (await readJsonFile(foldersFile)) ?? emptyFolders()),
    writeFolders: (body: Json) => serial(async () => {
      await writeJsonFile(foldersFile, body);
      options.publish('yuri:session-folders-changed', { occurredAt: Date.now() });
    }),
    readOrder: () => serial(readOrder),
    writeOrder: (input: { scopeKey: string; order: string[]; activity: Json; onlyIfAbsent?: boolean }) => serial(async () => {
      const current = await readOrder();
      if (input.onlyIfAbsent && Object.hasOwn(current.sessionOrderByScope, input.scopeKey)) return current;
      const next = {
        revision: current.revision + 1,
        sessionOrderByScope: { ...current.sessionOrderByScope, [input.scopeKey]: [...new Set(input.order)] },
        sessionOrderActivityByScope: { ...current.sessionOrderActivityByScope, [input.scopeKey]: input.activity },
      };
      await writeJsonFile(orderFile, next);
      options.publish('yuri:session-order-changed', { occurredAt: Date.now() });
      return next;
    }),
  };
};

export type SessionFoldersApi = ReturnType<typeof createSessionFolders>;

const REGISTRY_MAX = 500;
const REGISTRY_TTL_MS = 5 * 60 * 1000;
const optionalString = (value: unknown) => value === undefined || value === null || typeof value === 'string';

const validateConversation = (body: Json): string[] => {
  const errors: string[] = [];
  const allowed = new Set(['input', 'directory', 'messageID', 'model', 'parts', 'title', 'parentID', 'agent', 'variant', 'metadata', 'skills']);
  for (const key of Object.keys(body)) if (!allowed.has(key)) errors.push(`Unknown field "${key}" is not allowed`);
  const required = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  if (body.input?.type !== 'prompt') errors.push('input.type must be "prompt"');
  if (!required(body.directory)) errors.push('directory must be a non-empty string');
  if (!required(body.messageID)) errors.push('messageID must be a non-empty string');
  if (!required(body.model?.providerID) || !required(body.model?.modelID)) errors.push('model must provide providerID and modelID');
  if (!Array.isArray(body.parts) || body.parts.length === 0) errors.push('parts must contain at least one part');
  else if (body.parts.some((part: Json) => !(
    (part?.type === 'text' && required(part.text))
    || (part?.type === 'file' && required(part.mime) && required(part.url))
    || (part?.type === 'agent' && required(part.name))
  ))) errors.push('parts must be valid text, file or agent parts');
  if (body.skills !== undefined && (!Array.isArray(body.skills) || body.skills.some((skill: Json) => !required(skill?.id)))) {
    errors.push('skills must be an array of non-empty skill ids');
  }
  for (const key of ['title', 'parentID', 'agent', 'variant']) if (!optionalString(body[key])) errors.push(`${key} must be a string`);
  if (body.metadata !== undefined && !isPlainObject(body.metadata)) errors.push('metadata must be an object if provided');
  return errors;
};

type ConversationResult = Json & { ok: boolean; phase?: string };

/** Idempotent create-session + first prompt, keyed by the client messageID. */
export const createConversations = (options: {
  upstream: SessionUpstreamService;
  onSessionCreated?: (sessionID: string) => void;
  now?: () => number;
}) => {
  const now = options.now ?? Date.now;
  const registry = new Map<string, { fingerprint: string; promise: Promise<ConversationResult>; completedAt?: number }>();

  const createAndPrompt = async (body: Json): Promise<ConversationResult> => {
    const client = openCodeClient(options.upstream);
    let session: Json;
    try {
      session = (await client.session.create({
        location: { directory: body.directory.trim() },
        ...(body.title ? { title: body.title } : {}),
        ...(body.parentID ? { parentID: body.parentID } : {}),
        ...(body.agent ? { agent: body.agent } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
        model: { id: body.model.modelID, providerID: body.model.providerID, ...(body.variant ? { variant: body.variant } : {}) },
      }, { signal: AbortSignal.timeout(30_000) })) as Json;
    } catch (error) {
      const status = errorStatus(error);
      return { ok: false, phase: 'create', error: 'Failed to create session', ...(status ? { status } : {}) };
    }
    if (!session?.id) return { ok: false, phase: 'create', error: 'Failed to create session' };
    options.onSessionCreated?.(session.id);

    const parts = body.parts as Json[];
    const messageID = body.messageID.trim();
    const files = parts.filter((part) => part.type === 'file')
      .map((part) => ({ uri: part.url, ...(part.filename ? { name: part.filename } : {}) }));
    const agents = parts.filter((part) => part.type === 'agent').map((part) => ({ name: part.name }));
    try {
      const inbox = await client.session.prompt({
        sessionID: session.id,
        id: messageID,
        text: parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n'),
        ...(files.length ? { files } : {}),
        ...(agents.length ? { agents } : {}),
        ...(body.skills?.length ? { skills: body.skills.map((skill: Json) => ({ id: skill.id, name: skill.id })) } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
        delivery: 'steer',
      } as never, { signal: AbortSignal.timeout(45_000) });
      return { ok: true, session, messageID, ...(inbox ? { inbox } : {}) };
    } catch (error) {
      const status = errorStatus(error);
      const tagged = typeof (error as Json)?._tag === 'string';
      const ambiguous = status ? status === 408 || status === 429 || status >= 500 : !tagged;
      return { ok: false, phase: 'prompt', session, messageID, ambiguous, error: 'Failed to submit prompt', ...(status ? { status } : {}) };
    }
  };

  const run = async (body: Json): Promise<{ status: number; body: Json }> => {
    const errors = validateConversation(body);
    if (errors.length) return { status: 400, body: { ok: false, phase: 'validate', error: 'Invalid request', errors } };
    for (const [key, entry] of registry) {
      if (entry.completedAt !== undefined && now() - entry.completedAt >= REGISTRY_TTL_MS) registry.delete(key);
    }
    const key = body.messageID.trim() as string;
    const fingerprint = canonical(body)!;
    let entry = registry.get(key);
    if (entry && entry.fingerprint !== fingerprint) {
      return { status: 409, body: { ok: false, phase: 'conflict', error: 'Conversation operation conflict' } };
    }
    if (!entry) {
      if (registry.size >= REGISTRY_MAX) {
        const oldest = [...registry].find(([, value]) => value.completedAt !== undefined);
        if (!oldest) return { status: 503, body: { ok: false, phase: 'unavailable', error: 'Conversation service busy' } };
        registry.delete(oldest[0]);
      }
      const created: { fingerprint: string; promise: Promise<ConversationResult>; completedAt?: number } = {
        fingerprint,
        promise: createAndPrompt(body).then((result) => {
          created.completedAt = now();
          return result;
        }, (error) => {
          registry.delete(key);
          throw error;
        }),
      };
      registry.set(key, created);
      entry = created;
    }
    const result = await entry.promise;
    if (result.ok) return { status: 201, body: result };
    if (result.phase === 'create') {
      const status = result.status as number | undefined;
      return { status: status && status >= 400 && status < 500 && status !== 408 && status !== 429 ? 400 : 502, body: result };
    }
    return { status: result.ambiguous ? 502 : 400, body: result };
  };

  return { run };
};

export type ConversationsApi = ReturnType<typeof createConversations>;

export interface SessionMetadataDomain {
  readonly metadata: SessionMetadataApi;
  readonly titles: SessionTitlesApi;
  readonly folders: SessionFoldersApi;
  readonly conversations: ConversationsApi;
  readonly publish: Publish;
}

export class SessionMetadataService extends Context.Service<SessionMetadataService, SessionMetadataDomain>()(
  '@yuriai/gateway/sessions/SessionMetadataService',
) {}

const MetadataLive = Layer.effect(
  SessionMetadataService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const upstream = yield* SessionUpstream;
    const bus = yield* CanonicalEventBus;
    const publish: Publish = (type, properties) => {
      Effect.runFork(bus.publish({
        type,
        properties,
        sessionId: typeof properties.sessionID === 'string' ? properties.sessionID : undefined,
        persist: false,
      }));
    };
    const titles = createSessionTitles({ upstream });
    yield* Effect.forkScoped(bus.subscribe().pipe(
      Stream.filter((event) => event.type === 'message.updated' && !event.targetHostId),
      Stream.runForEach((event) => Effect.promise(async () => {
        const info = (event.properties as Json).info as Json | undefined;
        const parts = (event.properties as Json).parts as Json[] | undefined;
        if (info?.role !== 'user' || !event.sessionId) return;
        await titles.observeUserMessage(event.sessionId, (parts ?? []).map((part) => part?.text ?? '').join('\n'));
      })),
    ));
    return {
      metadata: createSessionMetadata({ dataDir: config.dataDir, upstream }),
      titles,
      folders: createSessionFolders({ dataDir: config.dataDir, publish }),
      conversations: createConversations({ upstream, onSessionCreated: titles.arm }),
      publish,
    };
  }),
);

const ProjectorLive = Layer.effect(
  SessionProjector,
  Effect.gen(function* () {
    const { metadata } = yield* SessionMetadataService;
    return { project: metadata.project };
  }),
);

export const SessionMetadataLive = ProjectorLive.pipe(Layer.provideMerge(MetadataLive));

export const registerSessionMetadataRoutes = (router: GatewayRouter, domain: SessionMetadataDomain, index: SessionIndexApi) => {
  const { metadata, folders, conversations, publish } = domain;
  const failure = (error: unknown) => {
    if (isNotFound(error)) return json({ error: 'session not found', code: 'not_found' }, 404);
    const message = error instanceof Error ? error.message : '';
    return /could not be read/.test(message)
      ? json({ error: 'session metadata could not be read' }, 503)
      : json({ error: 'Failed to store session metadata' }, 500);
  };

  router.get('/api/yuri/sessions/:id/metadata', route(async ({ params }) => {
    try {
      return json({ metadata: (await metadata.get(params.id!)) ?? {} });
    } catch (error) {
      return failure(error);
    }
  }));

  router.put('/api/yuri/sessions/:id/metadata', bodyRoute(async ({ params }, body) => {
    if (!isPlainObject(body.patch)) return json({ error: 'patch must be an object' }, 400);
    try {
      const result = await metadata.set(params.id!, body.patch);
      if (result.metadata.yuri?.worker?.parentSessionID) index.remove(params.id!);
      publish('yuri:session-metadata', { sessionID: params.id!, metadata: result.metadata });
      return json({ metadata: result.metadata });
    } catch (error) {
      return failure(error);
    }
  }));

  router.put('/api/yuri/sessions/:id/archive', bodyRoute(async ({ params }, body) => {
    const archivedAt = body.archivedAt;
    if (typeof archivedAt !== 'number' || !Number.isFinite(archivedAt) || archivedAt < 0) {
      return json({ error: 'archivedAt must be a finite number >= 0', code: 'validation_error' }, 400);
    }
    const normalize = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '');
    let result: Awaited<ReturnType<SessionMetadataApi['set']>>;
    try {
      const upstream = await metadata.record(params.id!);
      const directory = normalize(upstream.location?.directory ?? upstream.directory);
      const hint = normalize(body.directory);
      if (hint && directory && hint !== directory) {
        return json({ error: 'directory does not match the upstream session', code: 'directory_mismatch' }, 403);
      }
      result = await metadata.set(params.id!, { yuri: { archive: { archivedAt: Math.trunc(archivedAt) } } }, { allowArchive: true });
    } catch (error) {
      return failure(error);
    }
    const session = projectSessionWithMetadata(result.record, result.metadata);
    let indexResult: Json | undefined;
    try {
      if (archivedAt > 0) index.remove(params.id!);
      else index.upsert(session);
      index.publishChange();
    } catch {
      indexResult = { ok: false, retryable: true };
    }
    publish('session.updated', { sessionID: params.id!, info: session });
    return json({ session, ...(indexResult ? { index: indexResult } : {}) });
  }));

  router.get('/api/session-folders', route(async () => {
    try {
      return json(await folders.readFolders());
    } catch {
      return json({ error: 'Failed to read session folders' }, 500);
    }
  }));
  router.post('/api/session-folders', bodyRoute(async (_ctx, body) => {
    try {
      await folders.writeFolders(body);
      return json({ success: true });
    } catch {
      return json({ error: 'Failed to write session folders' }, 500);
    }
  }, 4 * 1024 * 1024));

  router.get('/api/session-folders/order', route(async () => {
    try {
      return json(await folders.readOrder());
    } catch {
      return json({ error: 'Failed to read session order' }, 500);
    }
  }));
  router.post('/api/session-folders/order', bodyRoute(async (_ctx, body) => {
    const { scopeKey, order, activity, onlyIfAbsent } = body;
    if (typeof scopeKey !== 'string' || !scopeKey.trim() || scopeKey.length > 4096
      || !Array.isArray(order) || order.length > 10_000
      || !order.every((id) => typeof id === 'string' && id.length > 0 && id.length < 512)
      || !isPlainObject(activity) || Object.keys(activity).length > 10_000
      || !Object.values(activity).every((value) => typeof value === 'number' && Number.isFinite(value))
      || (onlyIfAbsent !== undefined && typeof onlyIfAbsent !== 'boolean')) {
      return json({ error: 'Invalid session order' }, 400);
    }
    try {
      return json(await folders.writeOrder({ scopeKey, order, activity, onlyIfAbsent }));
    } catch {
      return json({ error: 'Failed to write session order' }, 500);
    }
  }, 4 * 1024 * 1024));

  router.post('/api/yuri/conversations', bodyRoute(async (_ctx, body) => {
    const result = await conversations.run(body);
    return json(result.body, result.status);
  }, 72 * 1024 * 1024));
};
