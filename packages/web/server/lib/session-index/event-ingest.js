import {
  extractSessionInfoFromPayload,
  isSessionLifecycleEventType,
  normalizeSessionEventType,
  resolveSessionDirectory,
} from '../session-metadata/session-projection.js';
import { extractSessionStatusUpdate } from '../opencode/session-runtime.js';
import { isVisibleSession } from './service.js';

const withDirectory = (session, directory) => {
  if (!session || typeof session !== 'object') return null;
  const resolved = resolveSessionDirectory(session);
  if (resolved) return { ...session, directory: resolved };
  if (session.directory || session.project?.worktree || !directory || directory === 'global') return session;
  return { ...session, directory };
};

/**
 * @param {object} service
 * @param {object} event
 * @param {number} [observedAt]
 * @param {object} [options]
 * @param {(session: object) => object | null | undefined} [options.projectSession]
 *   Host authority projection before index write. Returning `null` means Host
 *   not ready / unavailable — skip the index write and keep prior rows.
 * @param {(sessionID: string) => void | Promise<void>} [options.onSessionDeleted]
 * @param {() => boolean} [options.isHostReady]
 *   When false, session lifecycle upserts are skipped until metadata is ready.
 * @param {(sessionID: string, directory: string, activityAt: number) => void} [options.onUnindexedUserActivity]
 *   Called when a user message targets a session the index does not hold (an old
 *   session outside the newest-20 window); the owner adopts it asynchronously.
 */
