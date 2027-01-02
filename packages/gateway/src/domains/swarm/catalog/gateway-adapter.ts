import { Effect } from 'effect';
import { isRecord } from '../../../core/values.ts';
import type { CanonicalEventBusService } from '../../../core/event-bus.ts';
import type { CanonicalEvent } from '../../../core/types.ts';
import type { SessionIndexApi } from '../../sessions/session-index.ts';
import type { SessionUpstreamService } from '../../sessions/shared.ts';
import type { TurnPagesApi } from '../../sessions/turn-pages-and-cache.ts';
import type {
  CatalogSourceEvent,
  DispatchNativeCommandInput,
  DispatchNativeCommandResult,
  LocalSearchHit,
  LocalSessionSource,
  RawUpstreamSession,
  SessionLiveState,
} from './types.ts';

function sessionSelection(value: unknown): SessionLiveState['selection'] {
  if (!isRecord(value)) return;
  const m = value.model;
  const model = isRecord(m) && typeof m.providerID === 'string' && m.providerID && typeof m.id === 'string' && m.id
    ? {providerID:m.providerID,id:m.id,...(typeof m.variant === 'string' ? {variant:m.variant} : {})} : undefined;
  const agent = typeof value.agent === 'string' && value.agent ? value.agent : undefined;
  return model || agent ? { ...(model && {model}), ...(agent && {agent}) } : undefined;
}

export interface GatewaySessionSourceDeps {
  readonly upstream?: SessionUpstreamService;
  /** Optional multi-runtime resolver; falls back to `upstream` when omitted or returning undefined. */
  readonly resolveUpstream?: (runtimeId?: string) => SessionUpstreamService | undefined;
  readonly beforeHistoryScan?: () => Promise<void>;
  readonly sessionIndex?: Pick<SessionIndexApi, 'snapshot' | 'archivePage' | 'runtimeKey'> & {
    readonly projectMany?: SessionIndexApi['projectMany'];
  };
  readonly turnPages?: Pick<TurnPagesApi, 'loadPage'>;
  readonly contentSearch?: {
    search(input: {
      readonly query: string;
      readonly directories?: readonly string[];
      readonly limit?: number;
      readonly cursor?: string;
    }): Promise<{
      readonly hits: readonly LocalSearchHit[];
      readonly nextCursor?: string | null;
      readonly complete: boolean;
    }>;
  };
  readonly eventBus?: Pick<CanonicalEventBusService, 'latestSeq' | 'replaySince' | 'onEvent'>;
  readonly dispatchNative?: (input: DispatchNativeCommandInput) => Promise<DispatchNativeCommandResult>;
  readonly reconcileNativeInput?: LocalSessionSource['reconcileNativeInput'];
  readonly getLiveState?: (nativeSessionId: string, runtimeId?: string) => Promise<SessionLiveState | null>;
  readonly getPendingSideEffects?: LocalSessionSource['getPendingSideEffects'];
  readonly exportEngineState?: LocalSessionSource['exportEngineState'];
}

const CATALOG_RELEVANT_EVENT_TYPES = new Set([
  'session.created',
  'session.updated',
  'session.deleted',
  'session.renamed',
  'session.moved',
  'session.forked',
  'session.execution.started',
  'session.execution.succeeded',
  'turn.completed',
  'session.inbox.enqueued',
  'message.updated',
  'yuri:project-order-changed',
  'project.created',
  'project.updated',
]);

const DEFINITE_REJECTION_STATUSES = new Set([400, 401, 403, 404, 405, 409, 410, 413, 415, 422]);

function isAsciiHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function buildUpstreamUrlAndHeaders(
  upstream: SessionUpstreamService,
  pathname: string,
  directory?: string,
  extraHeaders?: Record<string, string>,
): { readonly url: URL; readonly headers: Headers } {
  const base = upstream.apiBaseUrl() ?? 'http://opencode.internal';
  const url = new URL(pathname, base);
  const headers = new Headers(extraHeaders);
  if (directory && directory.trim()) {
    const cleanDir = directory.trim();
    url.searchParams.set('directory', cleanDir);
    if (isAsciiHeaderValue(cleanDir)) {
      headers.set('x-opencode-directory', cleanDir);
    } else {
      headers.set('x-opencode-directory', encodeURIComponent(cleanDir));
      headers.set('x-opencode-directory-encoding', 'uri');
    }
  }
  return { url, headers };
}

