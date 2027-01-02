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
  readonly nextPrompt?: LocalSessionSource['nextPrompt'];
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
      ? async (nativeSessionId, runtimeId, children, directory) => {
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
          const [activeRaw, permsRaw, formsRaw, inboxRaw, selection, shellsRaw] = await Promise.all([
            readData('/api/session/active'),
            readData(`/api/session/${enc}/permission`),
            readData(`/api/session/${enc}/form`),
            readData(`/api/session/${enc}/inbox`).catch(() => undefined),
            readData(`/api/session/${enc}`).then(sessionSelection).catch(() => undefined),
            directory ? readData(`/api/shell?location%5Bdirectory%5D=${encodeURIComponent(directory)}`).catch(() => undefined) : undefined,
          ]);
          const activeMap =
            activeRaw && typeof activeRaw === 'object' && !Array.isArray(activeRaw)
              ? (activeRaw as Record<string, unknown>)
              : {};
          const permissions = Array.isArray(permsRaw) ? (permsRaw as Record<string, unknown>[]) : [];
          const forms = Array.isArray(formsRaw) ? (formsRaw as Record<string, unknown>[]) : [];
          const inbox = Array.isArray(inboxRaw) && inboxRaw.every(item => isRecord(item) && typeof item.id === 'string' &&
            item.id && (!item.sessionID || item.sessionID === nativeSessionId))
            ? inboxRaw.filter(item => !item.type || item.type === 'user') : undefined;
          const nowTs = Date.now();
          const related = children?.map(child => ({ ...child, running: Object.hasOwn(activeMap, child.nativeId) }));

          return {
            status: permissions.length ? 'waiting_approval' : forms.length ? 'waiting_input'
              : Object.hasOwn(activeMap, nativeSessionId) ? 'running' : !inbox ? 'unknown' : inbox.length ? 'queued' : 'idle',
            children: related,
            shells: Array.isArray(shellsRaw) ? shellsRaw.flatMap(row => {
              if (!isRecord(row) || !isRecord(row.metadata) || row.metadata.sessionID !== nativeSessionId || row.status !== 'running') return [];
              const { id, command, status, time } = row;
              return [{ id, command, status, time, metadata: { background: row.metadata.background, callID: row.metadata.callID } }];
            }) : undefined,
            selection,
            pendingPermissions: permissions,
            pendingQuestions: forms,
            ...(inbox && { inbox, queueDepth: inbox.length }),
            updatedAt: nowTs,
          };
        }
      : undefined);

  const subscribeSessionEvents: LocalSessionSource['subscribeSessionEvents'] = eventBus
    ? async ({ nativeSessionId, afterSeq, onEvent, child }) => {
        const latest = await Effect.runPromise(eventBus.latestSeq());
        const forward = (ev: CanonicalEvent) => {
          if (ev.type === 'shell.created') {
            const info = ev.properties?.info;
            if (!isRecord(info) || !isRecord(info.metadata) || info.metadata.sessionID !== nativeSessionId) return;
          }
          const evSessionId =
            ev.sessionId ??
            (typeof ev.properties?.sessionID === 'string' ? ev.properties.sessionID : undefined) ??
            (typeof ev.properties?.sessionId === 'string' ? ev.properties.sessionId : undefined) ??
            (ev.type === 'session.updated' && isRecord(ev.properties?.info) ? ev.properties.info.id : undefined);
          if (!evSessionId && (ev.type === 'session.updated' || ev.type === 'session.renamed' || ev.type === 'yuri:session-next-prompt-changed')) return;
          if (evSessionId && evSessionId !== nativeSessionId) {
            if (child && /^session\.execution\.(started|succeeded|failed|interrupted)$/.test(ev.type)) {
              const row = typeof evSessionId === 'string' ? child(evSessionId) : undefined;
              if (row) onEvent({ seq: ev.seq, type: 'yuri:session-child-changed', timestamp: ev.timestamp,
                properties: { child: { ...row, running: ev.type === 'session.execution.started' } } });
            }
            return;
          }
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
            method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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
          if (input.kind === 'cancel' && input.body.inboxAction === undefined && input.body.inboxId === undefined) {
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
          if (input.body.inboxAction !== undefined || input.body.inboxId !== undefined) {
            if (!inboxId || !/^[\w:-]+$/.test(inboxId) || !['queue','steer','cancel'].includes(input.kind)) {
              return { status: 'rejected', errorCode: 'invalid_inbox_action' };
            }
            if (inboxAction === 'update' && input.kind !== 'cancel') {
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
            const removeQueued = async (id: string): Promise<DispatchNativeCommandResult> => {
              const res = await sendJson('DELETE', `/api/session/${encSid}/inbox/${encodeURIComponent(id)}`);
              if (!res.ok) {
                return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
              }
              // DELETE is idempotent and also returns 204 after promotion to the transcript.
              const message = await sendJson('GET', `/api/session/${encSid}/message/${encodeURIComponent(id)}`);
              await message.body?.cancel().catch(() => {});
              if (message.ok) return { status: 'rejected', errorCode: 'inbox_already_delivered' };
              if (message.status !== 404) return { status: 'pending', errorCode: 'inbox_state_unknown' };
              return { status: 'completed', nativeInputId: id, result: { deleted: true } };
            };
            if (inboxAction === 'delete') return removeQueued(inboxId);
            if (inboxAction === 'reorder' && input.kind === 'queue') {
              // The client plans the minimum suffix. Only the writer reads and requeues actual payloads.
              const { expected, move } = input.body;
              if (!Array.isArray(expected) || !Array.isArray(move) || !move.length || new Set(move).size !== move.length) {
                return { status: 'rejected', errorCode: 'invalid_inbox_order' };
              }
              const current = await sendJson('GET', `/api/session/${encSid}/inbox`);
              if (!current.ok) return { status: 'rejected', errorCode: 'inbox_unavailable' };
              const rows = (await parseJsonOrEmpty(current)).data;
              if (!Array.isArray(rows) || rows.some(row => !isRecord(row) || row.type === 'compaction')) {
                return { status: 'rejected', errorCode: 'inbox_unavailable' };
              }
              const queue = rows.filter(row => row.delivery === 'queue' && (!row.type || row.type === 'user'));
              const payloads = new Map(queue.map(row => [row.id, row.payload]));
              if (queue.length !== expected.length || queue.some((row, i) => row.id !== expected[i]) ||
                  move.some(id => typeof id !== 'string' || !/^[\w:-]+$/.test(id) || !isRecord(payloads.get(id)))) {
                return { status: 'rejected', errorCode: 'inbox_order_changed' };
              }
              for (const [index, oldId] of move.entries()) {
                const id = `${input.nativeInputId}_${index}`;
                const res = await sendJson('POST', `/api/session/${encSid}/prompt`, {
                  ...payloads.get(oldId), id, messageID: id, delivery: 'queue',
                });
                if (!res.ok) return { status: classifyFailureStatus(res.status), errorCode: 'inbox_requeue_failed' };
                const ack = (await parseJsonOrEmpty(res)).data;
                if (!isRecord(ack) || ack.id !== id) return { status: 'pending', errorCode: 'inbox_requeue_unknown' };
                const removed = await removeQueued(oldId);
                if (removed.status !== 'completed') {
                  if (removed.status === 'rejected') {
                    const rollback = await removeQueued(id);
                    if (rollback.status !== 'completed') return { status: 'pending', errorCode: 'inbox_rollback_unknown' };
                  }
                  return removed;
                }
              }
              return { status: 'completed', result: { reordered: true } };
            }
            return { status: 'rejected', errorCode: 'invalid_inbox_action' };
          }

          // 6. Prompt / Steer / Queue -> POST /api/session/:id/prompt with id + messageID + delivery
          const delivery =
            input.kind === 'queue' || input.body.delivery === 'queue' ? 'queue' : 'steer';
          if (input.body.inputMode === 'shell') {
            if (input.kind !== 'prompt' || typeof input.body.text !== 'string' || !input.body.text.trim() || input.body.files) {
              return { status: 'rejected', errorCode: 'invalid_shell_input' };
            }
            const res = await sendJson('POST', `/api/session/${encSid}/shell`, { command: input.body.text });
            if (!res.ok) return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
            await res.body?.cancel().catch(() => {});
            return { status: 'completed' };
          }
          if (input.body.command !== undefined) {
            const command = input.body.command;
            if (!isRecord(command) || typeof command.name !== 'string' || !/^[\w:-]+$/.test(command.name)) {
              return { status: 'rejected', errorCode: 'invalid_command' };
            }
            const args = typeof command.text === 'string' ? command.text : typeof command.args === 'string' ? command.args : '';
            const compact = command.name === 'compact' && !args && !input.body.files;
            const res = await sendJson('POST', `/api/session/${encSid}/${compact ? 'compact' : 'command'}`,
              compact ? { delivery } : { name: command.name, text: args, delivery,
                ...(Array.isArray(input.body.files) && { files: input.body.files }) });
            if (!res.ok) return { status: classifyFailureStatus(res.status), errorCode: `http_${res.status}` };
            return { status: 'accepted', result: await parseJsonOrEmpty(res) };
          }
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
    async generate(nativeSessionId, runtimeId, prompt, signal) {
      const up = pickUpstream(runtimeId);
      if (!up) throw new Error('runtime_unavailable');
      const { url, headers } = buildUpstreamUrlAndHeaders(up, `/api/session/${encodeURIComponent(nativeSessionId)}/generate`, undefined,
        { 'content-type': 'application/json' });
      const res = await up.fetch(url, { method: 'POST', headers, body: JSON.stringify({ prompt }), signal });
      const value: unknown = res.ok ? await res.json() : null;
      if (!isRecord(value) || !isRecord(value.data) || typeof value.data.text !== 'string') throw new Error('generation_failed');
      return value.data.text;
    },
    async listCommands(runtimeId, directory, signal) {
      const up = pickUpstream(runtimeId);
      if (!up) throw new Error('runtime_unavailable');
      const { url, headers } = buildUpstreamUrlAndHeaders(up, '/api/command', directory);
      url.searchParams.set('location[directory]', directory);
      const response = await up.fetch(url, { headers, signal });
      if (!response.ok) throw new Error('command_catalog_unavailable');
      const raw: unknown = await response.json();
      const rows = isRecord(raw) ? raw.data : raw;
      if (!Array.isArray(rows)) throw new Error('invalid_command_catalog');
      return rows.flatMap(item => {
        if (!isRecord(item) || typeof item.name !== 'string') return [];
        const { name, description, scope, agent, isBuiltIn, source } = item;
        return [{ name, description, scope, agent, isBuiltIn, source }];
      });
    },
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
    nextPrompt: deps.nextPrompt,
    getPendingSideEffects: deps.getPendingSideEffects,
    exportEngineState: deps.exportEngineState,
  };
}
