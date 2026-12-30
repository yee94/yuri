import { Context, Effect, Layer, Scope } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, observeCanonicalEvents, type CanonicalEventBusService } from '../../core/event-bus.ts';
import { RouteTier, type GatewayRouter, type RouteContext } from '../../core/router.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import type { AssistantsPortsData } from '../assistants/ports.ts';
import { httpError, optionalString, readBody, route } from '../auth/http.ts';
import { isSafePublicHttpsUrl } from '../auth/security.ts';
import { isClientActive } from '../auth/client-auth.ts';
import { AuthSecurityService, type AuthSecurity } from '../auth/service.ts';
import { isSyncReplica } from '../realtime/projection.ts';
import { createPushRelaySignerLoader } from '../relay/identity.ts';
import { DEFAULT_RELAY_URL } from '../relay/service.ts';
import { forkSourceID, isVisibleSession } from '../sessions/session-index.ts';
import { createFamilyCompletionGate } from './family-gate.ts';
import { createHostLiveActivity } from './live-activity.ts';
import { createNativeNotificationStream, type NotificationPayload } from './native-stream.ts';
import {
  canonicalizePushRelayUrl,
  createPushRelayClient,
  isRelayApnsToken,
  parseApnsEnv,
  pushRelayUrlFromRelayUrl,
  type PushRelayClient,
} from './push-relay.ts';
import { createPushStore } from './push-store.ts';
import { createUnreadStore } from './unread-store.ts';

const VISIBILITY_TTL_MS = 30_000;
const ACTIVITY_COOLDOWN_MS = 2_000;
const STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STREAM_HEARTBEAT_MS = 20_000;
const HIDDEN_TITLES = new Set(['smartfetch-secondary']);
const RESOLVED_REQUEST_TYPES = new Set([
  'permission.replied',
  'question.replied',
  'question.rejected',
  'runtime.request.resolved',
  'form.replied',
  'form.cancelled',
]);

export interface SessionMeta {
  readonly fork?: unknown;
  readonly parentID?: string | null;
  readonly directory?: string;
  readonly title?: string;
  /** Session metadata; decides sidebar visibility (system-owned sessions stay out of the Live Activity). */
  readonly metadata?: Record<string, unknown>;
}

export interface NotificationsOptions {
  readonly auth: AuthSecurity;
  /**
   * Authoritative session metadata (`null` when the session does not exist; throw when unknown).
   * Without it, ancestry comes only from observed `session.created/updated` events, and a session
   * that was never observed has unknown ancestry: no completion notice or unread mark.
   */
  readonly loadSession?: (id: string) => Promise<SessionMeta | null>;
  readonly loadSessionInbox?: (id: string, directory?: string) => Promise<ReadonlyArray<unknown>>;
  readonly loadActiveSessionIds?: () => Promise<Iterable<string>>;
  readonly retryMs?: number;
  /** Test seam; production resolves the Push Relay from the Host environment. */
  readonly pushRelay?: () => Promise<PushRelayClient | null>;
}

type Body = Record<string, unknown>;
const bag = (value: unknown): Body => (value && typeof value === 'object' ? (value as Body) : {});
const str = (value: unknown) => (typeof value === 'string' ? value : '');
function scheduledTaskKey(session: SessionMeta): string | undefined {
  if (forkSourceID(session)) return undefined;
  const task = bag(bag(session.metadata?.yuri).scheduledTask);
  if (str(task.taskID)) return task.visible === true ? undefined : JSON.stringify([str(task.projectId), task.taskID]);
  return session.title?.startsWith('[Scheduled] ') ? 'legacy' : undefined;
}

const sessionIdOf = (event: CanonicalEvent): string => {
  const body = event.properties;
  const info = bag(body.info);
  return str(body.sessionID) || str(body.sessionId) || str(info.sessionID) || str(bag(body.form).sessionID)
    || (event.type.startsWith('session.') ? str(info.id) || str(body.id) : '') || str(event.sessionId);
};

const statusOf = (event: CanonicalEvent): string | null => {
  const body = event.properties;
  switch (event.type.replace(/\.\d+$/, '')) {
    case 'turn.started':
    case 'session.execution.started':
      return 'busy';
    case 'session.retry.scheduled':
      return 'retry';
    case 'turn.completed':
    case 'turn.failed':
    case 'session.execution.succeeded':
    case 'session.execution.failed':
    case 'session.idle':
    case 'session.error':
      return 'idle';
    case 'turn.interrupted':
    case 'session.execution.interrupted':
      return body.reason === 'shutdown' ? 'busy' : 'idle';
    case 'session.status':
      return str(bag(body.status).type) || str(body.status) || str(bag(body.info).type) || null;
    default:
      return null;
  }
};

