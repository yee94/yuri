import type { Message, Part } from '@/lib/opencode/v2-types';

/**
 * Frozen structural descriptor stored in the assistant contact DB after upload.
 * UI never invents a second attachment store — this is the durable reference.
 */
export type AssistantAttachmentDescriptor = {
  type: 'file';
  attachmentID: string;
  sha256: string;
  size: number;
  mime: string;
  filename?: string;
};

export type AssistantSource = 'composer' | 'ios-share' | 'android-share';
export type AssistantMode = 'continuous' | 'stateless';
export type AssistantLatestMessagePreview = {
  /** Absent only on older servers. */
  createdAt?: number;
  messageID: string;
  ordinal: number;
  role: 'user' | 'assistant';
  text: string;
  fallbackKind: 'image' | 'file' | 'session' | 'assistant' | 'schedule' | null;
};
export type AssistantPart = { type: 'text'; text: string; synthetic?: boolean } | { type: 'file'; mime: string; url: string } | AssistantAttachmentDescriptor;

export interface AssistantCapabilityDTO { supported: boolean; enabled: boolean; revision: number; serverInstanceID: string | null; sharingAvailable: boolean; }
/** Server-authoritative in-flight contact turn. Local SSE/optimistic is temporary only. */
export type AssistantActiveContactTurnStatus = 'queued' | 'running'
export interface AssistantActiveContactTurn {
  turnID: string
  messageID: string
  status: AssistantActiveContactTurnStatus
  admittedAt: number
}
export type AssistantReadPosition = { generation: number; ordinal: number; messageID: string };
export interface AssistantDTO {
  id: string;
  avatarSeed?: string;
  /** Omitted only by Hosts predating contact pinning. */
  pinnedAt?: number | null;
  revision: number;
  enabled: boolean;
  name: string;
  defaultPrompt: string;
  workspacePath: string | null;
  effectiveWorkspacePath: string;
  managedWorkspacePath: string | null;
  providerID: string;
  modelID: string;
  agent: string | null;
  variant: string | null;
  mode: AssistantMode;
  sessionID: string | null;
  sessionGeneration: number;
  historySessionIDs: string[];
  historySessionCount: number;
  assignedSessionIDs: string[];
  working: boolean;
  activeContactTurn: AssistantActiveContactTurn | null;
  /** All active turns (running + queued) in execution order; absent on older Hosts. */
  activeContactTurns?: AssistantActiveContactTurn[];
  createdAt: number | null;
  updatedAt: number;
  tombstoneAt: number | null;
  unreadCount?: number;
  readWatermark?: AssistantReadPosition | null;
  readTip?: AssistantReadPosition | null;
  /** Missing on legacy inputs; the HTTP parser normalizes absence to null. */
  latestMessagePreview?: AssistantLatestMessagePreview | null;
}
export interface AssistantSnapshotDTO { revision: number; enabled: boolean; assistants: AssistantDTO[]; }
export type AssistantReadResponse = {
  assistantID: string;
  changed: boolean;
  unreadCount: number;
  readWatermark: AssistantReadPosition;
  readTip: AssistantReadPosition;
  revision: number;
};
export interface SessionBinding { sessionID: string | null; directory: string; sessionGeneration: number; }
export interface CompactResponse { binding: SessionBinding; summarized: true; }
export interface MessageAdmission { binding: SessionBinding; messageID: string; admitted: true; revision: number | null; replayed?: boolean; }
export interface ShareOperation { operationID: string; assistantID: string; sessionID: string | null; messageID: string | null; state: 'submitting' | 'running' | 'completed' | 'failed' | 'unresolved'; phase: string; attempt: number; leaseExpiresAt: number | null; errorCode: string | null; }
export interface AssistantHistoryEntry { sessionID: string; directory: string | null; info: Message; parts: Part[]; }
/** One binding that failed while siblings still delivered (retry via nextCursor). */
export interface AssistantHistoryFailedBinding {
  sessionID: string;
  sessionOrdinal: number;
  status: number;
}
export interface AssistantHistoryPage {
  entries: AssistantHistoryEntry[];
  nextCursor: string | null;
  complete: boolean;
  /** True when at least one binding failed; complete is always false and nextCursor retries it. */
  partial: boolean;
  failed?: AssistantHistoryFailedBinding[];
}
export type AssistantContactCardType = 'session' | 'assistant' | 'schedule';
export type AssistantContactTextPart = { type: 'text'; text: string };
/** Legacy inline data-URL file part. */
export type AssistantContactFileUrlPart = { type: 'file'; mime: string; url: string; filename?: string };
/** Reference file part (no url) — attachment store descriptor. */
export type AssistantContactFileRefPart = {
  type: 'file';
  mime: string;
  attachmentID: string;
  sha256: string;
  size: number;
  filename?: string;
};
export type AssistantContactFilePart = AssistantContactFileUrlPart | AssistantContactFileRefPart;
export type AssistantContactSessionCardPart = {
  type: 'card';
  cardType: 'session';
  sessionID: string;
  directory: string;
  title: string | null;
  status: string | null;
  branch: string | null;
  target?: { hubId: string; hostId: string; instanceId: string };
};
export type AssistantContactAssistantCardPart = {
  type: 'card';
  cardType: 'assistant';
  assistantID: string;
  name: string;
  providerID: string;
  modelID: string;
  mode: AssistantMode;
};
export type AssistantContactScheduleCardPart = {
  type: 'card';
  cardType: 'schedule';
  taskID: string;
  /** Global schedules carry an explicit empty project ID. */
  projectID: string;
  name: string;
  kind: string | null;
  time: string | null;
  timezone: string | null;
  prompt: string | null;
  /** Absent on legacy cards; null means the field is not used by this schedule. */
  cron?: string | null;
  date?: string | null;
  times?: string[] | null;
  weekdays?: number[] | null;
};
export type AssistantContactCardPart =
  | AssistantContactSessionCardPart
  | AssistantContactAssistantCardPart
  | AssistantContactScheduleCardPart;
