import type { ScopedReferenceDocument } from './composer-references';
import type { RemoteRuntimeTarget } from './runtime-scope';

export type Row = Record<string, unknown>;
export const record = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
export const text = (value: unknown): string => typeof value === 'string' ? value : '';
export const errMsg = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
/** Boundary parser: a non-object payload is a protocol failure, not an empty record. */
export const strictRecord = (value: unknown, message: string): Row => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message); return value as Row; };
export const list = (value: unknown): Row[] => Array.isArray(value) ? value.map(record) : [];
export const unwrap = (value: unknown): unknown => record(value).data ?? value;
export const nameOf = (path: string): string => path.replace(/\/$/, '').split('/').pop() || path;
export const id = (): string => `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;

export type Connection = { id: string; label: string; url: string; lastUsedAt: number; transport?: 'direct' | 'relay' | 'ssh'; sshHostId?: string; authorizationID?: string; transportID?: string };
export type Project = { id: string; name: string; path: string; paths?: string[]; label?: string; icon?: string; color?: string; iconImage?: { updatedAt: number }; addedAt?: number; lastOpenedAt?: number };
export type Session = { id: string; title: string; directory: string; updated: number; created?: number; settledAt?: number; archivedAt?: number; parentID?: string; projectID?: string; model?: { providerID: string; id: string; variant?: string }; metadata?: Row };
/** A remote project a new session drafts into; kept here so pure model consumers never load the remote catalog's runtime graph. */
export type RemoteProjectDraftTarget = Readonly<{ remote: RemoteRuntimeTarget; project: Project; directory: string; hostLabel: string; folderId?: string; hubProjectId?: string }>;
export type ChatTarget = { id: string; title: string; directory: string } & ({ kind: 'session'; remote?: RemoteRuntimeTarget; remoteProject?: RemoteProjectDraftTarget } | { kind: 'assistant'; remote?: never; remoteProject?: never });
export type Message = { id: string; role: string; text: string; reasoning: string; tools: Row[]; cards: Row[]; files: Row[]; error: string; ordinal?: number; content?: Row[]; projectionInfo?: Row; modelID?: string; providerID?: string; modelName?: string; variant?: string; agent?: string; finish?: string; time?: { created?: number; streamed?: number; completed?: number }; tokens?: { output?: number; reasoning?: number }; contextRaw?: Row; contextOrigin?: 'projection' | 'stream'; contextLive?: boolean; contextContent?: readonly Row[] };
export type MessagePage = { messages: Message[]; cursor: string | null; complete: boolean; generation?: number; revision?: number };
export type FormAnswer = Record<string, string | number | boolean | string[]>;
/** Missing kind is the persisted v1 session form. Never infer contact from URI. */
export type SessionAttachment = { kind?: 'session'; uri: string; name: string; mime: string };
export type ContactAttachmentDescriptor = { type: 'file'; attachmentID: string; sha256: string; size: number; mime: string; filename?: string; generation?: number };
export type ContactAttachment = ContactAttachmentDescriptor & { kind: 'contact'; hostID: string; assistantID: string; name: string; uri?: never };
export type Attachment = SessionAttachment | ContactAttachment;
export type CompiledFile = { kind?: 'session'; uri: string; name?: string; referenceOnly?: boolean; sourceUri?: string } | ContactAttachment;
export type SlashCommand = { name: string; text: string };
export type CompiledSubmission = { text: string; files?: CompiledFile[]; agents?: Array<{ name: string }>; skills?: Array<{ id: string }>; metadata?: Row };
export type Submission = { id: string; text: string; files: Attachment[]; delivery: 'queue' | 'steer'; uncertain: boolean; command?: SlashCommand; inputMode?: 'normal' | 'shell'; compiled?: CompiledSubmission; preparedText?: string; references?: ScopedReferenceDocument; quotes?: readonly string[] };
export type QueueEdit = { id: string; text: string; files: Attachment[]; references?: ScopedReferenceDocument['references'] };
export type RuntimeEvent = { key: 'global' | 'chat'; type: string; body: Row; directory: string; id?: string; created?: number; sequence?: number };

// Delegation is a prompt directive. It needs prompt admission, attachments and a stable input ID.
export const slashCommand = (value: string): SlashCommand | undefined => { const m = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(value.trim()); return m && m[1] !== 'delegate' ? { name: m[1]!, text: m[2] ?? '' } : undefined; };

const terminalPrefix = 'yuri-cli-';
export function terminalName(providerID?: string) {
  return providerID?.startsWith(terminalPrefix) ? providerID.slice(terminalPrefix.length) : undefined;
}
export function terminalModelLabel(providerID?: string, id?: string, label?: string) {
  const terminal = terminalName(providerID);
  const name = terminal && (label || terminal);
  return name && id && id !== '__default__' ? `${name} · ${id}` : name;
}
/** The adjacent Agent button already identifies the terminal. Keep its full label for accessibility. */
export function composerModelLabel(label: string | undefined) {
  return label?.replace(/^.+? · /, '');
}
export function sessionCreationSelection(selection: { agent?: string; model?: Session['model'] }) {
  const model = selection.model;
  return model && terminalName(model.providerID) ? { model: { providerID: model.providerID, id: model.id } } : selection;
}

const finiteNonNeg = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const safeNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const firstText = (...values: unknown[]): string => values.find((v): v is string => typeof v === 'string' && v.length > 0) ?? '';
function joinPartsByType(content: readonly Row[], kind: 'text' | 'reasoning', separator: string): string {
  if (content.length === 1 && content[0]!.type === kind) return text(content[0]!.text);
  let result = '';
  let seen = 0;
  for (let i = 0; i < content.length; i++) {
    const part = content[i]!;
    if (part.type !== kind) continue;
    const value = text(part.text);
    if (seen === 0) result = value;
    else result += separator + value;
    seen++;
  }
  return result;
}
function collectTools(content: readonly Row[]): Row[] {
  const result: Row[] = [];
  for (let i = 0; i < content.length; i++) {
    const part = content[i]!;
    if (part.type === 'tool') result.push(part);
  }
  return result;
}
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) if (!deepEqual(left[i], right[i])) return false;
    return true;
  }
  if (Array.isArray(right)) return false;
  const a = left as Row, b = right as Row;
  const keysA = Object.keys(a), keysB = Object.keys(b);
  let countA = 0, countB = 0;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (a[key] === undefined) continue;
    countA++;
    if (!deepEqual(a[key], b[key])) return false;
  }
  for (let i = 0; i < keysB.length; i++) {
    if (b[keysB[i]!] !== undefined) countB++;
  }
  return countA === countB;
}
function partsEqual(a: Row, b: Row): boolean {
  if (a === b) return true;
  if (a.type !== b.type || a.id !== b.id || a.name !== b.name || a.text !== b.text || a.callID !== b.callID || a.tool !== b.tool) return false;
  const sa = a.state && typeof a.state === 'object' && !Array.isArray(a.state) ? a.state as Row : undefined;
  const sb = b.state && typeof b.state === 'object' && !Array.isArray(b.state) ? b.state as Row : undefined;
  if (sa !== sb) {
    if (!sa || !sb) return false;
    if (sa.status !== sb.status || sa.title !== sb.title || sa.output !== sb.output || sa.error !== sb.error) return false;
    if (typeof sa.input === 'string' && typeof sb.input === 'string' && sa.input !== sb.input) return false;
    const ta = sa.time && typeof sa.time === 'object' && !Array.isArray(sa.time) ? sa.time as Row : undefined;
    const tb = sb.time && typeof sb.time === 'object' && !Array.isArray(sb.time) ? sb.time as Row : undefined;
    if (ta !== tb && (!ta || !tb || ta.start !== tb.start || ta.end !== tb.end)) return false;
  }
  return deepEqual(a, b);
}
const pickFinite = <K extends string>(src: Row, keys: readonly K[]) => Object.fromEntries(keys.filter(k => finiteNonNeg(src[k])).map(k => [k, src[k] as number])) as Partial<Record<K, number>>;
const nonEmptyStrings = <T extends Record<string, string>>(obj: T) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v)) as Partial<T>;
const IGNORED_TYPES = new Set(['system', 'idle', 'model-switched', 'agent-selected', 'agent-switched', 'location-switched']);
const USER_TYPES = new Set(['user', 'peer', 'shell', 'synthetic']);
const BUSY_TRUE = new Set(['session.execution.started', 'session.step.started', 'session.retry.scheduled', 'yuri:contact-turn-start']);
const BUSY_FALSE = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.idle', 'session.error', 'yuri:contact-turn-end']);

export type ProjectSortOrder = 'manual' | 'a-z' | 'z-a' | 'date-added' | 'recent';

export function projectOrderFrom(settings: unknown): {
  layoutOrder: readonly string[] | undefined;
  sortOrder: ProjectSortOrder | undefined;
} {
  const raw = record(unwrap(settings));
  const layout = record(raw.hubProjectLayout);
  const rawOrder = Array.isArray(layout.order)
    ? layout.order.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const sortRaw = raw.projectSortOrder;
  const sortOrder: ProjectSortOrder | undefined =
    sortRaw === 'manual' || sortRaw === 'a-z' || sortRaw === 'z-a' || sortRaw === 'date-added' || sortRaw === 'recent'
      ? sortRaw
      : undefined;
  return {
    layoutOrder: rawOrder.length > 0 ? [...new Set(rawOrder)] : undefined,
    sortOrder,
  };
}

export const projectsFrom = (settings: unknown): Project[] => list(record(unwrap(settings)).projects).map(p => {
  const img = record(p.iconImage), updatedAt = typeof img.updatedAt === 'number' ? Math.round(img.updatedAt) : 0;
  const hasImage = (img.source === 'auto' || img.source === 'custom') && !!text(img.mime).trim() && Number.isSafeInteger(updatedAt) && updatedAt > 0;
  return {
    id: text(p.id), path: text(p.path), name: text(p.label) || text(p.name) || nameOf(text(p.path)),
    ...nonEmptyStrings({ label: text(p.label).trim(), icon: text(p.icon), color: text(p.color) }),
    ...(Array.isArray(p.paths) ? { paths: p.paths.filter((x): x is string => typeof x === 'string' && Boolean(x)) } : {}),
    ...(hasImage ? { iconImage: { updatedAt } } : {}), ...(typeof p.addedAt === 'number' ? { addedAt: p.addedAt } : {}), ...(typeof p.lastOpenedAt === 'number' ? { lastOpenedAt: p.lastOpenedAt } : {}),
  };
}).filter(p => p.id && p.path);

export function sessionActivityAt(session: Pick<Session, 'updated' | 'created' | 'metadata'>): number {
  const activity = record(record(record(session.metadata).yuri).titleRefresh).activityUpdatedAt;
  if (typeof activity === 'number' && Number.isFinite(activity) && activity > 0) return activity;
  if (typeof session.updated === 'number' && Number.isFinite(session.updated) && session.updated > 0) return session.updated;
  if (typeof session.created === 'number' && Number.isFinite(session.created) && session.created > 0) return session.created;
  return 0;
}

export function sessionsFrom(snapshot: unknown): Session[] {
  const v = record(snapshot);
  if (v.available !== true || !Array.isArray(v.directories)) throw new Error('Session index unavailable');
  return list(v.directories).flatMap(d => list(d.sessions).map(s => {
    const time = record(s.time);
    const created = typeof time.created === 'number' && Number.isFinite(time.created) && time.created > 0 ? time.created : undefined;
    const settledAt = typeof time.settled === 'number' && Number.isFinite(time.settled) && time.settled > 0 ? time.settled : undefined;
    const archivedAt = typeof time.archived === 'number' && Number.isFinite(time.archived) && time.archived > 0 ? time.archived : undefined;
    const rawModel = record(s.model);
    const modelProviderID = text(rawModel.providerID).trim();
    const modelID = (text(rawModel.id) || text(rawModel.modelID)).trim();
    const modelVariant = text(rawModel.variant).trim();
    const model = modelProviderID && modelID
      ? { providerID: modelProviderID, id: modelID, ...(modelVariant ? { variant: modelVariant } : {}) }
      : undefined;
    return {
      id: text(s.id), title: text(s.title), directory: text(d.directory), updated: Number(time.updated) || 0,
      ...(created !== undefined ? { created } : {}),
      ...(settledAt !== undefined ? { settledAt } : {}),
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      parentID: text(s.parentID) || undefined, ...(text(s.projectID) ? { projectID: text(s.projectID) } : {}), ...(model ? { model } : {}), ...(s.metadata ? { metadata: record(s.metadata) } : {}),
    };
  })).filter(s => !s.parentID).sort((a, b) => b.updated - a.updated);
}

export function messageFrom(raw: Row): Message | null {
  const contextRaw = raw;
  if (raw.info && typeof raw.info === 'object' && Array.isArray(raw.parts)) raw = { ...record(raw.info), parts: raw.parts };
  const type = firstText(raw.type, raw.role);
  if (IGNORED_TYPES.has(type)) return null;
  const ordinals = { text: 0, reasoning: 0 };
  const content = list(Array.isArray(raw.parts) ? raw.parts : raw.content).map(p => p.type === 'text' || p.type === 'reasoning' ? { ...p, ordinal: ordinals[p.type]++ } : p);
  const texts = content.filter(p => p.type === 'text').map(p => text(p.text));
  const model = record(raw.model), meta = record(raw.metadata), identity = Object.keys(model).length ? model : type === 'user' ? record(meta.model) : {};
  return {
    contextRaw, contextOrigin: 'projection', contextContent: content, content, id: firstText(raw.id, raw.messageID),
    role: USER_TYPES.has(type) ? 'user' : type === 'compaction' ? 'compaction' : 'assistant',
    projectionInfo: {
      nativeType: text(raw.nativeType) || type, clientRole: raw.clientRole, sessionID: raw.sessionID, parentID: raw.parentID,
      mode: raw.mode, description: raw.description, error: raw.error, summary: raw.summary, snapshot: raw.snapshot,
      ...(type === 'synthetic' ? { metadata: raw.metadata } : {}),
      ...(type === 'shell' ? { shellID: raw.shellID, command: raw.command, output: raw.output, status: raw.status, exit: raw.exit } : {}),
    },
    text: text(raw.text) || texts.join('\n\n') || (type === 'synthetic' ? text(raw.description) : type === 'shell' ? [text(raw.command), text(record(raw.output).output)].filter(Boolean).join('\n') : ''),
    reasoning: joinPartsByType(content, 'reasoning', '\n'), tools: collectTools(content),
    cards: type === 'compaction' ? [raw] : content.filter(p => p.type === 'card' || p.type === 'compaction'),
    files: [...content.filter(p => p.type === 'file'), ...list(raw.files)],
    ...nonEmptyStrings({
      modelID: firstText(identity.id, identity.modelID, raw.modelID), providerID: firstText(identity.providerID, raw.providerID),
      modelName: firstText(identity.name, raw.modelName), variant: firstText(identity.variant, raw.variant, type === 'user' ? meta.variant : ''),
      agent: firstText(raw.agent, type === 'user' ? meta.agent : ''), finish: firstText(raw.finish, raw.rawFinish),
    }),
    time: pickFinite(record(raw.time), ['created', 'streamed', 'completed']), tokens: pickFinite(record(raw.tokens), ['output', 'reasoning']),
    ...(typeof raw.ordinal === 'number' ? { ordinal: raw.ordinal } : {}),
    error: text(record(raw.error).message) || (raw.status === 'error' ? texts.join('\n') : ''),
  };
}

export function messagesFrom(payload: unknown, contact: boolean, limit = contact ? 30 : 20): MessagePage {
  const body = record(payload), rows = contact ? body.messages : body.data;
  if (!Array.isArray(rows)) throw new Error('Invalid message page');
  const generation = contact && safeNonNegInt(body.generation) ? body.generation : undefined, messages: Message[] = [];
  let leadingIdle: Row | undefined;
  const stamp = (parts: unknown) => list(parts).map(p => p.type === 'file' && typeof p.attachmentID === 'string' && p.generation === undefined ? { ...p, generation } : p);
  for (const row of contact ? list(rows) : list(rows).reverse()) {
    if (!contact && (row.type === 'idle' || row.role === 'idle' || row.clientRole === 'idle')) {
      const marker = { id: text(row.id) || undefined, outcome: row.outcome === 'failed' || row.outcome === 'interrupted' ? row.outcome : 'succeeded' }, prev = messages.at(-1);
      if (prev) prev.projectionInfo = { ...prev.projectionInfo, turnIdle: marker }; else leadingIdle = marker;
      continue;
    }
    const stamped = generation === undefined ? row : { ...row, ...Object.fromEntries((['parts', 'content', 'files'] as const).filter(k => Array.isArray(row[k])).map(k => [k, stamp(row[k])])) };
    const message = messageFrom(stamped);
    if (!message?.id) continue;
    if (leadingIdle) { message.projectionInfo = { ...message.projectionInfo, precededByTurnIdle: leadingIdle }; leadingIdle = undefined; }
    messages.push(message);
  }
  if (contact) messages.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cursor = contact ? text(body.nextCursor) || null : firstText(record(body.cursor).next, body.cursor) || null;
  const complete = contact ? body.complete === true || !cursor : !cursor || rows.length < limit;
  return { messages, cursor: complete ? null : cursor, complete, generation: typeof body.generation === 'number' ? body.generation : undefined, revision: typeof body.revision === 'number' ? body.revision : undefined };
}

/** Failed/malformed authority is never an empty successful list. */
export const rowsFrom = (payload: unknown): Row[] => { const r = unwrap(payload); if (!Array.isArray(r)) throw new Error('Expected authoritative list'); return list(r); };
export const inboxFrom = (payload: unknown): Row[] => rowsFrom(payload).filter(i => !i.type || i.type === 'user').map(i => {
  if (!text(i.id) || !text(i.sessionID)) throw new Error('Invalid inbox item');
  return { ...i, payload: { ...record(i.payload), text: text(record(i.payload).text) || text(i.text) } };
});
export function activeFrom(payload: unknown, sessionID: string): boolean {
  const v = unwrap(payload);
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.values(v).some(i => record(i).type !== 'running')) throw new Error('Invalid active membership');
  return Object.prototype.hasOwnProperty.call(v, sessionID);
}
/** Swift sends the SSE data string, not an already-decoded OpenCode event. */
export function runtimeEventDataFrom(key: RuntimeEvent['key'], data: string): RuntimeEvent | null {
  try { const env = record(JSON.parse(data)); return eventFrom(key, env.payload ? record(env.payload) : env, text(env.directory)); } catch { return null; }
}
export function runtimeEventFrom(payload: unknown): RuntimeEvent | null {
  const n = record(payload);
  if (n.key !== 'global' && n.key !== 'chat') return null;
  if (n.type === 'reconnected') return { key: n.key, type: 'reconnected', body: {}, directory: '' };
  if (typeof n.data !== 'string') return null;
  return runtimeEventDataFrom(n.key, n.data);
}
function eventFrom(key: RuntimeEvent['key'], event: Row, directory: string): RuntimeEvent | null {
  const durable = record(event.durable);
  if (text(durable.kind ?? durable.type ?? durable.source).toLowerCase() === 'sync' || durable.sync === true || text(durable.aggregateID).startsWith('sync:') || !text(event.type)) return null;
  const body = event.data && typeof event.data === 'object' ? record(event.data) : event.properties ? record(event.properties) : event;
  return { key, type: text(event.type).replace(/\.\d+$/, ''), body, directory: directory || firstText(body.directory, record(event.location).directory, record(event.location).path), id: text(event.id) || undefined, created: typeof event.created === 'number' ? event.created : undefined, ...(safeNonNegInt(durable.seq) ? { sequence: durable.seq } : {}) };
}
export function sessionWorkLifecycleEvent(event: RuntimeEvent): RuntimeEvent {
  if (event.key !== 'global' || event.type !== 'yuri:session-work') return event;
  const { created, sequence } = event.body;
  return { ...event, type: text(event.body.type), directory: text(event.body.directory), body: record(event.body.properties), created: typeof created === 'number' ? created : undefined, sequence: safeNonNegInt(sequence) ? sequence : undefined };
}
/** A terminal still owns the clock after its run timestamp has been cleared. */
export function createSessionStatusEventFence() {
  const ordering = new Map<string, { created?: number; sequence?: number }>();
  return (id: string, event: RuntimeEvent) => {
    const { sequence } = event, created = typeof event.created === 'number' && Number.isFinite(event.created) && event.created > 0 ? event.created : undefined;
    if (sequence === undefined && created === undefined) return true;
    const prev = ordering.get(id);
    if (sequence !== undefined && prev?.sequence !== undefined && sequence <= prev.sequence || sequence === undefined && created !== undefined && prev?.created !== undefined && created < prev.created) return false;
    ordering.set(id, { sequence: sequence ?? prev?.sequence, created: created ?? prev?.created });
    return true;
  };
}
export const remoteChatEventFrom = (payload: Row, directory: string | undefined, target: ChatTarget) => {
  if (!target.remote || directory !== target.directory) return null;
  const event = eventFrom('chat', payload, directory);
  return event && (sessionTitleUpdate(event)?.id || eventSessionID(event)) === target.id ? event : null;
};
export const eventSessionID = (event: RuntimeEvent): string => firstText(event.body.sessionID, event.body.sessionId, record(event.body.info).sessionID, record(event.body.part).sessionID);
export function sessionTitleUpdate(event: RuntimeEvent) {
  if (event.type === 'session.renamed') return { id: eventSessionID(event), title: event.body.title, timestamp: event.created };
  if (event.type !== 'session.updated') return;
  const info = record(event.body.info), id = text(info.id), time = record(info.time);
  return id && typeof info.title === 'string' ? { id, title: info.title, timestamp: time.updated ?? time.created } : undefined;
}
export function eventBusy(event: RuntimeEvent): boolean | undefined {
  if (BUSY_TRUE.has(event.type)) return true;
  if (BUSY_FALSE.has(event.type)) return false;
  if (event.type === 'session.execution.interrupted') return event.body.reason === 'shutdown';
  if (event.type !== 'session.status' && event.type !== 'yuri:session-status') return undefined;
  const s = firstText(record(event.body.status).type, event.body.status, record(event.body.info).type);
  return s === 'busy' || s === 'running' || s === 'retry' ? true : s === 'idle' ? false : undefined;
}
export const isSessionContentEvent = (event: RuntimeEvent): boolean => /^session\.(text|reasoning|tool|step)\./.test(event.type);

/** Native content ordinals are per kind; array order, never IDs, owns display order. */
export function applySessionContent(previous: Message | undefined, event: RuntimeEvent): Message | undefined {
  const { body, type, created: clock } = event, messageID = text(body.assistantMessageID);
  if (!messageID || !isSessionContentEvent(event)) return previous;
  const message: Message = previous ?? { id: messageID, role: 'assistant', text: '', reasoning: '', tools: [], cards: [], files: [], error: '', content: [], contextRaw: { id: messageID, type: 'assistant' }, contextOrigin: 'stream' };
  if (type.startsWith('session.step.')) {
    if (type !== 'session.step.failed') return message;
    const stepError = record(body.error), error = text(stepError.message) || text(body.error), projectionError = Object.keys(stepError).length ? stepError : undefined;
    return error === message.error && JSON.stringify(projectionError) === JSON.stringify(message.projectionInfo?.error) ? message : { ...message, error, projectionInfo: { ...message.projectionInfo, error: projectionError }, contextLive: true };
  }
  const parts = message.content ?? [...(message.text ? [{ type: 'text', ordinal: 0, text: message.text }] : []), ...(message.reasoning ? [{ type: 'reasoning', ordinal: 0, text: message.reasoning }] : []), ...message.tools];
  const kind = type.startsWith('session.text.') ? 'text' : type.startsWith('session.reasoning.') ? 'reasoning' : 'tool';
  let index: number, next: Row;
  if (kind !== 'tool') {
    const ordinal = typeof body.ordinal === 'number' ? body.ordinal : 0, ended = type.endsWith('.ended');
    index = parts.findIndex(p => p.type === kind && p.ordinal === ordinal);
    const part = parts[index] ?? { type: kind, ordinal, text: '' };
    // Repeated starts do not erase materialized or already streamed content.
    if (type.endsWith('.started') && index >= 0) return message;
    const value = type.endsWith('.delta') ? text(part.text) + text(body.delta) : ended ? text(body.text) : text(part.text);
    if (index >= 0 && value === part.text && (!ended || part.streamEnded === true)) return message;
    next = { ...part, text: value, ...(ended ? { streamEnded: true } : {}) };
  } else {
    const toolID = text(body.id); if (!toolID) return previous;
    index = parts.findIndex(p => p.type === 'tool' && (p.id === toolID || p.callID === toolID));
    const incomingName = text(body.name), part = parts[index] ?? { type: 'tool', id: toolID, name: incomingName, state: { status: 'pending', input: '' } };
    const state = record(part.state), time = record(state.time), streamingInput = state.status === 'pending' || state.status === 'streaming';
    const patch: Row | null | undefined =
      type === 'session.tool.input.started' ? (index >= 0 && (text(part.name) || text(part.tool) || !incomingName) ? null : {})
      : type === 'session.tool.input.delta' ? (streamingInput ? { input: text(state.input) + text(body.delta) } : null)
      : type === 'session.tool.input.ended' ? (streamingInput ? { input: text(body.text) } : null)
      : type === 'session.tool.called' ? (state.status === 'completed' || state.status === 'error' ? null : { status: 'running', input: body.input ?? state.input, ...(clock === undefined ? {} : { time: { ...time, start: clock } }) })
      : type === 'session.tool.progress' ? { metadata: record(body.metadata) }
      : type === 'session.tool.success' || type === 'session.tool.failed'
        ? { status: type.endsWith('.success') ? 'completed' : 'error', output: joinPartsByType(list(body.content), 'text', '\n'), metadata: body.metadata ?? state.metadata, ...(type.endsWith('.failed') ? { error: text(record(body.error).message) || text(body.error) } : {}), ...(clock === undefined ? {} : { time: { ...time, end: clock } }) }
      : undefined;
    if (patch === undefined) return previous;
    if (patch === null) return message;
    next = { ...part, ...(incomingName ? { name: incomingName } : {}), state: { ...state, ...patch } };
    if (index >= 0 && partsEqual(next, part)) return message;
  }
  const content = [...parts]; if (index < 0) content.push(next); else content[index] = next;
  return { ...message, content, contextLive: true, text: kind === 'text' ? joinPartsByType(content, 'text', '\n\n') : message.text, reasoning: kind === 'reasoning' ? joinPartsByType(content, 'reasoning', '\n') : message.reasoning, tools: kind === 'tool' ? collectTools(content) : message.tools };
}
export function mergeMessages(previous: Message[], incoming: Message[], older = false): Message[] {
  const replacements = new Map(incoming.map(m => [m.id, m])), known = new Set(previous.map(m => m.id));
  const added = incoming.filter(m => !known.has(m.id));
  const stable = previous.map(m => { const next = replacements.get(m.id); return next && JSON.stringify(next) !== JSON.stringify(m) ? next : m; });
  return older ? [...added, ...stable] : [...stable, ...added];
}