/** Classify execution boundaries, not individual tool or assistant-step completion. */
const boundaryOf = (event: CanonicalEvent): 'running' | 'complete' | 'error' | 'cancel' | 'changed' | null => {
  const type = event.type.replace(/\.\d+$/, '');
  const info = bag(event.properties.info);
  const assistantFinish = type === 'message.updated' && info.role === 'assistant' ? info.finish : null;
  const status = statusOf(event);
  if (type === 'session.execution.interrupted' || type === 'turn.interrupted') {
    return event.properties.reason === 'shutdown' ? 'running' : 'cancel';
  }
  if (type === 'session.execution.failed' || type === 'session.error' || type === 'turn.failed' || assistantFinish === 'error') return 'error';
  if (type === 'session.deleted') return 'cancel';
  if (type === 'session.execution.succeeded' || type === 'session.idle' || type === 'turn.completed' || assistantFinish === 'stop') return 'complete';
  if (type === 'session.step.started' || status === 'busy' || status === 'retry') return 'running';
  return type === 'session.status' ? 'changed' : null;
};

const makeNotifications = (
  config: GatewayConfigData,
  db: SqliteDb,
  bus: CanonicalEventBusService,
  options: NotificationsOptions,
) =>
  Effect.gen(function* () {
    const { auth } = options;
    const publish = (type: string, properties: Body) => {
      const input = { type, properties, persist: false };
      if (bus.publishSync) bus.publishSync(input);
      else void Effect.runFork(bus.publish(input));
    };
    const unread = createUnreadStore(db, (revision) =>
      publish('yuri:session-unread-changed', { revision, occurredAt: Date.now() }),
    );
    const push = createPushStore(config.dataDir, auth.settings);
    const native = createNativeNotificationStream();

    const signer = createPushRelaySignerLoader(auth.settings);
    const apnsEnv = parseApnsEnv(process.env.YURI_PUSH_APNS_ENV?.trim());
    const envPushRelayUrl = canonicalizePushRelayUrl(process.env.YURI_PUSH_RELAY_URL);
    /** Relay registrations confirmed in this process; the relay persists them, so a restart re-registers once. */
    const relayRegistered = new Set<string>();
    let cachedRelay: { url: string; client: PushRelayClient } | null = null;
    const resolvePushRelayUrl = async (): Promise<string | null> => {
      if (envPushRelayUrl) return envPushRelayUrl;
      const stored = ((await auth.settings.read()).privateRelay ?? {}) as Record<string, unknown>;
      if (stored.enabled !== true) return null;
      return (
        pushRelayUrlFromRelayUrl(stored.relayUrl)
        ?? pushRelayUrlFromRelayUrl(process.env.YURI_RELAY_URL)
        ?? pushRelayUrlFromRelayUrl(DEFAULT_RELAY_URL)
      );
    };
    const pushRelay = options.pushRelay ?? (async () => {
      const url = await resolvePushRelayUrl();
      if (!url) return null;
      if (cachedRelay?.url !== url) {
        relayRegistered.clear();
        cachedRelay = { url, client: createPushRelayClient({ baseUrl: url, env: apnsEnv, signer }) };
      }
      return cachedRelay.client;
    });
    const canDeliver = async (session: string): Promise<boolean> => {
      if (!session.startsWith('client:')) return !auth.enabled || auth.isSessionValid(session);
      const client = await auth.clients.get(session.slice('client:'.length));
      return Boolean(client && isClientActive(client));
    };
    const ensureRelayRegistration = async (
      relay: PushRelayClient,
      kind: 'alert' | 'liveactivity',
      token: string,
      bundleId: unknown,
    ): Promise<boolean> => {
      const key = `${kind}:${token}`;
      if (relayRegistered.has(key)) return true;
      const bundle = typeof bundleId === 'string' && bundleId ? bundleId : undefined;
      const ok = kind === 'alert'
        ? await relay.registerToken(token, bundle)
        : await relay.registerLiveActivityToken(token, bundle);
      if (ok) relayRegistered.add(key);
      return ok;
    };

    const liveActivity = createHostLiveActivity({
      relay: async () => {
        const relay = await pushRelay();
        if (!relay) return null;
        return {
          ...relay,
          // Tokens registered before this process started must reach the relay before their first update.
          async liveActivity(input) {
            const entries = await push.liveActivityTokens();
            const ready: string[] = [];
            for (const token of input.tokens) {
              const stored = entries.find((item) => item.entry.token === token);
              if (stored && await canDeliver(stored.session)
                && await ensureRelayRegistration(relay, 'liveactivity', token, stored.entry.bundleId)) ready.push(token);
            }
            if (!ready.length) return null;
            const results = await relay.liveActivity({ ...input, tokens: ready });
            for (const result of results ?? []) {
              if (!result.ok && !result.drop) relayRegistered.delete(`liveactivity:${result.token}`);
            }
            return results;
          },
        };
      },
      tokens: async () => {
        const entries = await push.liveActivityTokens();
        return entries.flatMap(({ entry }) => typeof entry.token === 'string' && isRelayApnsToken(entry.token)
          ? [{ token: entry.token, items: entry.items, eventVersion: typeof entry.eventVersion === 'number' ? entry.eventVersion : undefined }]
          : []);
      },
      forget: async (token) => {
        relayRegistered.delete(`liveactivity:${token}`);
        await push.forgetLiveActivityToken(token);
      },
    });

    const APNS_DATA_VALUE_MAX = 256;
    const APNS_COLLAPSE_ID_MAX = 64;
    const sendApnsAlerts = async (payload: NotificationPayload): Promise<void> => {
      const relay = await pushRelay();
      if (!relay) return;
      const groups = new Map<string, { data: Record<string, string>; tokens: string[] }>();
      const seen = new Set<string>();
      for (const { session, entry } of await push.apnsTokens()) {
        const token = typeof entry.deviceToken === 'string' ? entry.deviceToken : '';
        if (entry.platform === 'android' || !isRelayApnsToken(token) || seen.has(token)) continue;
        if (!(await canDeliver(session).catch(() => false))) continue;
        seen.add(token);
        if (payload.requireHidden && visibleSession(session)) continue;
        if (!(await ensureRelayRegistration(relay, 'alert', token, entry.bundleId).catch(() => false))) continue;
        const binding = typeof entry.routeBinding === 'string' ? entry.routeBinding : '';
        const group = groups.get(binding) ?? { data: alertData(payload, binding), tokens: [] };
        group.tokens.push(token);
        groups.set(binding, group);
      }
      const collapseId = payload.tag && Buffer.byteLength(payload.tag) <= APNS_COLLAPSE_ID_MAX ? payload.tag : undefined;
      for (const { data, tokens } of groups.values()) {
        for (let index = 0; index < tokens.length; index += 100) {
          const results = await relay.send({
            tokens: tokens.slice(index, index + 100),
            title: boundUtf8(payload.title, 256),
            body: payload.body && boundUtf8(payload.body, 1024),
            collapseId,
            data,
          });
          for (const result of results ?? []) {
            if (!result.ok) relayRegistered.delete(`alert:${result.token}`);
            if (result.drop) await push.forgetApnsToken(result.token);
          }
        }
      }
    };
    /** Tap routing keys read by the iOS apps; values over the relay limit are omitted, not truncated. */
    const alertData = (payload: NotificationPayload, routeBinding: string): Record<string, string> => {
      const data: Record<string, string> = {};
      const fields: Array<[string, string | undefined]> = [
        ['kind', payload.kind],
        ['sessionId', payload.sessionId],
        ['assistantID', payload.assistantID],
        ['routeBinding', routeBinding || undefined],
      ];
      for (const [key, value] of fields) {
        if (value && Buffer.byteLength(value) <= APNS_DATA_VALUE_MAX) data[key] = value;
      }
      return data;
    };
    const boundUtf8 = (value: string, limit: number) => {
      if (Buffer.byteLength(value) <= limit) return value;
      let result = '';
      let bytes = 0;
      for (const char of value) {
        bytes += Buffer.byteLength(char);
        if (bytes > limit) break;
        result += char;
      }
      return result;
    };

    const meta = new Map<string, SessionMeta>();
    const states = new Map<string, { status: string; lastUpdateAt: number; metadata: Body }>();
    const attention = new Map<
      string,
      { needsAttention: boolean; lastUserMessageAt: number | null; lastStatusChangeAt: number; status: string; viewers: Set<string> }
    >();
    const activity = new Map<string, 'busy' | 'cooldown' | 'idle'>();
    const compactionRunning = new Set<string>();
    const cooldowns = new Map<string, ReturnType<typeof setTimeout>>();
    const autoAccept = new Set<string>();
    const visibility = new Map<string, { visible: boolean; updatedAt: number; platform?: string }>();
    const queues = new Map<string, Promise<void>>();
    let disposed = false;
    const visibleSession = (session: string) => {
      const state = visibility.get(session);
      return state?.visible === true && Date.now() - state.updatedAt <= VISIBILITY_TTL_MS;
    };

    const loadSession = async (id: string): Promise<SessionMeta | null> => {
      if (options.loadSession) return options.loadSession(id);
      const observed = meta.get(id);
      if (!observed) throw new Error('unknown session');
      return observed;
    };
    const listeners = new Set<(event: CanonicalEvent) => void>();

    const attentionOf = (id: string) => {
      let state = attention.get(id);
      if (!state) {
        state = { needsAttention: false, lastUserMessageAt: null, lastStatusChangeAt: Date.now(), status: 'idle', viewers: new Set() };
        attention.set(id, state);
      }
      return state;
    };

    const setActivity = (id: string, phase: 'busy' | 'cooldown' | 'idle') => {
      const current = activity.get(id);
      if (current === phase || (phase === 'cooldown' && current !== 'busy')) return;
      clearTimeout(cooldowns.get(id));
      cooldowns.delete(id);
      activity.set(id, phase);
      if (phase === 'cooldown') {
        const timer = setTimeout(() => setActivity(id, 'idle'), ACTIVITY_COOLDOWN_MS);
        timer.unref?.();
        cooldowns.set(id, timer);
      }
      publish('yuri:session-activity', { sessionId: id, phase });
    };

    const broadcastStatus = (id: string, status: string, metadata: Body) =>
      publish('yuri:session-status', {
        sessionID: id,
        status,
        timestamp: Date.now(),
        metadata,
        needsAttention: attention.get(id)?.needsAttention ?? false,
      });

    const updateStatus = (id: string, status: string) => {
      const previous = states.get(id);
      states.set(id, { status, lastUpdateAt: Date.now(), metadata: previous?.metadata ?? {} });
      const state = attentionOf(id);
      const wasBusy = state.status === 'busy' || state.status === 'retry';
      state.status = status;
      state.lastStatusChangeAt = Date.now();
      if (wasBusy && status === 'idle' && state.lastUserMessageAt && state.viewers.size === 0) state.needsAttention = true;
      setActivity(id, status === 'busy' || status === 'retry' ? 'busy' : 'cooldown');
      if (previous?.status !== status) broadcastStatus(id, status, states.get(id)!.metadata);
      const liveStatus = status === 'running' ? 'busy' : status;
      if (liveStatus === 'busy' || liveStatus === 'retry' || liveStatus === 'idle') liveActivity.status(id, liveStatus);
      if ((liveStatus === 'busy' || liveStatus === 'retry') && liveActivity.hasTokens()) describeLiveSession(id);
    };
    const liveDescribed = new Map<string, object>();
    const liveMeta = (session: SessionMeta) => ({
      title: session.title,
      visible: !session.parentID && isVisibleSession(session),
    });
    const describeLiveSession = (id: string) => {
      if (liveDescribed.has(id)) return;
      const ticket = {};
      liveDescribed.set(id, ticket);
      void loadSession(id).catch(() => meta.get(id)).then((session) => {
        if (disposed || liveDescribed.get(id) !== ticket) return;
        if (session) liveActivity.describe(id, liveMeta(session));
        else liveDescribed.delete(id);
      });
    };

    /** Single fan-out point for every notification channel. */
    const notify = async (payload: NotificationPayload): Promise<void> => {
      native.publish(payload);
      const settings = await auth.settings.read();
      let desktopNotificationDelivered = false;
      if (config.onDesktopNotification && (settings.nativeNotificationsEnabled === undefined || settings.nativeNotificationsEnabled === true)) {
        try {
          config.onDesktopNotification({ ...payload });
          desktopNotificationDelivered = true;
        } catch {
          // the host callback must not break the other channels
        }
      }
      publish('yuri:notification', { ...payload, desktopNotificationDelivered });
      if (settings.nativeNotificationsEnabled !== false) {
        void sendApnsAlerts(payload).catch(() => console.warn('[push] APNs fan-out failed'));
      }
      await push.sendToAll({ ...payload }).catch(() => console.warn('[push] fan-out failed'));
    };

    const notifyContactTurn: NonNullable<AssistantsPortsData['onContactTurnComplete']> = async (payload) => {
      if (!config.onDesktopNotification) return;
      const settings = await auth.settings.read();
      const scheduled = payload.turnID.startsWith(`scheduled_${payload.assistantID}_`);
      if (settings.nativeNotificationsEnabled === false || settings[scheduled ? 'notifyOnScheduledTasks' : 'notifyOnAssistants'] === false) return;
      config.onDesktopNotification({ ...payload, type: 'assistant', kind: 'assistant', publication: 'published' });
    };

    const scenario = async (id: string, kind: string, title: string, setting: string) => {
      const settings = await auth.settings.read();
      const terminal = kind === 'ready' || kind === 'error';
      if (settings[setting] === false && (!terminal || settings.notifyOnScheduledTasks === false)) return;
      // Questions, permissions and errors do not depend on ancestry, so a failed lookup still notifies.
      const session = await loadSession(id).catch((): SessionMeta | null => meta.get(id) ?? (kind === 'ready' ? null : {}));
      if (!session || HIDDEN_TITLES.has(session.title ?? '')) return;
      const scheduled = terminal && scheduledTaskKey(session);
      if (settings[scheduled ? 'notifyOnScheduledTasks' : setting] === false) return;
      await notify({
        title,
        body: session.title ?? '',
        tag: `${kind}-${id}`,
        kind,
        sessionId: id,
        directory: session.directory,
        requireHidden: settings.notificationMode !== 'always',
      });
    };

    const gate = createFamilyCompletionGate<null>({
      loadActiveSessionIds:
        options.loadActiveSessionIds
        ?? (async () => [...states].filter(([, s]) => s.status !== 'idle').map(([id]) => id)),
      loadParent: async (id) => {
        const session = await loadSession(id);
        if (!session) throw new Error('unknown session ancestry');
        return session.parentID || null;
      },
      onReady: (_payload, id) => scenario(id, 'ready', 'Task completed', 'notifyOnCompletion'),
      retryMs: options.retryMs,
    });

    const observeUnread = async (id: string, kind: 'running' | 'complete' | 'error' | 'deleted', event: CanonicalEvent) => {
      if (kind === 'deleted') return unread.remove(id);
      const session = await loadSession(id);
      if (disposed) return;
      if (!session || session.parentID || HIDDEN_TITLES.has(session.title ?? '')) return unread.remove(id);
      const sequence = bag(event.properties.durable).seq;
      unread.observe({
        id,
        directory: session.directory || event.directory,
        scheduledTaskKey: scheduledTaskKey(session),
        kind,
        eventAt: typeof event.properties.created === 'number' ? event.properties.created : 0,
        sequence: typeof sequence === 'number' ? sequence : 0,
      });
    };

    /** Boundaries of one session apply in order; a failed one is retried without blocking other sessions. */
    const enqueue = (id: string, work: () => Promise<void>) => {
      const next = (queues.get(id) ?? Promise.resolve()).then(async () => {
        for (let attempt = 0; !disposed && attempt < 8; attempt += 1) {
          try {
            return await work();
          } catch {
            await new Promise((resolve) => {
              setTimeout(resolve, Math.min((options.retryMs ?? 1000) * 2 ** attempt, 30_000)).unref?.();
            });
          }
        }
      });
      queues.set(id, next);
      void next.finally(() => {
        if (queues.get(id) === next) queues.delete(id);
      });
      return next;
    };

    const processEvent = (event: CanonicalEvent): Promise<void> => {
      if (disposed || event.type.startsWith('yuri:') || isSyncReplica(event.properties)) return Promise.resolve();
      const type = event.type.replace(/\.\d+$/, '');
      const id = sessionIdOf(event);
      if (!id) return Promise.resolve();

      if (type === 'session.created' || type === 'session.updated') {
        const info = bag(event.properties.info);
        const previous = meta.get(id);
        const next: SessionMeta = {
          fork: info.fork ?? previous?.fork,
          parentID: str(info.parentID) || previous?.parentID || null,
          directory: str(info.directory) || event.directory || previous?.directory,
          title: str(info.title) || previous?.title,
          metadata: info.metadata && typeof info.metadata === 'object' ? bag(info.metadata) : previous?.metadata,
        };
        meta.set(id, next);
        if (liveDescribed.has(id) || (liveActivity.hasTokens() && liveActivity.tracks(id))) {
          liveDescribed.set(id, next);
          liveActivity.describe(id, liveMeta(next));
        }
        return Promise.resolve();
      }
      if (type === 'session.compaction.started' || type === 'session.compaction.delta') {
        compactionRunning.add(id);
        return Promise.resolve();
      }
      if (type === 'session.compaction.ended' || type === 'session.compaction.failed') {
        compactionRunning.delete(id);
        return Promise.resolve();
      }
      if (RESOLVED_REQUEST_TYPES.has(type)) {
        const requestId = str(event.properties.requestID) || str(event.properties.formID) || str(event.properties.id);
        if (requestId) liveActivity.requestResolved(id, requestId);
        return Promise.resolve();
      }
      const form = type === 'form.created' ? bag(event.properties.form ?? event.properties) : null;
      const questionForm = form && bag(form.metadata).kind === 'question';
      if (type === 'permission.asked' || type === 'question.asked' || type === 'runtime.request.created' || questionForm) {
        const question = type === 'question.asked' || event.properties.kind === 'question' || questionForm;
        if (!question && autoAccept.has(id)) return Promise.resolve();
        const requestId = str(form?.id) || str(event.properties.id) || str(event.properties.requestID);
        if (requestId) {
          liveActivity.requestPending(id, requestId, question ? 'question' : 'permission');
          if (liveActivity.hasTokens()) describeLiveSession(id);
        }
        return question
          ? scenario(id, 'question', 'Needs your answer', 'notifyOnQuestion')
          : scenario(id, 'permission', 'Needs permission', 'notifyOnPermission');
      }

      const status = statusOf(event);
      if (status) {
        if (status === 'idle') {
          compactionRunning.delete(id);
          liveDescribed.delete(id);
        }
        updateStatus(id, status);
      }
      if (type === 'session.deleted') {
        states.delete(id);
        attention.delete(id);
        activity.delete(id);
        compactionRunning.delete(id);
        autoAccept.delete(id);
        liveDescribed.delete(id);
        liveActivity.removed(id);
      }

      const boundary = boundaryOf(event);
      if (!boundary) return Promise.resolve();
      const work: Array<Promise<void>> = [];
      if (type === 'session.deleted') work.push(enqueue(id, () => observeUnread(id, 'deleted', event)));
      else if (boundary === 'running' || boundary === 'complete' || boundary === 'error') {
        work.push(enqueue(id, () => observeUnread(id, boundary, event)));
      }
      if (boundary === 'error') liveActivity.error(id);
      work.push(gate.observe(boundary === 'error' ? 'cancel' : boundary, id, null));
      if (boundary === 'error') work.push(scenario(id, 'error', 'Something went wrong', 'notifyOnError'));
      return Promise.all(work).then(() => {});
    };

    const NOTIF_SKIP_DELTA_TYPES = new Set([
      'message.part.delta',
      'message.part.updated',
      'message.part.removed',
      'session.text.delta',
      'session.reasoning.delta',
      'session.next.reasoning.delta',
      'session.tool.input.delta',
    ]);
    const onBusEvent = (event: CanonicalEvent) => {
      for (const listener of listeners) listener(event);
      if (NOTIF_SKIP_DELTA_TYPES.has(event.type)) return;
      return processEvent(event);
    };
    yield* observeCanonicalEvents(bus, { name: 'notifications', handle: onBusEvent });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposed = true;
        gate.dispose();
        liveActivity.dispose();
        for (const timer of cooldowns.values()) clearTimeout(timer);
      }),
    );

    const fresh = (at: number) => Date.now() - at <= STATE_MAX_AGE_MS;
    const attentionView = (state: ReturnType<typeof attentionOf>) => ({
      needsAttention: state.needsAttention,
      lastUserMessageAt: state.lastUserMessageAt,
      lastStatusChangeAt: state.lastStatusChangeAt,
      status: state.status,
      isViewed: state.viewers.size > 0,
    });

    return {
      auth,
      unread,
      push,
      native,
      notify,
      notifyContactTurn,
      liveActivity,
      registerLiveActivity(token: string, items: unknown, eventVersion?: number) {
        if (!isRelayApnsToken(token)) return;
        liveActivity.registered(token, items, eventVersion);
        for (const [id, state] of states) {
          if (state.status === 'busy' || state.status === 'retry') describeLiveSession(id);
        }
      },
      /** Registers a device token with the Push Relay; `false` when no relay is configured or it refused. */
      async registerRelayToken(kind: 'alert' | 'liveactivity', token: string, bundleId?: string): Promise<boolean> {
        const relay = await pushRelay().catch(() => null);
        if (!relay) return false;
        return ensureRelayRegistration(relay, kind, token, bundleId).catch(() => false);
      },
      async unregisterRelayLiveActivityToken(token: string): Promise<void> {
        relayRegistered.delete(`liveactivity:${token}`);
        const relay = await pushRelay().catch(() => null);
        if (relay) await relay.unregisterLiveActivityToken(token).catch(() => false);
      },
      processEvent,
      loadSession,
      loadSessionInbox: (id: string, directory?: string) => {
        if (!options.loadSessionInbox) throw httpError(503, 'Session delivery state unavailable');
        return options.loadSessionInbox(id, directory);
      },
      compactionRunning: (id: string) => compactionRunning.has(id),
      subscribe(listener: (event: CanonicalEvent) => void) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      setAutoAccept: (id: string, on: boolean) => void (on ? autoAccept.add(id) : autoAccept.delete(id)),
      updateVisibility(session: string, visible: boolean, platform?: string) {
        visibility.set(session, { visible, updatedAt: Date.now(), platform: platform || visibility.get(session)?.platform });
      },
      isVisible: visibleSession,
      activitySnapshot: () => Object.fromEntries([...activity].map(([id, type]) => [id, { type }])),
      statusSnapshot: () => Object.fromEntries([...states].filter(([, s]) => fresh(s.lastUpdateAt))),
      attentionSnapshot: () =>
        Object.fromEntries(
          [...attention].filter(([, s]) => fresh(s.lastStatusChangeAt)).map(([id, s]) => [id, attentionView(s)]),
        ),
      status: (id: string) => states.get(id) ?? null,
      attention: (id: string) => {
        const state = attention.get(id);
        return state ? attentionView(state) : null;
      },
      view(id: string, clientId: string) {
        const state = attentionOf(id);
        state.viewers.add(clientId);
        if (!state.needsAttention) return;
        state.needsAttention = false;
        broadcastStatus(id, state.status, {});
      },
      unview: (id: string, clientId: string) => void attention.get(id)?.viewers.delete(clientId),
      messageSent: (id: string) => void (attentionOf(id).lastUserMessageAt = Date.now()),
    };
  });

