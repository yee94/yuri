/**
 * Outbound-only projections, layered on core `projectEventForOutbound`.
 * Every function clones what it changes; hub and replay objects are never mutated.
 */
import { projectEventForOutbound } from '../../core/event-bus.ts';
import type { CanonicalEvent } from '../../core/types.ts';

type Bag = Record<string, unknown>;

const isObject = (value: unknown): value is Bag => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const baseType = (type: string) => type.replace(/\.\d+$/, '');
const text = (value: unknown) => (typeof value === 'string' ? value : '');

const REASONING_DELTA_FIELDS = new Set(['reasoning', 'reasoning_content', 'reasoning_details']);
const PART_TYPE_CACHE_LIMIT = 8192;

const withoutReasoningParts = (parts: unknown[]) => parts.filter((part) => !(isObject(part) && part.type === 'reasoning'));

const partKey = (messageID: string, partID: string) => `${messageID}\0${partID}`;

export interface PartTypeRegistry {
  readonly observe: (event: CanonicalEvent) => void;
  readonly lookup: (messageID: string, partID: string) => string | undefined;
}

/**
 * Hub-wide part types, fed from every live event before fan-out. A stream that connects
 * mid-part without replay still recognises a text part and keeps its deltas.
 */
export function createPartTypeRegistry(): PartTypeRegistry {
  const partTypes = new Map<string, string>();
  return {
    observe: (event) => {
      const type = baseType(event.type);
      const body = event.properties;
      if (type === 'message.part.updated') {
        const part = isObject(body.part) ? body.part : null;
        const messageID = part ? text(part.messageID) || text(body.messageID) : '';
        if (!part || !messageID || !text(part.id) || !text(part.type)) return;
        const k = partKey(messageID, text(part.id));
        if (!partTypes.has(k) && partTypes.size >= PART_TYPE_CACHE_LIMIT) partTypes.delete(partTypes.keys().next().value!);
        partTypes.set(k, text(part.type));
      } else if (type === 'message.part.removed') {
        partTypes.delete(partKey(text(body.messageID), text(body.partID)));
      }
    },
    lookup: (messageID, partID) => partTypes.get(partKey(messageID, partID)),
  };
}

/** Stateful per connection: deltas of a part whose type was never seen (here or hub-wide) are withheld. */
export function createReasoningFilter(shared?: PartTypeRegistry) {
  const partTypes = new Map<string, string>();
  const key = partKey;

  return (event: CanonicalEvent): CanonicalEvent | null => {
    const type = baseType(event.type);
    const body = event.properties;
    if (type.startsWith('session.next.reasoning.') || type.startsWith('session.reasoning.')) return null;

    if (type === 'message.part.updated') {
      const part = isObject(body.part) ? body.part : null;
      if (!part) return event;
      const messageID = text(part.messageID) || text(body.messageID);
      if (messageID && text(part.id) && text(part.type)) {
        if (partTypes.size >= PART_TYPE_CACHE_LIMIT) partTypes.delete(partTypes.keys().next().value!);
        partTypes.set(key(messageID, text(part.id)), text(part.type));
      }
      return part.type === 'reasoning' ? null : event;
    }

    if (type === 'message.part.delta') {
      if (REASONING_DELTA_FIELDS.has(text(body.field))) return null;
      const messageID = text(body.messageID), partID = text(body.partID);
      const learned = partTypes.get(key(messageID, partID)) ?? shared?.lookup(messageID, partID);
      return learned === undefined || learned === 'reasoning' ? null : event;
    }

    if (type === 'message.part.removed') {
      partTypes.delete(key(text(body.messageID), text(body.partID)));
      return event;
    }

    if ((type === 'message.updated' || type === 'message.created') && Array.isArray(body.parts)) {
      const parts = withoutReasoningParts(body.parts);
      return parts.length === body.parts.length ? event : { ...event, properties: { ...body, parts } };
    }
    return event;
  };
}

const HEAVY_DIFF_KEYS = ['before', 'after', 'from', 'to', 'patch'];

const slimDiffs = (diffs: unknown[]): unknown[] => {
  let changed = false;
  const next = diffs.map((diff) => {
    if (!isObject(diff) || !HEAVY_DIFF_KEYS.some((name) => typeof diff[name] === 'string')) return diff;
    changed = true;
    return Object.fromEntries(['file', 'status', 'additions', 'deletions'].filter((k) => diff[k] !== undefined).map((k) => [k, diff[k]]));
  });
  return changed ? next : diffs;
};

const slimSummary = (owner: Bag): Bag => {
  const summary = owner.summary;
  if (!isObject(summary) || !('diffs' in summary)) return owner;
  const diffs = Array.isArray(summary.diffs) ? slimDiffs(summary.diffs) : [];
  return { ...owner, summary: { ...summary, diffs, diffCount: diffs.length, hasDiffs: diffs.length > 0 } };
};