export type AssistantContactPart = AssistantContactTextPart | AssistantContactFilePart | AssistantContactCardPart;
export type AssistantContactRole = 'user' | 'assistant' | 'peer';
export interface AssistantContactMessage {
  messageID: string;
  assistantID: string;
  role: AssistantContactRole;
  turnID: string;
  bubbleIndex: number;
  createdAt: number;
  ordinal: number;
  status: string;
  fromAssistantID: string | null;
  fromAssistantName: string | null;
  parts: AssistantContactPart[];
  text: string;
  cards: AssistantContactCardPart[];
}
export interface AssistantContactPage {
  messages: AssistantContactMessage[];
  nextCursor: string | null;
  complete: boolean;
  /** Transcript wipe generation (bumps only on clear history / reset). */
  generation: number;
  /** Assistants domain revision tip (same counter as snapshot). */
  revision: number;
}
export interface AssistantContactCardAdmission {
  messageID: string;
  admitted: true;
  card: AssistantContactCardPart;
}
export interface AssistantContactPeerAdmission {
  messageID: string;
  admitted: true;
  role: 'peer';
  fromAssistantID: string;
  fromAssistantName: string;
  toAssistantID: string;
}
/** Assistant-owned scheduled-task mapping joined with live project-config task when available. */
export interface AssistantScheduledTaskEntry {
  assistantID: string;
  projectID: string;
  taskID: string;
  createdAt: number;
  projectPath: string | null;
  projectLabel: string | null;
  /** Live scheduled-task record, or null when project/task lookup failed or the task was deleted. */
  task: Record<string, unknown> | null;
}
export interface AssistantScheduledTasksPage {
  tasks: AssistantScheduledTaskEntry[];
}

export class AssistantAPIError extends Error {
  constructor(public readonly code: string, public readonly status: number, public readonly resource?: string, message?: string) {
    super(typeof message === 'string' && message.trim() ? message.trim() : code);
  }
}