export type Notifications = Effect.Success<ReturnType<typeof makeNotifications>>;

export class NotificationsService extends Context.Service<NotificationsService, Notifications>()(
  '@yuriai/gateway/NotificationsService',
) {}

export const createNotificationsService = (
  config: GatewayConfigData,
  db: SqliteDb,
  bus: CanonicalEventBusService,
  options: NotificationsOptions,
): Effect.Effect<Notifications, never, Scope.Scope> => makeNotifications(config, db, bus, options);

export const NotificationsServiceLive = (options: Omit<NotificationsOptions, 'auth'> = {}) =>
  Layer.effect(
    NotificationsService,
    Effect.gen(function* () {
      const config = yield* GatewayConfig;
      const sqlite = yield* SqliteManager;
      const bus = yield* CanonicalEventBus;
      const auth = yield* AuthSecurityService;
      const db = yield* sqlite.open(config.notificationsDbPath);
      return yield* makeNotifications(config, db, bus, { ...options, auth });
    }),
  );

const limited = (value: unknown, max: number) => {
  const text = optionalString(value);
  return text && text.length <= max ? text : null;
};

const BUNDLE_ID = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

const parseBundleId = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 255 || !BUNDLE_ID.test(value)) throw httpError(400, 'Invalid bundleId');
  return value;
};