function classifyFailureStatus(status: number): 'rejected' | 'pending' {
  // Only deterministic client/business rejections may return 'rejected'.
  // 5xx, 408 (timeout), 429 (rate limit), or unknown transient codes MUST stay 'pending'
  // so callers reconcile instead of blindly retrying a possibly-executed mutation!
  return DEFINITE_REJECTION_STATUSES.has(status) ? 'rejected' : 'pending';
}

function parseJsonOrEmpty(res: Response): Promise<Record<string, unknown>> {
  if (res.status === 204) return Promise.resolve({});
  return res.json().then((v) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})).catch(() => ({}));
}

/**
 * Adapter that bridges existing Gateway domain services (SessionUpstream, TurnPages,
 * CanonicalEventBus, ContentSearch) into `CatalogOptions.sessionSource`.
 */
export function createGatewaySessionSource(deps: GatewaySessionSourceDeps): LocalSessionSource {
  const { turnPages, eventBus, contentSearch } = deps;
  const pickUpstream = (runtimeId?: string): SessionUpstreamService | undefined =>
    deps.resolveUpstream?.(runtimeId) ?? deps.upstream;

  const hasAnyUpstream = Boolean(deps.upstream || deps.resolveUpstream);

  const listSessionsPage: LocalSessionSource['listSessionsPage'] = hasAnyUpstream
    ? async ({ runtimeId, directory, cursor, limit, includeChildren }) => {
        if (!cursor) await deps.beforeHistoryScan?.();
        const up = pickUpstream(runtimeId);
        if (!up) throw new Error('Upstream runtime unavailable');
        const { url, headers } = buildUpstreamUrlAndHeaders(up, '/api/session', directory, {
          Accept: 'application/json',
        });
        const effectiveLimit =
          typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 100;
        url.searchParams.set('limit', String(effectiveLimit));
        if (includeChildren === false) {
          url.searchParams.set('parentID', 'null');
        }
        if (cursor) url.searchParams.set('cursor', cursor);
        else url.searchParams.set('order', 'desc');
        const res = await up.fetch(url, { headers });
        if (!res.ok) {
          throw new Error(`Upstream session list failed (${res.status})`);
        }
        const payload = (await res.json()) as {
          data?: unknown;
          cursor?: { next?: unknown };
          truncated?: unknown;
          partial?: unknown;
        };
        if (!Array.isArray(payload?.data)) {
          throw new Error('Invalid upstream session list response');
        }
        const rawItems = payload.data as RawUpstreamSession[];
        const items =
          deps.sessionIndex?.projectMany && rawItems.length > 0
            ? ((await deps.sessionIndex.projectMany(
                rawItems as unknown as Record<string, unknown>[],
              )) as unknown as RawUpstreamSession[])
            : rawItems;
        const next = typeof payload.cursor?.next === 'string' && payload.cursor.next ? payload.cursor.next : null;
        const truncated = payload.truncated === true || payload.partial === true;
        return {
          items,
          nextCursor: next,
          ...(truncated ? { truncated: true } : {}),
        };
      }
    : undefined;

  const getSession: LocalSessionSource['getSession'] = hasAnyUpstream
    ? async (nativeSessionId, runtimeId) => {
        const up = pickUpstream(runtimeId);
        if (!up) return null;
        const { url, headers } = buildUpstreamUrlAndHeaders(
          up,
          `/api/session/${encodeURIComponent(nativeSessionId)}`,
          undefined,
          { Accept: 'application/json' },
        );
        const res = await up.fetch(url, { headers });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`Upstream session get failed (${res.status})`);
        const payload = (await res.json()) as { data?: RawUpstreamSession } & RawUpstreamSession;
        const session = (payload.data ?? payload) as RawUpstreamSession;
        if (deps.sessionIndex?.projectMany && session) {
          const projected = await deps.sessionIndex.projectMany([session as unknown as Record<string, unknown>]);
          return (projected[0] as RawUpstreamSession | undefined) ?? session;
        }
        return session;
      }
    : undefined;

  const loadTranscriptPage: LocalSessionSource['loadTranscriptPage'] = turnPages
    ? async ({ nativeSessionId, before, limit, signal }) => {
        const eventCut = eventBus ? await Effect.runPromise(eventBus.latestSeq()) : 0;
        const loaded = await turnPages.loadPage({
          sessionID: nativeSessionId,
          before,
          turns: limit ? Math.max(1, Math.min(20, limit)) : 3,
          signal,
        });
        return {
          messages: loaded.records,
          next: loaded.cursor,
          eventCut,
        };
      }
    : undefined;

  const getLiveState: LocalSessionSource['getLiveState'] =
    deps.getLiveState ??
    (hasAnyUpstream
      ? async (nativeSessionId, runtimeId) => {
          const up = pickUpstream(runtimeId);
          if (!up) return { status: 'unknown', updatedAt: Date.now() };
          const enc = encodeURIComponent(nativeSessionId);
          const readData = async (pathname: string): Promise<unknown> => {
            const { url, headers } = buildUpstreamUrlAndHeaders(up, pathname, undefined, { Accept: 'application/json' });
            const res = await up.fetch(url, { headers });
            if (!res.ok) throw new Error(`http_${res.status}`);
            const body = (await res.json()) as { data?: unknown };
            return body?.data;
          };
          const [activeRaw, permsRaw, formsRaw, inboxRaw, selection] = await Promise.all([
            readData('/api/session/active'),
            readData(`/api/session/${enc}/permission`),
            readData(`/api/session/${enc}/form`),
            readData(`/api/session/${enc}/inbox`).catch(() => []),
            readData(`/api/session/${enc}`).then(sessionSelection).catch(() => undefined),
          ]);
          const activeMap =
            activeRaw && typeof activeRaw === 'object' && !Array.isArray(activeRaw)
              ? (activeRaw as Record<string, unknown>)
              : {};
          const permissions = Array.isArray(permsRaw) ? (permsRaw as Record<string, unknown>[]) : [];
          const forms = Array.isArray(formsRaw) ? (formsRaw as Record<string, unknown>[]) : [];
          const inbox = Array.isArray(inboxRaw) ? (inboxRaw as Record<string, unknown>[]) : [];
          const nowTs = Date.now();

          if (permissions.length > 0) {
            return {
              status: 'waiting_approval',
              selection,
              pendingPermissions: permissions,
              pendingQuestions: forms,
              queueDepth: inbox.length,
              updatedAt: nowTs,
            };
          }
          if (forms.length > 0) {
            return {
              status: 'waiting_input',
              selection,
              pendingPermissions: [],
              pendingQuestions: forms,
              queueDepth: inbox.length,
              updatedAt: nowTs,
            };
          }
          if (Object.hasOwn(activeMap, nativeSessionId)) {
            return {
              status: 'running',
              selection,
              pendingPermissions: [],
              pendingQuestions: [],
              queueDepth: inbox.length,
              updatedAt: nowTs,
            };
          }
          if (inbox.length > 0) {
            return {
              status: 'queued',
              selection,
              pendingPermissions: [],
              pendingQuestions: [],
              queueDepth: inbox.length,
              updatedAt: nowTs,
            };
          }
          return {
            status: 'idle',
            selection,
            pendingPermissions: [],
            pendingQuestions: [],
            queueDepth: 0,
            updatedAt: nowTs,
          };
        }
      : undefined);

  const subscribeSessionEvents: LocalSessionSource['subscribeSessionEvents'] = eventBus
    ? async ({ nativeSessionId, afterSeq, onEvent }) => {
        const latest = await Effect.runPromise(eventBus.latestSeq());
        const forward = (ev: CanonicalEvent) => {
          const evSessionId =
            ev.sessionId ??
            (typeof ev.properties?.sessionID === 'string' ? ev.properties.sessionID : undefined) ??
            (typeof ev.properties?.sessionId === 'string' ? ev.properties.sessionId : undefined);
          if (evSessionId && evSessionId !== nativeSessionId) return;
          onEvent({
            seq: ev.seq,
            type: ev.type,
            timestamp: ev.timestamp,
            properties: ev.properties,
          });
        };

        let pendingLive: CanonicalEvent[] | null = afterSeq !== undefined ? [] : null;
        const unsubscribe = eventBus.onEvent
          ? eventBus.onEvent((ev) => {
              if (pendingLive) pendingLive.push(ev);
              else forward(ev);
            })
          : () => {};

        if (afterSeq !== undefined) {
          const replayed = await Effect.runPromise(
            eventBus.replaySince(afterSeq, { sessionId: nativeSessionId, limit: 500 }),
          );
          for (const ev of replayed) forward(ev);
          const drain = pendingLive ?? [];
          pendingLive = null;
          for (const ev of drain) forward(ev);
        }

        return {
          eventCut: latest,
          earliestSeq: 0,
          unsubscribe,
        };
      }
    : undefined;

  const subscribeCatalogEvents: LocalSessionSource['subscribeCatalogEvents'] = eventBus
    ? async ({ afterSeq, onEvent }) => {
        const latest = await Effect.runPromise(eventBus.latestSeq());
        const deliver = (ev: CanonicalEvent) => {
          const normalizedType = ev.type.replace(/\.\d+$/, '');
          if (!CATALOG_RELEVANT_EVENT_TYPES.has(normalizedType)) return;
          const mapped: CatalogSourceEvent = {
            seq: ev.seq,
            type: normalizedType,
            timestamp: ev.timestamp,
            sessionId: ev.sessionId,
            directory: ev.directory,
            properties: ev.properties,
          };
          void Promise.resolve(onEvent(mapped)).catch(() => {});
        };

        let pendingLive: CanonicalEvent[] | null = afterSeq !== undefined ? [] : null;
        const unsubscribe = eventBus.onEvent
          ? eventBus.onEvent((ev) => {
              if (pendingLive) pendingLive.push(ev);
              else deliver(ev);
            })
          : () => {};

        if (afterSeq !== undefined) {
          const replayed = await Effect.runPromise(eventBus.replaySince(afterSeq, { limit: 500 }));
          for (const ev of replayed) deliver(ev);
          const drain = pendingLive ?? [];
          pendingLive = null;
          for (const ev of drain) deliver(ev);
        }

        return { latestSeq: latest, unsubscribe };
      }
    : undefined;

  const dispatchCommand: LocalSessionSource['dispatchCommand'] =
    deps.dispatchNative ??
    (hasAnyUpstream
      ? async (input) => {
          const up = pickUpstream(input.runtimeId);
          if (!up) {
            return { status: 'pending', errorCode: 'runtime_unavailable' };
          }
          const dir =
            input.localDirectory ||
            (typeof input.body.directory === 'string' ? input.body.directory : undefined);
          const encSid = encodeURIComponent(input.nativeSessionId);

          const sendJson = async (
            method: 'POST' | 'PATCH' | 'DELETE',
            pathname: string,
            payload?: Record<string, unknown>,
          ): Promise<Response> => {
            const { url, headers } = buildUpstreamUrlAndHeaders(
              up,
              pathname,
              dir,
              payload !== undefined ? { 'content-type': 'application/json' } : undefined,
            );
            return up.fetch(url, {
              method,
              headers,
              ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
              signal: input.signal,
            });
          };

          if (input.kind === 'selection') {
            const choice = sessionSelection(input.body);
            if (!choice || Boolean(choice.agent) === Boolean(choice.model)) return {status:'rejected',errorCode:'invalid_selection'};
            const res = await sendJson('POST', `/api/session/${encSid}/${choice.model ? 'model' : 'agent'}`, choice);
            await res.body?.cancel().catch(() => {});
            return res.ok ? {status:'completed',result:choice} : {status:classifyFailureStatus(res.status),errorCode:`http_${res.status}`};
          }

          // 1. Session creation -> POST /api/session
          if (input.kind === 'create') {
            const { directory: _directory, location: _location, ...creation } = input.body;
            const res = await sendJson('POST', '/api/session', {
              ...creation,
              ...(dir ? { location: { directory: dir } } : {}),
              id: input.nativeInputId,
            });
            if (!res.ok) {
              return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
            }
            return {
              status: 'completed',
              nativeInputId: input.nativeInputId,
              result: await parseJsonOrEmpty(res),
            };
          }

          // 2. Cancel -> POST /api/session/:id/interrupt (fallback /abort only on 404/405/501)
          if (input.kind === 'cancel') {
            let res = await sendJson('POST', `/api/session/${encSid}/interrupt`, {});
            if (res.status === 404 || res.status === 405 || res.status === 501) {
              res = await sendJson('POST', `/api/session/${encSid}/abort`, {});
            }
            if (!res.ok) {
              return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
            }
            return { status: 'completed', result: await parseJsonOrEmpty(res) };
          }

          // 3. Permission approval -> POST /api/session/:id/permission/:requestID/reply
          if (input.kind === 'approval') {
            const requestId =
              input.pendingId ??
              (typeof input.body.requestID === 'string' ? input.body.requestID : undefined);
            if (!requestId) {
              return { status: 'rejected', errorCode: 'missing_pending_id' };
            }
            const res = await sendJson(
              'POST',
              `/api/session/${encSid}/permission/${encodeURIComponent(requestId)}/reply`,
              input.body,
            );
            if (!res.ok) {
              return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
            }
            return { status: 'completed', nativeInputId: input.nativeInputId, result: await parseJsonOrEmpty(res) };
          }

          // 4. Question / Form reply or cancel -> POST /api/session/:id/form/:requestID/(reply|cancel)
          if (input.kind === 'question') {
            const requestId =
              input.pendingId ??
              (typeof input.body.requestID === 'string' ? input.body.requestID : undefined);
            if (!requestId) {
              return { status: 'rejected', errorCode: 'missing_pending_id' };
            }
            const isCancel = input.body.cancelled === true || input.body.action === 'cancel';
            const verb = isCancel ? 'cancel' : 'reply';
            const res = await sendJson(
              'POST',
              `/api/session/${encSid}/form/${encodeURIComponent(requestId)}/${verb}`,
              isCancel ? {} : input.body,
            );
            if (!res.ok) {
              return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
            }
            return { status: 'completed', nativeInputId: input.nativeInputId, result: await parseJsonOrEmpty(res) };
          }

          // 5. Inbox mutation (PATCH / DELETE /api/session/:id/inbox/:inboxID)
          const inboxAction = typeof input.body.inboxAction === 'string' ? input.body.inboxAction : undefined;
          const inboxId = typeof input.body.inboxId === 'string' ? input.body.inboxId : undefined;
          if (inboxAction && inboxId) {
            if (inboxAction === 'update') {
              const delivery = input.body.delivery === 'queue' ? 'queue' : 'steer';
              const res = await sendJson(
                'PATCH',
                `/api/session/${encSid}/inbox/${encodeURIComponent(inboxId)}`,
                { delivery },
              );
              if (!res.ok) {
                return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
              }
              return { status: 'completed', nativeInputId: inboxId, result: { updated: true, delivery } };
            }
            if (inboxAction === 'delete') {
              const res = await sendJson(
                'DELETE',
                `/api/session/${encSid}/inbox/${encodeURIComponent(inboxId)}`,
              );
              if (!res.ok) {
                return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
              }
              return { status: 'completed', nativeInputId: inboxId, result: { deleted: true } };
            }
          }

          // 6. Prompt / Steer / Queue -> POST /api/session/:id/prompt with id + messageID + delivery
          const delivery =
            input.kind === 'queue' || input.body.delivery === 'queue' ? 'queue' : 'steer';
          const res = await sendJson('POST', `/api/session/${encSid}/prompt`, {
            ...input.body,
            ...(dir ? { directory: dir } : {}),
            id: input.nativeInputId,
            messageID: input.nativeInputId,
            delivery,
          });
          if (!res.ok) {
            return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
          }
          return {
            status: 'accepted',
            nativeInputId: input.nativeInputId,
            result: await parseJsonOrEmpty(res),
          };
        }
      : undefined);

  const reconcileNativeInput: LocalSessionSource['reconcileNativeInput'] =
    deps.reconcileNativeInput ??
    (hasAnyUpstream
      ? async ({ nativeSessionId, nativeInputId, runtimeId }) => {
          const up = pickUpstream(runtimeId);
          if (!up) return 'unknown';
          const encSid = encodeURIComponent(nativeSessionId);
          try {
            // Check persisted message history first
            const msgReq = buildUpstreamUrlAndHeaders(
              up,
              `/api/session/${encSid}/message/${encodeURIComponent(nativeInputId)}`,
              undefined,
              { Accept: 'application/json' },
            );
            const msgRes = await up.fetch(msgReq.url, { method: 'GET', headers: msgReq.headers });
            if (msgRes.ok) return 'accepted';
            if (msgRes.status !== 404) return 'unknown';

            // Not yet materialized in message history -> check live /inbox (steer/queue)
            const inboxReq = buildUpstreamUrlAndHeaders(up, `/api/session/${encSid}/inbox`, undefined, {
              Accept: 'application/json',
            });
            const inboxRes = await up.fetch(inboxReq.url, { method: 'GET', headers: inboxReq.headers });
            if (!inboxRes.ok) return 'unknown';
            const payload = (await inboxRes.json().catch(() => null)) as { data?: unknown } | unknown[] | null;
            const items = Array.isArray(payload)
              ? payload
              : payload && typeof payload === 'object' && Array.isArray(payload.data)
                ? payload.data
                : null;
            if (!items) return 'unknown';
            const matched = items.some(
              (entry) =>
                entry &&
                typeof entry === 'object' &&
                (entry as { id?: unknown }).id === nativeInputId,
            );
            return matched ? 'accepted' : 'not_found';
          } catch {
            return 'unknown';
          }
        }
      : undefined);

  const renameSession: LocalSessionSource['renameSession'] =
    deps.upstream || deps.resolveUpstream
      ? async ({ nativeSessionId, title, runtimeId, directory, signal }) => {
          if (signal?.aborted) {
            return { ok: false, status: 499, code: 'aborted', message: 'Upstream rename aborted before dispatch' };
          }
          const up = pickUpstream(runtimeId);
          if (!up) {
            return {
              ok: false,
              status: 503,
              code: 'upstream_unavailable',
              message: `No session upstream available for runtime '${runtimeId ?? 'default'}'`,
            };
          }
          const { url, headers } = buildUpstreamUrlAndHeaders(
            up,
            `/api/session/${encodeURIComponent(nativeSessionId)}`,
            directory,
            { 'content-type': 'application/json' },
          );
          let res: Response;
          try {
            res = await up.fetch(url, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ title }),
              signal,
            });
          } catch (error) {
            if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
              return { ok: false, status: 499, code: 'aborted', message: 'Upstream rename aborted' };
            }
            return {
              ok: false,
              status: 503,
              code: 'upstream_unreachable',
              message: error instanceof Error ? error.message : 'Upstream rename transport failed',
            };
          }
          if (res.ok) {
            return { ok: true };
          }
          let detail = `Upstream rename failed with HTTP ${res.status}`;
          try {
            const text = await res.text();
            if (text) {
              try {
                const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
                if (typeof parsed.message === 'string' && parsed.message) detail = parsed.message;
                else if (typeof parsed.error === 'string' && parsed.error) detail = parsed.error;
              } catch {
                detail = text.slice(0, 200);
              }
            }
          } catch {
            // ignore response body read errors on error status
          }
          if (res.status >= 400 && res.status < 500) {
            const code =
              res.status === 404
                ? 'upstream_not_found'
                : res.status === 403
                  ? 'upstream_forbidden'
                  : res.status === 409
                    ? 'upstream_conflict'
                    : 'upstream_rejected';
            return { ok: false, status: res.status, code, message: detail };
          }
          return {
            ok: false,
            status: res.status === 503 ? 503 : 502,
            code: 'upstream_error',
            message: detail,
          };
        }
      : undefined;

  const searchLocal: LocalSessionSource['searchLocal'] = contentSearch
    ? (input) => contentSearch.search(input)
    : undefined;

  return {
    listSessionsPage,
    getSession,
    renameSession,
    loadTranscriptPage,
    subscribeSessionEvents,
    subscribeCatalogEvents,
    dispatchCommand,
    reconcileNativeInput,
    searchLocal,
    getLiveState,
    getPendingSideEffects: deps.getPendingSideEffects,
    exportEngineState: deps.exportEngineState,
  };
}
