import { Effect } from 'effect';
import type { GatewayError } from '../core/errors.ts';
import type { CanonicalEventBusService } from '../core/event-bus.ts';
import type { SqliteDb } from '../core/sqlite.ts';
import type { AgentRuntimeDriver, RuntimeInstance } from '../core/types.ts';
import { isRecord } from '../core/values.ts';
import { isEngineModel, modelEngine } from './agent-turn.ts';
import type { BuiltinEngine, BuiltinMessage, BuiltinSessionInfo } from './drivers/builtin-engine.ts';
import { serviceWorkerParent } from './drivers/service-turn.ts';
import { normalizeServiceEndpoint, SHARED_SERVICE_INSTANCE_ID } from './drivers/opencode-shared-service.ts';
import { BUILTIN_INSTANCE_ID } from './drivers/opencode-builtin.ts';
import { openCodeSessionHandle, runtimeError } from './drivers/shared.ts';
import type { TrackedRuntimeDriver } from './supervisor.ts';

const localInstance = (instance: RuntimeInstance) => (instance.id === BUILTIN_INSTANCE_ID && instance.scope.kind === 'builtin' && instance.driverKind === 'opencode-builtin') || (instance.id === SHARED_SERVICE_INSTANCE_ID &&
  instance.scope.kind === 'local' && instance.driverKind === 'opencode-shared-service' &&
  (!instance.scope.endpointUrl || Boolean(normalizeServiceEndpoint({ url: instance.scope.endpointUrl }))));
const invalid = () => runtimeError(SHARED_SERVICE_INSTANCE_ID, 'RUNTIME_INVALID_RESPONSE', 'Invalid OpenCode response');
const conflict = (code = 'session_conflict') => Response.json({ code, error: 'Session already exists or is busy' }, { status: 409 });
const missing = () => Response.json({ error: 'Session not found' }, { status: 404 });
type Reply = Effect.Effect<Response, GatewayError>;
const partial = (data: unknown) => Response.json({ data, partial: true }, { status: 206, headers: { 'cache-control': 'no-store' } });
const json = (response: Response) => Effect.tryPromise({
  try: async () => {
    const value: unknown = await response.json();
    if (!isRecord(value)) throw invalid();
    return value;
  },
  catch: invalid,
});

function modelRef(value: string | undefined) {
  if (!value) return undefined;
  const [providerID, ...id] = value.split('/');
  return { providerID, id: id.join('/') };
}

function delegate(body: Record<string, unknown>) {
  const text = typeof body.text === 'string' ? body.text : Array.isArray(body.parts)
    ? body.parts.filter(isRecord).filter(part => part.type === 'text').map(part => part.text).join('\n') : '';
  return /^\s*\/delegate(?:\s|$)/.test(text);
}

// A merged page may stop partway through either source's opaque page.
interface SourcePosition {
  cursor: string | null;
  after?: string;
}
interface Position {
  upstream: SourcePosition;
  local: SourcePosition;
  asc: boolean;
}
const prefix = 'yr1.';
function sourcePosition(value: unknown): value is SourcePosition {
  return isRecord(value) && (value.cursor === null || typeof value.cursor === 'string') &&
    (value.after === undefined || typeof value.after === 'string');
}
function position(query: URLSearchParams): Position | null {
  const cursor = query.get('cursor');
  if (!cursor?.startsWith(prefix)) return { upstream: { cursor: cursor ?? '' }, local: { cursor: '' }, asc: query.get('order') === 'asc' };
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor.slice(prefix.length), 'base64url').toString());
    if (isRecord(value) && sourcePosition(value.upstream) && sourcePosition(value.local) && typeof value.asc === 'boolean') {
      return { upstream: value.upstream, asc: value.asc, local: value.local };
    }
  } catch { /* malformed cursor */ }
  return null;
}

function nextPage(payload: Record<string, unknown>) {
  if (payload.cursor == null) return null;
  if (!isRecord(payload.cursor)) return false;
  const next = payload.cursor.next;
  return next == null || next === '' ? null : typeof next === 'string' ? next : false;
}