export function registerNotificationRoutes(router: GatewayRouter, service: Notifications): void {
  const tier = RouteTier.YURI_CORE_AND_REALTIME;
  const { auth } = service;

  /** Runs `handler` with the caller's UI session identity, minting its cookie when needed. */
  const withSession = (handler: (ctx: RouteContext, session: string) => Promise<Response> | Response) =>
    route(async (ctx) => {
      const session = await auth.ensureSessionToken(ctx.request);
      if (!session) throw httpError(401, 'UI session missing');
      const response = await handler(ctx, session.token);
      if (session.setCookie) response.headers.append('Set-Cookie', session.setCookie);
      return response;
    });
  const ok = (extra: Record<string, unknown> = {}) => Response.json({ ok: true, ...extra });
  const required = (value: string | null): string => {
    if (!value) throw httpError(400, 'Invalid body');
    return value;
  };

  router.get('/api/push/vapid-public-key', route(async () =>
    Response.json({ publicKey: (await service.push.vapidKeys()).publicKey })), tier);

  router.post('/api/push/subscribe', withSession(async ({ request }, session) => {
    const body = await readBody(request);
    const keys = bag(body.keys);
    const endpoint = required(limited(body.endpoint, 2048));
    const p256dh = required(limited(keys.p256dh, 512));
    const secret = required(limited(keys.auth, 512));
    if (!isSafePublicHttpsUrl(endpoint)) throw httpError(400, 'Invalid push endpoint');
    // The configured origin feeds the origin allowlist, so only the caller's real Origin may seed it.
    const origin = str(body.origin).trim();
    if (/^https?:\/\//.test(origin) && origin === request.headers.get('origin')) {
      await auth.settings
        .update((current) => (str(current.publicOrigin).trim() ? current : { ...current, publicOrigin: origin }))
        .catch(() => {});
    }
    await service.push.subscribe(session, {
      endpoint,
      p256dh,
      auth: secret,
      userAgent: request.headers.get('user-agent') ?? undefined,
      platform: optionalString(body.platform) ?? undefined,
    });
    return ok();
  }), tier);
  router.delete('/api/push/subscribe', withSession(async ({ request }, session) => {
    await service.push.unsubscribe(session, required(limited((await readBody(request)).endpoint, 2048)));
    return ok();
  }), tier);

  router.post('/api/push/apns-token', withSession(async ({ request }, session) => {
    const body = await readBody(request);
    const deviceToken = required(limited(body.token, 512));
    const routeBinding = body.routeBinding;
    if (routeBinding !== undefined && !/^[a-f0-9]{64}$/.test(str(routeBinding))) throw httpError(400, 'Invalid route binding');
    const platform = body.platform === 'android' ? 'android' : 'ios';
    const bundleId = parseBundleId(body.bundleId);
    await service.push.addApnsToken(session, {
      deviceToken,
      platform,
      locale: limited(body.locale, 32) ?? undefined,
      bundleId,
      routeBinding,
      userAgent: request.headers.get('user-agent') ?? undefined,
    });
    // Delivery is only claimed once the Push Relay owns this token for this host.
    const deliveryConfigured = platform === 'ios' && await service.registerRelayToken('alert', deviceToken, bundleId);
    return ok(routeBinding ? { routeBinding, deliveryConfigured } : {});
  }), tier);
  router.delete('/api/push/apns-token', withSession(async ({ request }, session) => {
    await service.push.removeApnsToken(session, required(limited((await readBody(request)).token, 512)));
    return ok();
  }), tier);

  router.post('/api/push/live-activity-token', withSession(async ({ request }, session) => {
    const body = await readBody(request);
    const token = required(limited(body.token, 512));
    const items = Array.isArray(body.items) ? body.items.slice(0, 20) : undefined;
    const bundleId = parseBundleId(body.bundleId);
    const eventVersion = typeof body.eventVersion === 'number' && Number.isSafeInteger(body.eventVersion) && body.eventVersion >= 0
      ? body.eventVersion : undefined;
    await service.push.addLiveActivityToken(session, {
      token,
      activityId: required(limited(body.activityId, 128)),
      sessionId: required(limited(body.sessionId, 128)),
      items,
      bundleId,
      eventVersion,
    });
    const deliveryConfigured = await service.registerRelayToken('liveactivity', token, bundleId);
    service.registerLiveActivity(token, items, eventVersion);
    return ok({ deliveryConfigured });
  }), tier);
  router.delete('/api/push/live-activity-token', withSession(async ({ request }, session) => {
    const token = required(limited((await readBody(request)).token, 512));
    if (await service.push.removeLiveActivityToken(session, token)) {
      service.liveActivity.unregistered(token);
      await service.unregisterRelayLiveActivityToken(token);
    }
    return ok();
  }), tier);

  router.get('/api/push/visibility', withSession((_ctx, session) => ok({ visible: service.isVisible(session) })), tier);
  router.post('/api/push/visibility', withSession(async ({ request }, session) => {
    const body = await readBody(request);
    service.updateVisibility(session, body.visible === true, optionalString(body.platform) ?? undefined);
    return ok();
  }), tier);

  router.get('/api/notifications/native-stream', withSession(({ request }) =>
    service.native.connect({
      lastEventId: request.headers.get('last-event-id'),
      signal: request.signal,
      authorize: request.headers.has('authorization')
        ? async () => Boolean(await auth.authenticate(request, { allowUrlToken: false }))
        : undefined,
    })), tier);

  router.get('/api/notifications/stream', withSession(({ request }) => {
    const encoder = new TextEncoder();
    const abort = new AbortController();
    const signal = AbortSignal.any([request.signal, abort.signal]);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (chunk: string) => {
          if (!signal.aborted) controller.enqueue(encoder.encode(chunk));
        };
        write(`data: ${JSON.stringify({ type: 'yuri:notification-stream-ready', properties: {} })}\n\n`);
        const unsubscribe = service.subscribe((event) => {
          if (event.type !== 'yuri:notification' && event.type !== 'yuri:session-status') return;
          write(`data: ${JSON.stringify({ type: event.type, properties: event.properties })}\n\n`);
        });
        const heartbeat = setInterval(() => write(':heartbeat\n\n'), STREAM_HEARTBEAT_MS);
        const cleanup = () => {
          clearInterval(heartbeat);
          unsubscribe();
          try {
            controller.close();
          } catch {
            // already cancelled
          }
        };
        if (signal.aborted) cleanup();
        else signal.addEventListener('abort', cleanup, { once: true });
      },
      cancel: () => abort.abort(),
    });
    return new Response(body, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  }), tier);

  router.get('/api/session-activity', route(() => Response.json(service.activitySnapshot())), tier);
  router.get('/api/sessions/snapshot', route(() =>
    Response.json({
      statusSessions: service.statusSnapshot(),
      attentionSessions: service.attentionSnapshot(),
      serverTime: Date.now(),
    })), tier);
  router.get('/api/sessions/status', route(() =>
    Response.json({ sessions: service.statusSnapshot(), serverTime: Date.now() })), tier);
  router.get('/api/sessions/attention', route(() =>
    Response.json({ sessions: service.attentionSnapshot(), serverTime: Date.now() })), tier);
  const single = (read: (id: string) => object | null, message: string) =>
    route(({ params }) => {
      const state = read(params.id!);
      return state
        ? Response.json({ sessionId: params.id, ...state })
        : Response.json({ error: message, sessionId: params.id }, { status: 404 });
    });
  router.get('/api/sessions/:id/status', single(service.status, 'Session not found or no state available'), tier);
  router.get('/api/sessions/:id/attention', single(service.attention, 'Session not found or no attention state available'), tier);
  router.get('/api/sessions/:id/delivery', route(async ({ params, url }) => {
    const id = params.id!;
    if (!id || id.length > 512) throw httpError(400, 'Invalid session id');
    const directory = url.searchParams.get('directory') ?? url.searchParams.get('location[directory]') ?? undefined;
    const data = await service.loadSessionInbox(id, directory);
    return Response.json({
      data,
      compactionRunning: service.compactionRunning(id),
    });
  }), tier);

  const viewerId = (ctx: RouteContext) => ctx.headers.get('x-client-id') || ctx.auth?.clientId || 'anonymous';
  router.post('/api/sessions/:id/view', route((ctx) => {
    service.view(ctx.params.id!, viewerId(ctx));
    return Response.json({ success: true, sessionId: ctx.params.id, viewed: true });
  }), tier);
  router.post('/api/sessions/:id/unview', route((ctx) => {
    service.unview(ctx.params.id!, viewerId(ctx));
    return Response.json({ success: true, sessionId: ctx.params.id, viewed: false });
  }), tier);
  router.post('/api/sessions/:id/message-sent', route(({ params }) => {
    service.messageSent(params.id!);
    return Response.json({ success: true, sessionId: params.id, messageSent: true });
  }), tier);

  router.post('/api/notifications/auto-accept', route(async ({ request }) => {
    const body = await readBody(request);
    const sessionId = optionalString(body.sessionId);
    if (!sessionId) throw httpError(400, 'sessionId required');
    service.setAutoAccept(sessionId, body.enabled === true);
    return Response.json({ success: true, sessionId, enabled: body.enabled === true });
  }), tier);

  router.get('/api/yuri/session-unread', route(() => Response.json(service.unread.snapshot())), tier);
  router.put('/api/yuri/session-unread/:id', route(async ({ request, params }) => {
    const { unread, expectedRevision } = await readBody(request, 8 * 1024);
    const id = params.id!;
    if (!id || id.length > 512 || typeof unread !== 'boolean'
      || (!unread && (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0))) {
      throw httpError(400, 'Invalid session unread mutation');
    }
    const session = await service.loadSession(id).catch(() => {
      throw httpError(503, 'Session unread state unavailable');
    });
    if (!session) throw httpError(404, 'Session not found');
    if (session.parentID) throw httpError(400, 'Session is not a visible root conversation');
    return Response.json(
      service.unread.mark({ id, directory: session.directory, unread, expectedRevision: expectedRevision as number | undefined }),
    );
  }), tier);
}