export const applySessionIndexEvent = (service, event, observedAt = Date.now(), options = {}) => {
  if (!service || !event || typeof event !== 'object') return false;
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : event;
  const directory = typeof event.directory === 'string' ? event.directory : '';
  const properties = payload.properties && typeof payload.properties === 'object' ? payload.properties : {};
  const projectSession = typeof options.projectSession === 'function' ? options.projectSession : null;
  const onSessionDeleted = typeof options.onSessionDeleted === 'function' ? options.onSessionDeleted : null;
  const isHostReady = typeof options.isHostReady === 'function' ? options.isHostReady : null;
  const onUnindexedUserActivity = typeof options.onUnindexedUserActivity === 'function'
    ? options.onUnindexedUserActivity
    : null;

  const baseType = normalizeSessionEventType(payload.type);

  if (baseType === 'session.metadata.updated') {
    if (isHostReady && !isHostReady()) return false;
    const data = payload.data ?? properties;
    if (typeof data.sessionID !== 'string' || !data.metadata || typeof data.metadata !== 'object') return false;
    return !isVisibleSession({ metadata: data.metadata }) ? service.remove(data.sessionID) : false;
  }

  if (baseType === 'session.model.selected') {
    if (isHostReady && !isHostReady()) return false;
    const data = payload.data ?? properties;
    return service.updateModel(data.sessionID, data.model, payload.created ?? observedAt, payload.durable?.seq);
  }

  if (baseType === 'session.renamed') {
    if (isHostReady && !isHostReady()) return false;
    const data = payload.data ?? properties;
    return service.rename(data.sessionID, data.title, payload.created ?? properties.eventCreated ?? observedAt);
  }

  if (baseType === 'session.moved') {
    const data = payload.data ?? properties;
    return typeof data.sessionID === 'string' && typeof data.location?.directory === 'string'
      ? service.move(data.sessionID, data.location.directory, typeof payload.created === 'number' ? payload.created : observedAt, payload.durable?.seq, data.projectID)
      : false;
  }

  if (baseType === 'session.created' || baseType === 'session.updated') {
    // Until Host metadata is ready, do not write session lifecycle into the
    // index (would bake unprojected upstream archive). Transcript paths use
    // message.* and stay open.
    if (isHostReady && !isHostReady()) return false;

    const data = payload.data ?? properties;
    const created = baseType === 'session.created' && typeof data.sessionID === 'string'
      && typeof payload.created === 'number' && typeof data.location?.directory === 'string'
      ? { ...data, id: data.sessionID, time: { created: payload.created, updated: payload.created } }
      : null;
    let session = withDirectory(extractSessionInfoFromPayload(payload) ?? created, directory);
    if (!session) return false;

    if (projectSession) {
      try {
        const projected = projectSession(session);
        // null/undefined from projector = Host unavailable — keep old index data.
        if (projected == null) return false;
        session = projected;
      } catch (error) {
        console.warn('[session-index] projectSession failed; keeping prior index rows:', error?.message ?? error);
        return false;
      }
    }
    return service.upsertAndReportChange(session, observedAt, { preserveActivity: true });
  }

  if (baseType === 'session.deleted') {
    const sessionID = typeof properties.sessionID === 'string'
      ? properties.sessionID
      : typeof properties.info?.id === 'string'
        ? properties.info.id
        : typeof payload.data?.sessionID === 'string'
          ? payload.data.sessionID
          : typeof payload.data?.info?.id === 'string'
            ? payload.data.info.id
            : '';
    if (!sessionID) return false;
    const removed = service.remove(sessionID);
    if (onSessionDeleted) {
      try {
        const result = onSessionDeleted(sessionID);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => {
            console.warn('[session-index] onSessionDeleted failed (retryable):', error?.message ?? error);
          });
        }
      } catch (error) {
        console.warn('[session-index] onSessionDeleted failed (retryable):', error?.message ?? error);
      }
    }
    return removed;
  }

  if (baseType === 'message.updated' || baseType === 'session.inbox.enqueued') {
    const data = payload.data ?? properties;
    const info = properties.info && typeof properties.info === 'object'
      ? properties.info
      : (payload.data?.info && typeof payload.data.info === 'object' ? payload.data.info : {});
    const inbox = baseType === 'session.inbox.enqueued';
    if (inbox ? data.item?.type !== 'user' : info.role !== 'user') return false;
    const sessionID = inbox ? data.sessionID : info.sessionID;
    if (typeof sessionID !== 'string' || !sessionID) return false;
    const timestamp = inbox ? data.item.time?.created ?? payload.created : info.time?.created;
    const createdAt = Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
    if (typeof options.onUserActivity === 'function') {
      const messageID = inbox ? data.inboxID : info.id;
      if (createdAt === null || typeof messageID !== 'string' || !messageID) return false;
      return options.onUserActivity({
        sessionID, directory: directory && directory !== 'global' ? directory : payload.location?.directory ?? '',
        createdAt,
      });
    }
    const activityAt = createdAt ?? observedAt;
    const atomicUserActivity = createdAt !== null && typeof service.touchUserActivity === 'function';
    const activityChanged = atomicUserActivity
      ? service.touchUserActivity(sessionID, createdAt)
      : service.touchActivity(sessionID, activityAt);
    const legacySettleChanged = !atomicUserActivity && createdAt !== null && service.clearSettleOverride?.(sessionID);
    if (!activityChanged && onUnindexedUserActivity && !service.findBySessionId?.(sessionID)) onUnindexedUserActivity(sessionID, directory, activityAt);
    return activityChanged || Boolean(legacySettleChanged);
  }

  if (baseType.startsWith('session.execution.') || baseType === 'session.retry.scheduled') {
    const update = extractSessionStatusUpdate({ ...payload, type: baseType });
    if (!update) return false;
    const at = typeof payload.created === 'number' ? payload.created : observedAt;
    const activityChanged = baseType === 'session.execution.succeeded'
      ? service.touchActivity(update.sessionId, at) : false;
    const statusChanged = service.updateStatus(update.sessionId, update.type, at);
    return activityChanged || statusChanged;
  }

  if (baseType === 'session.status') {
    const sessionID = typeof properties.sessionID === 'string'
      ? properties.sessionID
      : (typeof payload.data?.sessionID === 'string' ? payload.data.sessionID : '');
    const status = typeof properties.status?.type === 'string'
      ? properties.status.type
      : typeof properties.info?.type === 'string'
        ? properties.info.type
        : (typeof payload.data?.status?.type === 'string' ? payload.data.status.type : '');
    return sessionID && status ? service.updateStatus(sessionID, status, observedAt) : false;
  }

  if (baseType === 'session.idle') {
    const sessionID = typeof properties.sessionID === 'string'
      ? properties.sessionID
      : (typeof payload.data?.sessionID === 'string' ? payload.data.sessionID : '');
    if (!sessionID) return false;
    const activityChanged = service.touchActivity(sessionID, observedAt);
    const statusChanged = service.updateStatus(sessionID, 'idle', observedAt);
    return activityChanged || statusChanged;
  }

  if (baseType === 'session.error') {
    const sessionID = typeof properties.sessionID === 'string'
      ? properties.sessionID
      : (typeof payload.data?.sessionID === 'string' ? payload.data.sessionID : '');
    return sessionID ? service.updateStatus(sessionID, 'idle', observedAt) : false;
  }

  // Unknown lifecycle variants with version suffixes already normalized above.
  if (isSessionLifecycleEventType(payload.type)) return false;

  return false;
};
