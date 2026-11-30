const SESSION_WORK_EVENTS = new Set([
  'session.created', 'session.updated', 'session.status', 'session.idle', 'session.error',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.step.started', 'session.retry.scheduled', 'session.inbox.delivered',
  'shell.created', 'shell.exited', 'shell.deleted', 'location.shutdown', 'server.instance.disposed',
]);

export function isOpenCodeSyncReplica(payload) {
  const durable = payload?.durable;
  const kind = durable?.kind ?? durable?.type ?? durable?.source;
  return (typeof kind === 'string' && kind.toLowerCase() === 'sync') || durable?.sync === true
    || (typeof durable?.aggregateID === 'string' && durable.aggregateID.startsWith('sync:'));
}

/** Product SSE carries work lifecycle, with no message bodies, shell commands or tool output. */
export function sessionWorkEvent(event) {
  const payload = event?.payload?.payload ?? event?.payload;
  const type = typeof payload?.type === 'string' ? payload.type.replace(/\.\d+$/, '') : '';
  if (!SESSION_WORK_EVENTS.has(type) || isOpenCodeSyncReplica(payload)) return null;
  const data = payload.data ?? payload.properties;
  if (!data || typeof data !== 'object') return null;
  const directory = [event.directory, payload.location?.directory, data.location?.directory, data.directory]
    .find(value => typeof value === 'string' && value && value !== 'global');
  let properties;
  if (type === 'session.created' || type === 'session.updated') {
    const info = data.info ?? data.session ?? data;
    properties = { info: { id: info.id ?? info.sessionID, parentID: info.parentID, title: info.title, directory: info.directory ?? directory } };
  } else if (type === 'shell.created') {
    const info = data.info;
    if (!info?.id || !info.metadata?.sessionID) return null;
    properties = { info: { id: info.id, status: info.status, metadata: { sessionID: info.metadata.sessionID, background: info.metadata.background }, time: { started: info.time?.started } } };
  } else if (type === 'shell.exited' || type === 'shell.deleted') {
    properties = { id: data.id };
  } else if (type === 'location.shutdown' || type === 'server.instance.disposed') {
    properties = { directory };
  } else {
    const status = data.status?.type ?? data.status ?? data.info?.type;
    properties = {
      sessionID: data.sessionID ?? data.sessionId ?? data.info?.sessionID,
      ...(typeof status === 'string' ? { status } : {}),
      ...(data.reason === 'shutdown' ? { reason: 'shutdown' } : {}),
    };
  }
  const created = payload.created, sequence = payload.durable?.seq;
  return { type, directory, properties,
    ...(Number.isFinite(created) && created > 0 ? { created } : {}),
    ...(Number.isSafeInteger(sequence) && sequence >= 0 ? { sequence } : {}),
  };
}