/** L1: file lists and counts only; patch bodies never ride the event streams. */
export function summarizeDiffs(event: CanonicalEvent): CanonicalEvent {
  const type = baseType(event.type);
  const body = event.properties;
  if (type === 'session.diff' && Array.isArray(body.diff)) {
    const diff = slimDiffs(body.diff);
    return diff === body.diff ? event : { ...event, properties: { ...body, diff } };
  }
  if (!['message.updated', 'message.created', 'session.updated', 'session.created'].includes(type)) return event;
  let next = slimSummary(body);
  if (isObject(next.info)) {
    const info = slimSummary(next.info);
    if (info !== next.info) next = { ...next, info };
  }
  return next === body ? event : { ...event, properties: next };
}

export interface OutboundOptions {
  readonly includeReasoning: boolean;
  readonly targetFilter?: (hostId: string) => boolean;
}

export function createOutboundProjector(options: OutboundOptions, partTypes?: PartTypeRegistry): (event: CanonicalEvent) => CanonicalEvent | null {
  const reasoning = options.includeReasoning ? null : createReasoningFilter(partTypes);
  return (event) => {
    const filtered = reasoning ? reasoning(event) : event;
    if (!filtered) return null;
    const projected = projectEventForOutbound(filtered, options);
    return projected ? summarizeDiffs(projected) : null;
  };
}

const SESSION_WORK_EVENTS = new Set([
  'session.created', 'session.updated', 'session.moved', 'session.status', 'session.idle', 'session.error',
  'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
  'session.step.started', 'session.retry.scheduled', 'session.inbox.enqueued', 'session.inbox.delivered', 'turn.completed',
  'shell.created', 'shell.exited', 'shell.deleted', 'location.shutdown', 'server.instance.disposed',
]);

export function isSyncReplica(properties: Bag): boolean {
  const durable = isObject(properties.durable) ? properties.durable : null;
  if (!durable) return false;
  const kind = durable.kind ?? durable.type ?? durable.source;
  return text(kind).toLowerCase() === 'sync' || durable.sync === true || text(durable.aggregateID).startsWith('sync:');
}

export interface SessionWork {
  readonly type: string;
  readonly directory?: string;
  readonly properties: Bag;
  readonly created?: number;
  readonly sequence?: number;
}

/** Work lifecycle only: no message bodies, shell commands or tool output. */
export function projectSessionWork(rawType: string, data: Bag, eventDirectory?: string): SessionWork | null {
  const type = baseType(rawType);
  if (!SESSION_WORK_EVENTS.has(type) || isSyncReplica(data)) return null;
  const location = isObject(data.location) ? data.location : {};
  const directoryCandidates =
    type === 'session.moved'
      ? [location.directory, data.directory, eventDirectory]
      : [eventDirectory, location.directory, data.directory];
  const directory = directoryCandidates.find(
    (value): value is string => typeof value === 'string' && value !== '' && value !== 'global',
  );
  const info = isObject(data.info) ? data.info : null;
  let properties: Bag;
  if (type === 'session.created' || type === 'session.updated') {
    const session = info ?? (isObject(data.session) ? data.session : data);
    properties = {
      info: { id: session.id ?? session.sessionID, parentID: session.parentID, title: session.title, directory: session.directory ?? directory },
    };
  } else if (type === 'session.moved') {
    properties = {
      sessionID: data.sessionID ?? data.sessionId ?? info?.sessionID ?? info?.id,
      ...(directory ? { location: { directory } } : {}),
      ...(typeof data.projectID === 'string' && data.projectID ? { projectID: data.projectID } : {}),
    };
  } else if (type === 'session.inbox.enqueued') {
    const item = isObject(data.item) ? data.item : null;
    if (item && item.type !== undefined && item.type !== 'user' && item.role !== 'user') return null;
    properties = {
      sessionID: data.sessionID ?? data.sessionId ?? info?.sessionID,
    };
  } else if (type === 'shell.created') {
    const metadata = isObject(info?.metadata) ? info.metadata : null;
    if (!info?.id || !metadata?.sessionID) return null;
    properties = {
      info: {
        id: info.id,
        status: info.status,
        metadata: { sessionID: metadata.sessionID, background: metadata.background },
        time: { started: isObject(info.time) ? info.time.started : undefined },
      },
    };
  } else if (type === 'shell.exited' || type === 'shell.deleted') {
    properties = { id: data.id };
  } else if (type === 'location.shutdown' || type === 'server.instance.disposed') {
    properties = { directory };
  } else {
    const status = (isObject(data.status) ? data.status.type : data.status) ?? info?.type;
    properties = {
      sessionID: data.sessionID ?? data.sessionId ?? info?.sessionID,
      ...(typeof status === 'string' ? { status } : {}),
      ...(data.reason === 'shutdown' ? { reason: 'shutdown' } : {}),
    };
  }
  const created = data.created;
  const sequence = isObject(data.durable) ? data.durable.seq : undefined;
  return {
    type,
    directory,
    properties,
    ...(typeof created === 'number' && created > 0 ? { created } : {}),
    ...(typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0 ? { sequence } : {}),
  };
}
