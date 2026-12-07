import type { ScopedReferenceDocument } from './composer-references';
import type { RemoteRuntimeTarget } from './runtime';

export type Row = Record<string, unknown>;
export const record = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
export const text = (value: unknown): string => typeof value === 'string' ? value : '';
export const list = (value: unknown): Row[] => Array.isArray(value) ? value.map(record) : [];
export const unwrap = (value: unknown): unknown => record(value).data ?? value;
export const nameOf = (path: string): string => path.replace(/\/$/, '').split('/').pop() || path;
export const id = (): string => `msg_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;
export type Connection = { id: string; label: string; url: string; lastUsedAt: number; transport?: 'direct' | 'relay'; authorizationID?: string; transportID?: string };
export type Project = { id: string; name: string; path: string; paths?: string[]; label?: string; icon?: string; color?: string; iconImage?: { updatedAt: number }; addedAt?: number; lastOpenedAt?: number };
export type Session = { id: string; title: string; directory: string; updated: number; parentID?: string; projectID?: string; metadata?: Row };
type ChatTargetFields = { id: string; title: string; directory: string };
export type ChatTarget = ChatTargetFields & ({ kind: 'session'; remote?: RemoteRuntimeTarget; remoteProject?: import('./projects-remote-catalog').RemoteProjectDraftTarget } | { kind: 'assistant'; remote?: never; remoteProject?: never });
export type Message = { id: string; role: string; text: string; reasoning: string; tools: Row[]; cards: Row[]; files: Row[]; error: string; ordinal?: number; content?: Row[]; projectionInfo?: Row; modelID?: string; providerID?: string; modelName?: string; variant?: string; agent?: string; finish?: string; time?: { created?: number; streamed?: number; completed?: number }; tokens?: { output?: number; reasoning?: number }; contextRaw?: Row; contextOrigin?: 'projection' | 'stream'; contextLive?: boolean; contextContent?: readonly Row[] };
export type MessagePage = { messages: Message[]; cursor: string | null; complete: boolean; generation?: number; revision?: number };
export type FormAnswer = Record<string, string | number | boolean | string[]>;
/** Missing kind is the persisted v1 session form. Never infer contact from URI. */
export type SessionAttachment = { kind?: 'session'; uri: string; name: string; mime: string };
export type ContactAttachmentDescriptor = { type: 'file'; attachmentID: string; sha256: string; size: number; mime: string; filename?: string; generation?: number };
export type ContactAttachment = ContactAttachmentDescriptor & { kind: 'contact'; hostID: string; assistantID: string; name: string; uri?: never };
export type Attachment = SessionAttachment | ContactAttachment;
export type CompiledFile = { kind?: 'session'; uri: string; name?: string } | ContactAttachment;
export type SlashCommand = { name: string; text: string };
export type CompiledSubmission = {
  text: string;
  files?: CompiledFile[];
  agents?: Array<{ name: string }>;
  skills?: Array<{ id: string }>;
  metadata?: Row;
};
export type Submission = { id: string; text: string; files: Attachment[]; delivery: 'queue' | 'steer'; uncertain: boolean; command?: SlashCommand; inputMode?: 'normal' | 'shell'; compiled?: CompiledSubmission; preparedText?: string; references?: ScopedReferenceDocument; quotes?: readonly string[] };
export type QueueEdit = { id: string; text: string; files: Attachment[] };
export function slashCommand(value: string): SlashCommand | undefined {
  const match = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(value.trim());
  return match ? { name: match[1]!, text: match[2] ?? '' } : undefined;
}
export type RuntimeEvent = { key: 'global' | 'chat'; type: string; body: Row; directory: string; id?: string; created?: number; sequence?: number };

export function projectsFrom(settings: unknown): Project[] {
  return list(record(unwrap(settings)).projects).map(p => {
    const image = record(p.iconImage);
    const label = text(p.label).trim();
    const updatedAt = typeof image.updatedAt === 'number' ? Math.round(image.updatedAt) : 0;
    const hasImage = (image.source === 'auto' || image.source === 'custom') && !!text(image.mime).trim()
      && Number.isSafeInteger(updatedAt) && updatedAt > 0;
    return { id: text(p.id), path: text(p.path), name: text(p.label) || text(p.name) || nameOf(text(p.path)),
      ...(label ? { label } : {}),
      ...(Array.isArray(p.paths) ? { paths: p.paths.filter((path): path is string => typeof path === 'string' && Boolean(path)) } : {}),
      ...(text(p.icon) ? { icon: text(p.icon) } : {}),
      ...(text(p.color) ? { color: text(p.color) } : {}),
      ...(hasImage ? { iconImage: { updatedAt } } : {}),
      ...(typeof p.addedAt === 'number' ? { addedAt: p.addedAt } : {}),
      ...(typeof p.lastOpenedAt === 'number' ? { lastOpenedAt: p.lastOpenedAt } : {}),
    };
  }).filter(p => p.id && p.path);
}
export function sessionsFrom(snapshot: unknown): Session[] {
  const value = record(snapshot);
  if (value.available !== true || !Array.isArray(value.directories)) throw new Error('Session index unavailable');
  return list(value.directories).flatMap(d => list(d.sessions).map(s => ({
    id: text(s.id), title: text(s.title), directory: text(d.directory),
    updated: Number(record(s.time).updated) || 0, parentID: text(s.parentID) || undefined,
    ...(text(s.projectID) ? { projectID: text(s.projectID) } : {}),
    ...(s.metadata ? { metadata: record(s.metadata) } : {}),
  }))).filter(s => !s.parentID).sort((a, b) => b.updated - a.updated);
}
export function messageFrom(raw: Row): Message | null {
  const contextRaw = raw;
  if (raw.info && typeof raw.info === 'object' && Array.isArray(raw.parts)) raw = { ...record(raw.info), parts: raw.parts };
  const type = text(raw.type) || text(raw.role);
  if (['system', 'idle', 'model-switched', 'agent-selected', 'agent-switched', 'location-switched'].includes(type)) return null;
  const ordinals = { text: 0, reasoning: 0 };
  const content = (Array.isArray(raw.parts) ? list(raw.parts) : list(raw.content)).map(part => {
    if (part.type !== 'text' && part.type !== 'reasoning') return part;
    return { ...part, ordinal: ordinals[part.type]++ };
  });
  const texts = content.filter(p => p.type === 'text').map(p => text(p.text));
  const model = record(raw.model), metadata = record(raw.metadata), metadataModel = record(metadata.model);
  const identity = Object.keys(model).length ? model : type === 'user' ? metadataModel : {};
  const time = record(raw.time), tokens = record(raw.tokens);
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  return {
    contextRaw, contextOrigin: 'projection', contextContent: content,
    id: text(raw.id) || text(raw.messageID), role: ['user', 'peer', 'shell', 'synthetic'].includes(type) ? 'user' : type === 'compaction' ? 'compaction' : 'assistant',
    projectionInfo: {
      nativeType: text(raw.nativeType) || type, clientRole: raw.clientRole, sessionID: raw.sessionID, parentID: raw.parentID,
      mode: raw.mode, description: raw.description, error: raw.error, summary: raw.summary, snapshot: raw.snapshot,
      ...(type === 'synthetic' ? { metadata: raw.metadata } : {}),
      ...(type === 'shell' ? { command: raw.command, output: raw.output, status: raw.status, exit: raw.exit } : {}),
    },
    text: text(raw.text) || texts.join('\n\n') || (type === 'synthetic' ? text(raw.description) : type === 'shell' ? [text(raw.command), text(record(raw.output).output)].filter(Boolean).join('\n') : ''),
    reasoning: content.filter(p => p.type === 'reasoning').map(p => text(p.text)).join('\n'),
    tools: content.filter(p => p.type === 'tool'),
    cards: type === 'compaction' ? [raw] : content.filter(p => p.type === 'card' || p.type === 'compaction'),
    files: [...content.filter(p => p.type === 'file'), ...list(raw.files)],
    content,
    ...(text(identity.id) || text(identity.modelID) || text(raw.modelID) ? { modelID: text(identity.id) || text(identity.modelID) || text(raw.modelID) } : {}),
    ...(text(identity.providerID) || text(raw.providerID) ? { providerID: text(identity.providerID) || text(raw.providerID) } : {}),
    ...(text(identity.name) || text(raw.modelName) ? { modelName: text(identity.name) || text(raw.modelName) } : {}),
    ...(text(identity.variant) || text(raw.variant) || (type === 'user' && text(metadata.variant)) ? { variant: text(identity.variant) || text(raw.variant) || text(metadata.variant) } : {}),
    ...(text(raw.agent) || (type === 'user' && text(metadata.agent)) ? { agent: text(raw.agent) || text(metadata.agent) } : {}),
    ...(text(raw.finish) || text(raw.rawFinish) ? { finish: text(raw.finish) || text(raw.rawFinish) } : {}),
    time: { ...(finite(time.created) ? { created: time.created } : {}), ...(finite(time.streamed) ? { streamed: time.streamed } : {}), ...(finite(time.completed) ? { completed: time.completed } : {}) },
    tokens: { ...(finite(tokens.output) ? { output: tokens.output } : {}), ...(finite(tokens.reasoning) ? { reasoning: tokens.reasoning } : {}) },
    ...(typeof raw.ordinal === 'number' ? { ordinal: raw.ordinal } : {}),
    error: text(record(raw.error).message) || (raw.status === 'error' ? texts.join('\n') : ''),
  };
}
export function messagesFrom(payload: unknown, contact: boolean, limit = contact ? 30 : 20): MessagePage {
  const body = record(payload);
  const rows = contact ? body.messages : body.data;
  if (!Array.isArray(rows)) throw new Error('Invalid message page');
  const generation = contact && typeof body.generation === 'number' && Number.isSafeInteger(body.generation) && body.generation >= 0 ? body.generation : undefined;
  const messages: Message[] = [];
  let leadingIdle: Row | undefined;
  for (const row of contact ? list(rows) : list(rows).reverse()) {
    if (!contact && (row.type === 'idle' || row.role === 'idle' || row.clientRole === 'idle')) {
      const marker = { id: text(row.id) || undefined, outcome: row.outcome === 'failed' || row.outcome === 'interrupted' ? row.outcome : 'succeeded' };
      const previous = messages.at(-1);
      if (previous) previous.projectionInfo = { ...previous.projectionInfo, turnIdle: marker };
      else leadingIdle = marker;
      continue;
    }
    const stamp = (parts: unknown) => list(parts).map(part => part.type === 'file' && typeof part.attachmentID === 'string' && part.generation === undefined ? { ...part, generation } : part);
    const message = messageFrom(generation === undefined ? row : { ...row, ...(Array.isArray(row.parts) ? { parts: stamp(row.parts) } : {}), ...(Array.isArray(row.content) ? { content: stamp(row.content) } : {}), ...(Array.isArray(row.files) ? { files: stamp(row.files) } : {}) });
    if (!message?.id) continue;
    if (leadingIdle) {
      message.projectionInfo = { ...message.projectionInfo, precededByTurnIdle: leadingIdle };
      leadingIdle = undefined;
    }
    messages.push(message);
  }
  if (contact) messages.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const cursor = contact ? text(body.nextCursor) || null : text(record(body.cursor).next) || text(body.cursor) || null;
  const complete = contact ? body.complete === true || !cursor : !cursor || rows.length < limit;
  return { messages, cursor: complete ? null : cursor, complete, generation: typeof body.generation === 'number' ? body.generation : undefined, revision: typeof body.revision === 'number' ? body.revision : undefined };
}
/** Failed/malformed authority is never an empty successful list. */
export function rowsFrom(payload: unknown): Row[] {
  const rows = unwrap(payload);
  if (!Array.isArray(rows)) throw new Error('Expected authoritative list');
  return list(rows);
}
export function inboxFrom(payload: unknown): Row[] {
  return rowsFrom(payload).filter(item => !item.type || item.type === 'user').map(item => {
    if (!text(item.id) || !text(item.sessionID)) throw new Error('Invalid inbox item');
    return { ...item, payload: { ...record(item.payload), text: text(record(item.payload).text) || text(item.text) } };
  });
}
export function activeFrom(payload: unknown, sessionID: string): boolean {
  const value = unwrap(payload);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(item => record(item).type !== 'running')) throw new Error('Invalid active membership');
  return Object.prototype.hasOwnProperty.call(value, sessionID);
}
/** Swift sends the SSE data string, not an already-decoded OpenCode event. */
export function runtimeEventDataFrom(key: RuntimeEvent['key'], data: string): RuntimeEvent | null {
  try {
    const envelope = record(JSON.parse(data));
    return eventFrom(key, envelope.payload ? record(envelope.payload) : envelope, text(envelope.directory));
  } catch { return null; }
}
export function runtimeEventFrom(payload: unknown): RuntimeEvent | null {
  const native = record(payload);
  if (native.key !== 'global' && native.key !== 'chat') return null;
  if (native.type === 'reconnected') return { key: native.key, type: 'reconnected', body: {}, directory: '' };
  if (typeof native.data !== 'string') return null;
  return runtimeEventDataFrom(native.key, native.data);
}
function eventFrom(key: RuntimeEvent['key'], event: Row, directory: string): RuntimeEvent | null {
  const durable = record(event.durable);
  if (text(durable.kind ?? durable.type ?? durable.source).toLowerCase() === 'sync' || durable.sync === true || text(durable.aggregateID).startsWith('sync:')) return null;
  const body = event.data && typeof event.data === 'object' ? record(event.data) : event.properties ? record(event.properties) : event;
  if (!text(event.type)) return null;
  const sequence = durable.seq;
  return { key, type: text(event.type).replace(/\.\d+$/, ''), body, directory: directory || text(body.directory) || text(record(event.location).directory) || text(record(event.location).path), id: text(event.id) || undefined, created: typeof event.created === 'number' ? event.created : undefined,
    ...(typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0 ? { sequence } : {}) };
}

export function sessionWorkLifecycleEvent(event: RuntimeEvent): RuntimeEvent {
  if (event.key !== 'global' || event.type !== 'yuri:session-work') return event;
  const { created, sequence } = event.body;
  return { ...event, type: text(event.body.type), directory: text(event.body.directory), body: record(event.body.properties),
    created: typeof created === 'number' ? created : undefined,
    sequence: typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : undefined };
}

/** A terminal still owns the clock after its run timestamp has been cleared. */
export function createSessionStatusEventFence() {
  const ordering = new Map<string, { created?: number; sequence?: number }>();
  return (id: string, event: RuntimeEvent) => {
    const { sequence } = event;
    const created = typeof event.created === 'number' && Number.isFinite(event.created) && event.created > 0 ? event.created : undefined;
    if (sequence === undefined && created === undefined) return true;
    const previous = ordering.get(id);
    if (sequence !== undefined && previous?.sequence !== undefined && sequence <= previous.sequence) return false;
    if (sequence === undefined && created !== undefined && previous?.created !== undefined && created < previous.created) return false;
    ordering.set(id, { sequence: sequence ?? previous?.sequence, created: created ?? previous?.created });
    return true;
  };
}

export function remoteChatEventFrom(payload: Row, directory: string | undefined, target: ChatTarget) {
  if (!target.remote || directory !== target.directory) return null;
  const event = eventFrom('chat', payload, directory);
  return event && (sessionTitleUpdate(event)?.id || eventSessionID(event)) === target.id ? event : null;
}
export function eventSessionID(event: RuntimeEvent): string {
  return text(event.body.sessionID) || text(event.body.sessionId) || text(record(event.body.info).sessionID) || text(record(event.body.part).sessionID);
}
export function sessionTitleUpdate(event: RuntimeEvent) {
  if (event.type === 'session.renamed') return { id: eventSessionID(event), title: event.body.title, timestamp: event.created };
  if (event.type !== 'session.updated') return;
  const info = record(event.body.info), id = text(info.id);
  if (!id || typeof info.title !== 'string') return;
  const time = record(info.time);
  return { id, title: info.title, timestamp: time.updated ?? time.created };
}
export function eventBusy(event: RuntimeEvent): boolean | undefined {
  if (event.type === 'session.execution.started' || event.type === 'session.step.started' || event.type === 'session.retry.scheduled') return true;
  if (event.type === 'session.execution.interrupted') return event.body.reason === 'shutdown';
  if (['session.execution.succeeded', 'session.execution.failed', 'session.idle', 'session.error'].includes(event.type)) return false;
  if (event.type === 'session.status' || event.type === 'yuri:session-status') {
    const status = text(record(event.body.status).type) || text(event.body.status) || text(record(event.body.info).type);
    if (['busy', 'running', 'retry'].includes(status)) return true;
    if (status === 'idle') return false;
  }
  if (event.type === 'yuri:contact-turn-start') return true;
  if (event.type === 'yuri:contact-turn-end') return false;
  return undefined;
}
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
export const isSessionContentEvent = (event: RuntimeEvent): boolean => /^session\.(text|reasoning|tool|step)\./.test(event.type);
/** Native content ordinals are per kind; array order, never IDs, owns display order. */
export function applySessionContent(previous: Message | undefined, event: RuntimeEvent): Message | undefined {
  const body = event.body, messageID = text(body.assistantMessageID);
  if (!messageID || !isSessionContentEvent(event)) return previous;
  const message: Message = previous ?? { id: messageID, role: 'assistant', text: '', reasoning: '', tools: [], cards: [], files: [], error: '', content: [], contextRaw: { id: messageID, type: 'assistant' }, contextOrigin: 'stream' };
  if (event.type.startsWith('session.step.')) {
    if (event.type === 'session.step.failed') {
      const error = text(record(body.error).message) || text(body.error);
      return error === message.error ? message : { ...message, error, contextLive: true };
    }
    return message;
  }
  const parts = message.content ?? [
    ...(message.text ? [{ type: 'text', ordinal: 0, text: message.text }] : []),
    ...(message.reasoning ? [{ type: 'reasoning', ordinal: 0, text: message.reasoning }] : []),
    ...message.tools,
  ];
  let index: number, next: Row;
  const kind = event.type.startsWith('session.text.') ? 'text' : event.type.startsWith('session.reasoning.') ? 'reasoning' : 'tool';
  if (kind !== 'tool') {
    const ordinal = typeof body.ordinal === 'number' ? body.ordinal : 0;
    index = parts.findIndex(part => part.type === kind && part.ordinal === ordinal);
    const part = parts[index] ?? { type: kind, ordinal, text: '' };
    // Repeated starts do not erase materialized or already streamed content.
    if (event.type.endsWith('.started') && index >= 0) return message;
    const ended = event.type.endsWith('.ended');
    const value = event.type.endsWith('.delta') ? text(part.text) + text(body.delta) : ended ? text(body.text) : text(part.text);
    if (index >= 0 && value === part.text && (!ended || part.streamEnded === true)) return message;
    next = { ...part, text: value, ...(ended ? { streamEnded: true } : {}) };
  } else {
    const toolID = text(body.id);
    if (!toolID) return previous;
    index = parts.findIndex(part => part.type === 'tool' && part.id === toolID);
    const part = parts[index] ?? { type: 'tool', id: toolID, name: text(body.name), state: { status: 'pending', input: '' } };
    const state = record(part.state), time = record(state.time);
    const clock = event.created;
    let patch: Row;
    switch (event.type) {
      case 'session.tool.input.started': if (index >= 0) return message; patch = {}; break;
      case 'session.tool.input.delta':
        if (!['pending', 'streaming'].includes(text(state.status))) return message;
        patch = { input: text(state.input) + text(body.delta) }; break;
      case 'session.tool.input.ended':
        if (!['pending', 'streaming'].includes(text(state.status))) return message;
        patch = { input: text(body.text) }; break;
      case 'session.tool.called':
        if (state.status === 'completed' || state.status === 'error') return message;
        patch = { status: 'running', input: body.input ?? state.input, ...(clock === undefined ? {} : { time: { ...time, start: clock } }) }; break;
      case 'session.tool.progress': patch = { metadata: record(body.metadata) }; break;
      case 'session.tool.success':
      case 'session.tool.failed':
        patch = { status: event.type.endsWith('.success') ? 'completed' : 'error', output: joinPartsByType(list(body.content), 'text', '\n'), metadata: body.metadata ?? state.metadata, ...(event.type.endsWith('.failed') ? { error: text(record(body.error).message) || text(body.error) } : {}), ...(clock === undefined ? {} : { time: { ...time, end: clock } }) }; break;
      default: return previous;
    }
    next = { ...part, ...(text(body.name) ? { name: text(body.name) } : {}), state: { ...state, ...patch } };
    if (index >= 0 && partsEqual(next, part)) return message;
  }
  const content = [...parts];
  if (index < 0) content.push(next); else content[index] = next;
  return {
    ...message, content, contextLive: true,
    text: kind === 'text' ? joinPartsByType(content, 'text', '\n\n') : message.text,
    reasoning: kind === 'reasoning' ? joinPartsByType(content, 'reasoning', '\n') : message.reasoning,
    tools: kind === 'tool' ? collectTools(content) : message.tools,
  };
}
export function mergeMessages(previous: Message[], incoming: Message[], older = false): Message[] {
  const replacements = new Map(incoming.map(m => [m.id, m]));
  const known = new Set(previous.map(m => m.id));
  const added = incoming.filter(m => !known.has(m.id));
  const stable = previous.map(m => {
    const next = replacements.get(m.id);
    return next && JSON.stringify(next) !== JSON.stringify(m) ? next : m;
  });
  return older ? [...added, ...stable] : [...stable, ...added];
}