type Row = Record<string, unknown> & { id: string; time: { created?: number; updated: number; archived?: number } };
function sessionRow(row: unknown): row is Row {
  return isRecord(row) && typeof row.id === 'string' && isRecord(row.time) && Number.isFinite(row.time.updated);
}

function source(pos: SourcePosition, fetchPage: (cursor: string) => Reply, include: (row: Row) => boolean) {
  let rows: Row[] = [];
  let index = 0;
  let next: string | null = null;
  const seen = new Set<string>();
  const advance = () => {
    if (++index < rows.length) pos.after = rows[index - 1]!.id;
    else {
      pos.cursor = next;
      delete pos.after;
    }
  };
  const fill = () => Effect.gen(function* () {
    while (pos.cursor !== null && index >= rows.length) {
      if (seen.has(pos.cursor)) return yield* Effect.fail(invalid());
      seen.add(pos.cursor);
      const response = yield* fetchPage(pos.cursor);
      if (!response.ok) return response;
      const page = yield* json(response);
      const cursor = nextPage(page);
      if (page.partial || !Array.isArray(page.data) || !page.data.every(sessionRow) || cursor === false) return yield* Effect.fail(invalid());
      next = cursor;
      const start = pos.after ? page.data.findIndex(row => row.id === pos.after) + 1 : 0;
      rows = page.data.slice(start).filter(include);
      index = 0;
      if (!rows.length) {
        pos.cursor = next;
        delete pos.after;
      }
    }
    return null;
  });
  return { fill, advance, current: () => rows[index] };
}