export const isAbortError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String(error.name) : '';
  return name === 'AbortError' || name === 'TimeoutError';
};
export class AssistantShareOperationError extends AssistantAPIError { constructor(code: string, status: number, public readonly operation: ShareOperation) { super(code, status, 'share_operation'); } }
const invalid = (resource: string, status = 200): never => { throw new AssistantAPIError(`invalid_${resource}_response`, status, resource); };
const record = (value: unknown, resource: string): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : invalid(resource);
const string = (value: unknown, resource: string): string => typeof value === 'string' ? value : invalid(resource);
const nullableString = (value: unknown, resource: string): string | null => value === null || typeof value === 'string' ? value : invalid(resource);
const number = (value: unknown, resource: string): number => typeof value === 'number' && Number.isFinite(value) ? value : invalid(resource);
const nullableNumber = (value: unknown, resource: string): number | null => value === null ? null : number(value, resource);
const bool = (value: unknown, resource: string): boolean => typeof value === 'boolean' ? value : invalid(resource);
const enumValue = <T extends string>(value: unknown, choices: readonly T[], resource: string): T => choices.includes(value as T) ? value as T : invalid(resource);

export const parseAssistantCapabilityDTO = (payload: unknown): AssistantCapabilityDTO => { const value = record(payload, 'capability'); return { supported: bool(value.supported, 'capability'), enabled: bool(value.enabled, 'capability'), revision: number(value.revision, 'capability'), serverInstanceID: nullableString(value.serverInstanceID, 'capability'), sharingAvailable: value.sharingAvailable === undefined ? false : bool(value.sharingAvailable, 'capability') }; };
const parseActiveContactTurn = (value: unknown): AssistantActiveContactTurn | null => {
  if (value == null) return null
  const turn = record(value, 'assistant')
  return {
    turnID: string(turn.turnID, 'assistant'),
    messageID: string(turn.messageID, 'assistant'),
    status: enumValue(turn.status, ['queued', 'running'] as const, 'assistant'),
    admittedAt: number(turn.admittedAt, 'assistant'),
  }
}
const parseLatestMessagePreview = (payload: unknown): AssistantLatestMessagePreview | null => {
  if (payload == null) return null;
  const value = record(payload, 'assistant_preview');
  const ordinal = number(value.ordinal, 'assistant_preview');
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) return invalid('assistant_preview');
  return {
    ...(value.createdAt === undefined ? {} : { createdAt: number(value.createdAt, 'assistant_preview') }),
    messageID: string(value.messageID, 'assistant_preview'),
    ordinal,
    role: enumValue(value.role, ['user', 'assistant'] as const, 'assistant_preview'),
    text: string(value.text, 'assistant_preview'),
    fallbackKind: value.fallbackKind === null ? null : enumValue(value.fallbackKind, ['image', 'file', 'session', 'assistant', 'schedule'] as const, 'assistant_preview'),
  };
};
const readInteger = (value: unknown): number => {
  const result = number(value, 'assistant_read');
  return Number.isSafeInteger(result) && result >= 0 ? result : invalid('assistant_read');
};
export const parseAssistantReadPosition = (payload: unknown): AssistantReadPosition => {
  const value = record(payload, 'assistant_read');
  return { generation: readInteger(value.generation), ordinal: readInteger(value.ordinal), messageID: string(value.messageID, 'assistant_read') };
};
const parseAssistantUnread = (value: Record<string, unknown>) => ({
  unreadCount: value.unreadCount === undefined ? 0 : readInteger(value.unreadCount),
  readWatermark: value.readWatermark == null ? null : parseAssistantReadPosition(value.readWatermark),
  readTip: value.readTip == null ? null : parseAssistantReadPosition(value.readTip),
});
export const parseAssistantReadResponse = (payload: unknown): AssistantReadResponse => {
  const value = record(payload, 'assistant_read');
  return {
    assistantID: string(value.assistantID, 'assistant_read'), changed: bool(value.changed, 'assistant_read'),
    unreadCount: readInteger(value.unreadCount), readWatermark: parseAssistantReadPosition(value.readWatermark),
    readTip: parseAssistantReadPosition(value.readTip), revision: readInteger(value.revision),
  };
};
const parseActiveContactTurns = (value: unknown, fallback: AssistantActiveContactTurn | null): AssistantActiveContactTurn[] => {
  if (value === undefined) return fallback ? [fallback] : []
  if (!Array.isArray(value)) return invalid('assistant')
  const turns = value.map((item) => {
    const parsed = parseActiveContactTurn(item)
    return parsed ?? invalid('assistant')
  })
  return turns.length === 0 && fallback ? [fallback] : turns
}
export const parseAssistantDTO = (payload: unknown): AssistantDTO => { const value = record(payload, 'assistant'); const historySessionIDs = Array.isArray(value.historySessionIDs) ? value.historySessionIDs.map((item) => string(item, 'assistant')) : []; const historySessionCount = value.historySessionCount === undefined ? historySessionIDs.length : number(value.historySessionCount, 'assistant'); if (!Number.isSafeInteger(historySessionCount) || historySessionCount < historySessionIDs.length) return invalid('assistant'); const assignedSessionIDs = Array.isArray(value.assignedSessionIDs) ? value.assignedSessionIDs.map((item) => string(item, 'assistant')) : []; const activeContactTurn = value.activeContactTurn === undefined ? null : parseActiveContactTurn(value.activeContactTurn); const activeContactTurns = parseActiveContactTurns(value.activeContactTurns, activeContactTurn); const working = value.working === undefined ? (activeContactTurn != null || activeContactTurns.length > 0) : bool(value.working, 'assistant'); return { ...parseAssistantUnread(value), pinnedAt: value.pinnedAt === undefined ? undefined : nullableNumber(value.pinnedAt, 'assistant'), latestMessagePreview: parseLatestMessagePreview(value.latestMessagePreview), id: string(value.id, 'assistant'), avatarSeed: string(value.avatarSeed ?? value.id, 'assistant'), revision: number(value.revision, 'assistant'), enabled: bool(value.enabled, 'assistant'), name: string(value.name, 'assistant'), defaultPrompt: string(value.defaultPrompt, 'assistant'), workspacePath: nullableString(value.workspacePath, 'assistant'), effectiveWorkspacePath: string(value.effectiveWorkspacePath, 'assistant'), managedWorkspacePath: nullableString(value.managedWorkspacePath ?? null, 'assistant'), providerID: string(value.providerID, 'assistant'), modelID: string(value.modelID, 'assistant'), agent: nullableString(value.agent, 'assistant'), variant: nullableString(value.variant ?? null, 'assistant'), mode: enumValue(value.mode, ['continuous', 'stateless'] as const, 'assistant'), sessionID: nullableString(value.sessionID, 'assistant'), sessionGeneration: number(value.sessionGeneration, 'assistant'), historySessionIDs, historySessionCount, assignedSessionIDs, working, activeContactTurn, activeContactTurns, createdAt: nullableNumber(value.createdAt, 'assistant'), updatedAt: number(value.updatedAt, 'assistant'), tombstoneAt: nullableNumber(value.tombstoneAt, 'assistant') }; };
export const parseAssistantSnapshotDTO = (payload: unknown): AssistantSnapshotDTO => { const value = record(payload, 'snapshot'); return { revision: number(value.revision, 'snapshot'), enabled: bool(value.enabled, 'snapshot'), assistants: Array.isArray(value.assistants) ? value.assistants.map(parseAssistantDTO) : invalid('snapshot') }; };
export const parseSessionBinding = (payload: unknown): SessionBinding => { const value = record(payload, 'binding'); return { sessionID: nullableString(value.sessionID, 'binding'), directory: string(value.directory, 'binding'), sessionGeneration: number(value.sessionGeneration, 'binding') }; };
export const parseCompactResponse = (payload: unknown): CompactResponse => { const value = record(payload, 'compact'); if (value.summarized !== true) return invalid('compact'); return { binding: parseSessionBinding(value.binding), summarized: true }; };
export const parseMessageAdmission = (payload: unknown): MessageAdmission => {
  const value = record(payload, 'message_admission');
  if (value.admitted !== true) return invalid('message_admission');
  const revision = value.revision === undefined || value.revision === null
    ? null
    : number(value.revision, 'message_admission');
  return {
    binding: parseSessionBinding(value.binding),
    messageID: string(value.messageID, 'message_admission'),
    admitted: true,
    revision,
    ...(value.replayed === true ? { replayed: true } : {}),
  };
};
export const parseShareOperation = (payload: unknown): ShareOperation => { const value = record(payload, 'share_operation'); return { operationID: string(value.operationID, 'share_operation'), assistantID: string(value.assistantID, 'share_operation'), sessionID: nullableString(value.sessionID, 'share_operation'), messageID: nullableString(value.messageID, 'share_operation'), state: enumValue(value.state, ['submitting', 'running', 'completed', 'failed', 'unresolved'] as const, 'share_operation'), phase: string(value.phase, 'share_operation'), attempt: number(value.attempt, 'share_operation'), leaseExpiresAt: nullableNumber(value.leaseExpiresAt, 'share_operation'), errorCode: nullableString(value.errorCode, 'share_operation') }; };
export const parseAssistantHistoryPage = (payload: unknown): AssistantHistoryPage => {
  const value = record(payload, 'assistant_history');
  const nextCursor = nullableString(value.nextCursor, 'assistant_history');
  const complete = bool(value.complete, 'assistant_history');
  // partial defaults false for older servers; when true, complete must be false and cursor retries.
  const partial = value.partial === undefined || value.partial === null
    ? false
    : bool(value.partial, 'assistant_history');
  if (partial && complete) return invalid('assistant_history');
  if (!complete && !nextCursor) return invalid('assistant_history');
  if (complete && nextCursor) return invalid('assistant_history');
  if (!Array.isArray(value.entries)) return invalid('assistant_history');
  let failed: AssistantHistoryFailedBinding[] | undefined;
  if (value.failed !== undefined && value.failed !== null) {
    if (!Array.isArray(value.failed)) return invalid('assistant_history');
    failed = value.failed.map((item) => {
      const row = record(item, 'assistant_history_failed');
      return {
        sessionID: string(row.sessionID, 'assistant_history_failed'),
        sessionOrdinal: number(row.sessionOrdinal, 'assistant_history_failed'),
        status: number(row.status, 'assistant_history_failed'),
      };
    });
    if (!partial) return invalid('assistant_history');
  }
  return {
    entries: value.entries.map((entry) => {
      const item = record(entry, 'assistant_history_entry');
      const entrySessionID = string(item.sessionID, 'assistant_history_entry');
      const info = record(item.info, 'assistant_history_info');
      const time = record(info.time, 'assistant_history_info');
      string(info.id, 'assistant_history_info');
      if (string(info.sessionID, 'assistant_history_info') !== entrySessionID) return invalid('assistant_history_entry');
      enumValue(info.role, ['user', 'assistant', 'system', 'tool'] as const, 'assistant_history_info');
      number(time.created, 'assistant_history_info');
      if (!Array.isArray(item.parts)) return invalid('assistant_history_entry');
      const parts = item.parts.map((part) => {
        const parsed = record(part, 'assistant_history_part');
        string(parsed.id, 'assistant_history_part');
        if (string(parsed.sessionID, 'assistant_history_part') !== entrySessionID) return invalid('assistant_history_part');
        if (string(parsed.messageID, 'assistant_history_part') !== info.id) return invalid('assistant_history_part');
        string(parsed.type, 'assistant_history_part');
        return parsed as Part;
      });
      return { sessionID: entrySessionID, directory: nullableString(item.directory, 'assistant_history_entry'), info: info as Message, parts };
    }),
    nextCursor,
    complete,
    partial,
    ...(failed ? { failed } : {}),
  };
};
const parseContactPart = (value: unknown): AssistantContactPart => {
  const part = record(value, 'assistant_contact_part');
  if (part.type === 'text') return { type: 'text', text: string(part.text, 'assistant_contact_part') };
  if (part.type === 'file') {
    const filename = part.filename === undefined || part.filename === null
      ? undefined
      : string(part.filename, 'assistant_contact_part');
    const mime = string(part.mime, 'assistant_contact_part');
    const hasUrl = part.url !== undefined && part.url !== null;
    const hasRef = part.attachmentID !== undefined && part.attachmentID !== null;
    if (hasUrl && hasRef) return invalid('assistant_contact_part');
    if (hasRef) {
      const size = number(part.size, 'assistant_contact_part');
      if (!Number.isSafeInteger(size) || size < 0) return invalid('assistant_contact_part');
      return {
        type: 'file',
        mime,
        attachmentID: string(part.attachmentID, 'assistant_contact_part'),
        sha256: string(part.sha256, 'assistant_contact_part'),
        size,
        ...(filename ? { filename } : {}),
      };
    }
    if (hasUrl) {
      return {
        type: 'file',
        mime,
        url: string(part.url, 'assistant_contact_part'),
        ...(filename ? { filename } : {}),
      };
    }
    return invalid('assistant_contact_part');
  }
  if (part.type === 'card') {
    const cardType = enumValue(part.cardType, ['session', 'assistant', 'schedule'] as const, 'assistant_contact_part');
    if (cardType === 'session') {
      let target: AssistantContactSessionCardPart['target'];
      if (part.target !== undefined) {
        const value = record(part.target, 'assistant_contact_part');
        const identity = (key: string) => {
          const result = string(value[key], 'assistant_contact_part');
          if (!result || result !== result.trim() || result.length > 512 || Array.from(result).some((character) => character.charCodeAt(0) < 32)) return invalid('assistant_contact_part');
          return result;
        };
        target = { hubId: identity('hubId'), hostId: identity('hostId'), instanceId: identity('instanceId') };
      }
      return {
        type: 'card',
        cardType: 'session',
        sessionID: string(part.sessionID, 'assistant_contact_part'),
        directory: string(part.directory, 'assistant_contact_part'),
        title: nullableString(part.title ?? null, 'assistant_contact_part'),
        status: nullableString(part.status ?? null, 'assistant_contact_part'),
        branch: nullableString(part.branch ?? null, 'assistant_contact_part'),
        ...(target ? { target } : {}),
      };
    }
    if (cardType === 'assistant') {
      return {
        type: 'card',
        cardType: 'assistant',
        assistantID: string(part.assistantID, 'assistant_contact_part'),
        name: string(part.name, 'assistant_contact_part'),
        providerID: string(part.providerID, 'assistant_contact_part'),
        modelID: string(part.modelID, 'assistant_contact_part'),
        mode: enumValue(part.mode ?? 'continuous', ['continuous', 'stateless'] as const, 'assistant_contact_part'),
      };
    }
    return {
      type: 'card',
      cardType: 'schedule',
      taskID: string(part.taskID, 'assistant_contact_part'),
      projectID: string(part.projectID, 'assistant_contact_part'),
      name: string(part.name, 'assistant_contact_part'),
      kind: nullableString(part.kind ?? null, 'assistant_contact_part'),
      time: nullableString(part.time ?? null, 'assistant_contact_part'),
      timezone: nullableString(part.timezone ?? null, 'assistant_contact_part'),
      prompt: nullableString(part.prompt ?? null, 'assistant_contact_part'),
      ...(part.cron === undefined ? {} : { cron: nullableString(part.cron, 'assistant_contact_part') }),
      ...(part.date === undefined ? {} : { date: nullableString(part.date, 'assistant_contact_part') }),
      ...(part.times === undefined ? {} : { times: part.times === null ? null : Array.isArray(part.times) ? part.times.map((value) => string(value, 'assistant_contact_part')) : invalid('assistant_contact_part') }),
      ...(part.weekdays === undefined ? {} : { weekdays: part.weekdays === null ? null : Array.isArray(part.weekdays) ? part.weekdays.map((value) => {
        const day = number(value, 'assistant_contact_part');
        return Number.isInteger(day) && day >= 0 && day <= 6 ? day : invalid('assistant_contact_part');
      }) : invalid('assistant_contact_part') }),
    };
  }
  return invalid('assistant_contact_part');
};
export const parseAssistantContactPage = (payload: unknown): AssistantContactPage => {
  const value = record(payload, 'assistant_contact');
  const nextCursor = nullableString(value.nextCursor, 'assistant_contact');
  const complete = bool(value.complete, 'assistant_contact');
  if (!complete && !nextCursor) return invalid('assistant_contact');
  if (complete && nextCursor) return invalid('assistant_contact');
  if (!Array.isArray(value.messages)) return invalid('assistant_contact');
  const generation = number(value.generation, 'assistant_contact');
  const revision = number(value.revision, 'assistant_contact');
  if (!Number.isSafeInteger(generation) || generation < 0) return invalid('assistant_contact');
  if (!Number.isSafeInteger(revision) || revision < 0) return invalid('assistant_contact');
  return {
    messages: value.messages.map((item) => {
      const message = record(item, 'assistant_contact_message');
      if (!Array.isArray(message.parts)) return invalid('assistant_contact_message');
      const parts = message.parts.map(parseContactPart);
      return {
        messageID: string(message.messageID, 'assistant_contact_message'),
        assistantID: string(message.assistantID, 'assistant_contact_message'),
        role: enumValue(message.role, ['user', 'assistant', 'peer'] as const, 'assistant_contact_message'),
        turnID: string(message.turnID, 'assistant_contact_message'),
        bubbleIndex: number(message.bubbleIndex, 'assistant_contact_message'),
        createdAt: number(message.createdAt, 'assistant_contact_message'),
        ordinal: number(message.ordinal, 'assistant_contact_message'),
        status: string(message.status, 'assistant_contact_message'),
        fromAssistantID: nullableString(message.fromAssistantID ?? null, 'assistant_contact_message'),
        fromAssistantName: nullableString(message.fromAssistantName ?? null, 'assistant_contact_message'),
        parts,
        text: typeof message.text === 'string' ? message.text : parts.filter((part): part is AssistantContactTextPart => part.type === 'text').map((part) => part.text).join(''),
        cards: parts.filter((part): part is AssistantContactCardPart => part.type === 'card'),
      };
    }),
    nextCursor,
    complete,
    generation,
    revision,
  };
};
export const parseAssistantContactCardAdmission = (payload: unknown): AssistantContactCardAdmission => {
  const value = record(payload, 'assistant_contact_card');
  if (value.admitted !== true) return invalid('assistant_contact_card');
  const card = parseContactPart(value.card);
  if (card.type !== 'card') return invalid('assistant_contact_card');
  return { messageID: string(value.messageID, 'assistant_contact_card'), admitted: true, card };
};
export const parseAssistantContactPeerAdmission = (payload: unknown): AssistantContactPeerAdmission => {
  const value = record(payload, 'assistant_contact_peer');
  if (value.admitted !== true) return invalid('assistant_contact_peer');
  if (value.role !== 'peer') return invalid('assistant_contact_peer');
  return {
    messageID: string(value.messageID, 'assistant_contact_peer'),
    admitted: true,
    role: 'peer',
    fromAssistantID: string(value.fromAssistantID, 'assistant_contact_peer'),
    fromAssistantName: string(value.fromAssistantName, 'assistant_contact_peer'),
    toAssistantID: string(value.toAssistantID, 'assistant_contact_peer'),
  };
};
export const parseAssistantScheduledTasksPage = (payload: unknown): AssistantScheduledTasksPage => {
  const value = record(payload, 'assistant_scheduled_tasks');
  if (!Array.isArray(value.tasks)) return invalid('assistant_scheduled_tasks');
  return {
    tasks: value.tasks.map((entry) => {
      const item = record(entry, 'assistant_scheduled_task');
      const task = item.task === null || item.task === undefined
        ? null
        : record(item.task, 'assistant_scheduled_task_live');
      return {
        assistantID: string(item.assistantID, 'assistant_scheduled_task'),
        projectID: string(item.projectID, 'assistant_scheduled_task'),
        taskID: string(item.taskID, 'assistant_scheduled_task'),
        createdAt: number(item.createdAt, 'assistant_scheduled_task'),
        projectPath: nullableString(item.projectPath ?? null, 'assistant_scheduled_task'),
        projectLabel: nullableString(item.projectLabel ?? null, 'assistant_scheduled_task'),
        task,
      };
    }),
  };
};