export function routeLocalEngines(
  shared: TrackedRuntimeDriver, engine: BuiltinEngine, bus: CanonicalEventBusService, db: SqliteDb,
  isWorker: (id: string) => boolean,
): TrackedRuntimeDriver {
  // Retain only the ID after deletion so an older upstream copy cannot reappear on refresh.
  db.exec('CREATE TABLE IF NOT EXISTS adopted_sessions (id TEXT PRIMARY KEY)');
  const adopted = (id: string) => Boolean(db.prepare('SELECT 1 FROM adopted_sessions WHERE id = ?').get(id));
  const shadowed = (id: string) => isWorker(id) || engine.ownsSession(id) || adopted(id);
  const hasSessions = () => Boolean(db.prepare('SELECT 1 FROM builtin_sessions LIMIT 1').get() ||
    db.prepare('SELECT 1 FROM adopted_sessions LIMIT 1').get());
  const local = (request: Request) => Effect.tryPromise({
    try: () => engine.fetch(request),
    catch: () => runtimeError(shared.kind === 'opencode-builtin' ? BUILTIN_INSTANCE_ID : SHARED_SERVICE_INSTANCE_ID, 'ENGINE_REQUEST_FAILED', 'Local session request failed'),
  });

  // Normal writes may overlap one another, but adoption needs exclusive access to this session.
  const writers = new Map<string, number>();
  const write = (id: string, exclusive: boolean, work: Reply): Reply => Effect.suspend(() => {
    const count = writers.get(id) ?? 0;
    if (count < 0 || (exclusive && count)) return Effect.succeed(conflict('session_writing'));
    writers.set(id, exclusive ? -1 : count + 1);
    return work.pipe(Effect.ensuring(Effect.sync(() => {
      const remaining = (writers.get(id) ?? 0) - 1;
      if (remaining > 0) writers.set(id, remaining);
      else writers.delete(id);
    })));
  });

  const list = (instance: RuntimeInstance, request: Request, url: URL) => Effect.gen(function* () {
    const query = url.searchParams;
    const pos = position(query);
    if (!pos) return Response.json({ error: 'Invalid cursor' }, { status: 400 });
    if (!query.get('cursor')?.startsWith(prefix) && !hasSessions()) {
      return yield* shared.handleRequest(instance, request, url.pathname + url.search);
    }
    const limit = Math.max(1, Number(query.get('limit')) || 50);
    const pageUrl = (cursor: string) => {
      const page = new URL(url);
      if (cursor) {
        page.searchParams.set('cursor', cursor);
        page.searchParams.delete('order');
      } else {
        page.searchParams.delete('cursor');
        page.searchParams.set('order', pos.asc ? 'asc' : 'desc');
      }
      return page;
    };
    const remote = source(pos.upstream, cursor => {
      const page = pageUrl(cursor);
      return shared.handleRequest(instance, request, page.pathname + page.search);
    }, row => !shadowed(row.id) && !serviceWorkerParent(row));
    const owned = source(pos.local, cursor => local(new Request(pageUrl(cursor))), row =>
      (!query.has('project') || row.projectID === query.get('project')) &&
      (!query.has('subpath') || row.subpath === query.get('subpath')) &&
      (!query.has('archived') || Boolean(row.time?.archived) === (query.get('archived') === 'true')));
    const data: Row[] = [];
    while (data.length < limit) {
      const failure = (remote.current() ? null : yield* remote.fill()) ?? (owned.current() ? null : yield* owned.fill());
      if (failure) return failure;
      const a = owned.current(), b = remote.current();
      if (a && (!b || (pos.asc ? a.time.updated <= b.time.updated : a.time.updated >= b.time.updated))) {
        data.push(a);
        owned.advance();
      } else if (b) {
        data.push(b);
        remote.advance();
      } else {
        break;
      }
    }
    const next = pos.local.cursor !== null || pos.upstream.cursor !== null
      ? prefix + Buffer.from(JSON.stringify(pos)).toString('base64url') : null;
    return Response.json({ data, cursor: { next } });
  });

  const handleRequest: AgentRuntimeDriver['handleRequest'] = (instance, request, path) => Effect.gen(function* () {
    const forward = () => shared.handleRequest(instance, request, path);
    if (!localInstance(instance)) return yield* forward();
    const url = new URL(request.url);
    const [pathname, search] = path.split('?', 2);
    url.pathname = pathname!;
    if (search !== undefined) url.search = search;
    // Normalize encoded unreserved ID characters before checking ownership or taking the writer lock.
    url.pathname = url.pathname.replace(/%[\da-f]{2}/gi, token => {
      const char = String.fromCharCode(Number.parseInt(token.slice(1), 16));
      return /^[\w-]$/.test(char) ? char : token;
    });
    const route = url.pathname.replace(/\/$/, '');
    const get = (target: string) => shared.handleRequest(instance,
      new Request(new URL(target, url), { headers: request.headers, signal: request.signal }), target);
    if (request.method === 'GET') {
      if (route === '/api/session') return yield* list(instance, request, url);
      const active = route === '/api/session/active' || route === '/api/session/status';
      const pending = ['/api/permission', '/api/permission/request', '/api/form'].includes(route);
      if ((active || pending) && !hasSessions()) return yield* forward();
      if (active || pending) {
        const response = yield* forward().pipe(Effect.catch(() => Effect.succeed(null)));
        if (response && !response.ok && response.status < 500) return response;
        if (response && !response.ok) void response.body?.cancel();
        const payload = response?.ok ? yield* json(response).pipe(Effect.catch(() => Effect.succeed(null))) : null;
        if (active) url.pathname = '/api/session/active';
        const extra = yield* json(yield* local(new Request(url)));
        if (!payload) return partial(extra.data);
        const statuses = Array.isArray(payload.data) && !payload.data.length ? {} : payload.data;
        if (active && isRecord(statuses) && isRecord(extra.data)) {
          const upstream = Object.entries(statuses).filter(([id]) => !shadowed(id));
          return Response.json({ ...payload, data: { ...Object.fromEntries(upstream), ...extra.data } });
        }
        if (pending && Array.isArray(payload.data) && Array.isArray(extra.data)) {
          return Response.json({ ...payload, data: [...payload.data.filter(row => typeof row?.sessionID !== 'string' || !shadowed(row.sessionID)), ...extra.data] });
        }
        return partial(extra.data);
      }
    }
    const match = /^\/api\/session\/([^/]+)(?:\/(.*))?$/.exec(route);
    const id = match?.[1] ?? /^\/api\/experimental\/session\/([^/]+)\/wait$/.exec(route)?.[1] ??
      /^\/api\/sessions\/([^/]+)\/delivery$/.exec(route)?.[1];
    const action = match?.[2];
    // Automation consumers inspect the worker marker before skipping hidden sessions.
    if (id && isWorker(id)) return yield* request.method === 'GET' && match && !action ? forward() : Effect.succeed(missing());
    const sendLocal = () => local(new Request(url, request));
    if (id && engine.ownsSession(id)) return yield* sendLocal();
    if (id && adopted(id)) return missing();
    const create = route === '/api/session';
    if (request.method !== 'POST' || (!create && action !== 'model' && action !== 'prompt')) {
      // The side-answer endpoint reads context without submitting a turn (e.g. next-prompt suggestions).
      if (action === 'generate' && request.method === 'POST') return yield* forward();
      return yield* id && match && request.method !== 'GET' && request.method !== 'HEAD' ? write(id, false, forward()) : forward();
    }
    const body: unknown = yield* Effect.promise(() => request.clone().json().catch(() => null));
    if (id && engine.ownsSession(id)) return yield* sendLocal();
    if (id && adopted(id)) return missing();
    if (!isRecord(body)) return yield* id ? write(id, false, forward()) : forward();
    if (create && typeof body.id === 'string' && shadowed(body.id)) return conflict();
    const model = (create || action === 'model') && isRecord(body.model) ? body.model : undefined;
    const external = model && isEngineModel(model);
    if (external && (!modelEngine(model) || typeof model.id !== 'string' || !model.id.trim() ||
        Array.from(model.id).some(char => char.charCodeAt(0) < 32) || model.variant)) {
      return Response.json({ error: 'Invalid terminal model' }, { status: 400 });
    }
    if (!external && !(create && body.privateOpenCode === true) && !(action === 'prompt' && delegate(body))) {
      const key = create && typeof body.id === 'string' ? body.id : id;
      return yield* key ? write(key, false, forward()) : forward();
    }
    if (create && body.id == null) return yield* sendLocal();
    const target = create ? body.id : id;
    if (typeof target !== 'string' || !/^[\w-]+$/.test(target) || ['active', 'status'].includes(target)) {
      return Response.json({ error: 'Invalid session ID' }, { status: 400 });
    }
    return yield* write(target, true, adopt(target, create ? { action: 'create' } : action === 'prompt'
      ? { action: 'prompt', body } : { action: 'model' }, get, sendLocal, request.signal));
  });

  type Transfer = { action: 'create' | 'model' } | { action: 'prompt'; body: Record<string, unknown> };
  const adopt = (target: string, transfer: Transfer, get: (path: string) => Reply, sendLocal: () => Reply, signal: AbortSignal) => Effect.gen(function* () {
    const base = `/api/session/${target}`;
    const existing = yield* get(base);
    if (transfer.action === 'create') {
      if (existing.status !== 404 && !existing.ok) return existing;
      void existing.body?.cancel();
      if (existing.ok || shadowed(target)) return conflict();
      return yield* sendLocal();
    }
    if (!existing.ok) return existing;
    const original = yield* json(existing);
    const session = original.data;
    if (serviceWorkerParent(session)) return missing();
    if (original.partial || !sessionRow(session) || session.id !== target || !isRecord(session.location) ||
        typeof session.location.directory !== 'string' || !session.location.directory ||
        typeof session.time.created !== 'number') return yield* Effect.fail(invalid());
    const checkIdle = () => Effect.gen(function* () {
      const status = yield* get('/api/session/active');
      if (!status.ok) return status;
      const snapshot = yield* json(status);
      const running = snapshot.data;
      if (snapshot.partial || (!isRecord(running) && !(Array.isArray(running) && !running.length))) return yield* Effect.fail(invalid());
      return Object.hasOwn(running, target) ? conflict('session_active') : null;
    });
    const busy = yield* checkIdle();
    if (busy) return busy;
    const messages: BuiltinMessage[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = yield* get(`${base}/message?limit=200&${cursor ? `cursor=${encodeURIComponent(cursor)}` : 'order=asc'}`);
      if (!page.ok) return page;
      const payload = yield* json(page);
      const next = nextPage(payload);
      if (payload.partial || !Array.isArray(payload.data) || next === false || (next && seen.has(next))) return yield* Effect.fail(invalid());
      for (const message of payload.data) {
        if (typeof message?.id !== 'string' || typeof message.type !== 'string') return yield* Effect.fail(invalid());
        messages.push(message);
      }
      cursor = next;
      if (cursor) seen.add(cursor);
    } while (cursor);
    const latest = yield* get(base);
    if (!latest.ok) return latest;
    const snapshot = yield* json(latest);
    const current = snapshot.data;
    if (snapshot.partial || !sessionRow(current) || current.id !== target || current.time.updated !== session.time.updated ||
        current.time.created !== session.time.created || !isRecord(current.location) || current.location.directory !== session.location.directory) return conflict('session_changed');
    const becameBusy = yield* checkIdle();
    if (becameBusy) return becameBusy;
    if (signal.aborted) return conflict('session_cancelled');
    if (shadowed(target)) return conflict('session_adopted');
    const source = session as unknown as BuiltinSessionInfo;
    const failed = () => runtimeError(shared.kind === 'opencode-builtin' ? BUILTIN_INSTANCE_ID : SHARED_SERVICE_INSTANCE_ID, 'SESSION_IMPORT_FAILED', 'Session import failed');
    const takeOwnership = () => {
      engine.importSession(source, messages);
      db.prepare('INSERT INTO adopted_sessions VALUES (?)').run(target);
    };
    if (transfer.action === 'prompt') {
      const messageID = [transfer.body.id, transfer.body.messageID].find(value => typeof value === 'string' && value);
      if (messageID && messages.some(message => message.id === messageID)) return conflict('message_exists');
      return yield* Effect.tryPromise({
        try: () => engine.adoptPrompt(source, transfer.body, takeOwnership), catch: failed,
      });
    }
    yield* Effect.try({ try: () => db.transaction(takeOwnership), catch: failed });
    return yield* sendLocal();
  });

  const openSession: AgentRuntimeDriver['openSession'] = (instance, spec) => Effect.gen(function* () {
    if (!localInstance(instance)) return yield* shared.openSession(instance, spec);
    const send = (request: Request, path: string) => handleRequest(instance, request, path);
    let sessionId = spec.sessionId;
    const model = modelRef(spec.model);
    const external = isEngineModel(model);
    if (!sessionId && external) {
      const response = yield* send(new Request('http://runtime.invalid/api/session', {
        method: 'POST', body: JSON.stringify({ location: { directory: spec.directory }, title: spec.title,
          metadata: spec.metadata, agent: spec.agent, model }),
      }), '/api/session');
      const data = (yield* json(response)).data;
      if (!response.ok || !isRecord(data) || typeof data.id !== 'string') return yield* Effect.fail(invalid());
      sessionId = data.id;
    } else if (!sessionId || (!external && !engine.ownsSession(sessionId))) {
      if (sessionId && adopted(sessionId)) return yield* Effect.fail(runtimeError(instance.id, 'SESSION_OPEN_FAILED', 'Session not found'));
      sessionId = (yield* shared.openSession(instance, spec)).sessionId;
    }
    const handle = openCodeSessionHandle({ instance, sessionId, directory: spec.directory, bus, send });
    if (spec.sessionId && model && (external || engine.ownsSession(sessionId))) {
      const path = `/api/session/${encodeURIComponent(sessionId)}/model`;
      const response = yield* send(new Request(`http://runtime.invalid${path}`, {
        method: 'POST', body: JSON.stringify({ model }),
      }), path);
      if (!response.ok) return yield* Effect.fail(runtimeError(instance.id, 'SESSION_OPEN_FAILED', 'Model switch failed'));
    }
    return handle;
  });
  return {
    kind: shared.kind, capabilities: shared.capabilities, probe: shared.probe, shutdown: shared.shutdown,
    handleRequest, openSession,
    activeTurns: instance => Effect.map(shared.activeTurns?.(instance) ?? Effect.succeed(null), count => count === null ? null : count + engine.activeTurns()),
  };
}
