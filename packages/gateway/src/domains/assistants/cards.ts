import { parseExecutionTarget, executionTargetKey } from './assign.ts';

/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;

export const CONTACT_CARD_TYPES = Object.freeze(['session', 'assistant', 'schedule']);
const CARD_TYPES = new Set(CONTACT_CARD_TYPES);
// Assistant tools explicitly publish these cards through reference_resource.
// project | worktree | watch MUST reuse this slot. Do not invent a second card system.

const isRecord = (value: Loose) => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = (value: Loose) => (typeof value === 'string' && value.trim() ? value.trim() : '');

const parseSessionCard = (value: Loose) => {
  const sessionID = string(value.sessionID);
  const directory = string(value.directory);
  if (!sessionID || !directory) return null;
  let target;
  try { target = parseExecutionTarget(value.target); } catch { return null; }
  return {
    type: 'card',
    cardType: 'session',
    sessionID,
    ...(target ? { target } : {}),
    directory,
    title: string(value.title) || null,
    status: string(value.status) || null,
    branch: string(value.branch) || null,
  };
};

const parseAssistantCard = (value: Loose) => {
  const assistantID = string(value.assistantID);
  const name = string(value.name);
  const providerID = string(value.providerID);
  const modelID = string(value.modelID);
  if (!assistantID || !name || !providerID || !modelID) return null;
  const mode = string(value.mode) === 'stateless' ? 'stateless' : 'continuous';
  return {
    type: 'card',
    cardType: 'assistant',
    assistantID,
    name,
    providerID,
    modelID,
    mode,
  };
};

const parseScheduleCard = (value: Loose) => {
  const taskID = string(value.taskID);
  // An empty projectID identifies a global (projectless) script task.
  if (typeof value.projectID !== 'string') return null;
  const projectID = value.projectID.trim();
  const name = string(value.name);
  if (!taskID || !name || (!projectID && value.projectID !== '')) return null;
  return {
    type: 'card',
    cardType: 'schedule',
    taskID,
    projectID,
    name,
    kind: string(value.kind) || null,
    time: string(value.time) || null,
    timezone: string(value.timezone) || null,
    prompt: string(value.prompt) || null,
    ...(value.cron === undefined ? {} : { cron: string(value.cron) || null }),
    ...(value.date === undefined ? {} : { date: string(value.date) || null }),
    ...(value.times === undefined ? {} : { times: Array.isArray(value.times) ? value.times.map(string).filter(Boolean) : null }),
    ...(value.weekdays === undefined ? {} : { weekdays: Array.isArray(value.weekdays) ? value.weekdays.filter((day: Loose) => Number.isInteger(day) && day >= 0 && day <= 6) : null }),
  };
};

/**
 * First-class in-transcript card. Extensible via `cardType`.
 * Session cards navigate with the existing session route, not markdown links.
 */
export function parseContactCard(value: Loose) {
  if (!isRecord(value)) return null;
  const cardType = string(value.cardType);
  if (!CARD_TYPES.has(cardType)) return null;
  if (cardType === 'session') return parseSessionCard(value);
  if (cardType === 'assistant') return parseAssistantCard(value);
  if (cardType === 'schedule') return parseScheduleCard(value);
  return null;
}

function parseContactFilePart(value: Loose) {
  if (!isRecord(value) || value.type !== 'file') return null;
  const mime = string(value.mime);
  if (!mime) return null;
  const filename = string(value.filename);
  const attachmentID = string(value.attachmentID);
  const sha256 = string(value.sha256);
  const size = typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0
    ? value.size
    : null;
  // Preferred durable form: opaque attachmentID (no client path/url authority).
  if (attachmentID) {
    const next: Loose = { type: 'file', mime, attachmentID };
    if (filename) next.filename = filename;
    if (sha256) next.sha256 = sha256;
    if (size != null) next.size = size;
    return next;
  }
  const url = typeof value.url === 'string' && value.url.trim() ? value.url.trim() : '';
  if (!url) return null;
  return filename ? { type: 'file', mime, url, filename } : { type: 'file', mime, url };
}

export function parseContactPart(value: Loose) {
  if (!isRecord(value)) return null;
  if (value.type === 'text' && typeof value.text === 'string') {
    return { type: 'text', text: value.text };
  }
  if (value.type === 'file') {
    return parseContactFilePart(value);
  }
  if (value.type === 'card') {
    return parseContactCard(value);
  }
  return null;
}

export function serializeContactPart(part: Loose, index: Loose) {
  return {
    id: part.id || `yuri_contact_part:${index + 1}`,
    ...part,
  };
}

export function contactCardIdentity(card: Loose) {
  if (!card || card.type !== 'card') return '';
  if (card.cardType === 'session') return `${card.target ? `${executionTargetKey(card.target)}:` : ''}session:${card.sessionID}:${card.directory}`;
  if (card.cardType === 'assistant') return `assistant:${card.assistantID}`;
  if (card.cardType === 'schedule') return `schedule:${card.projectID}:${card.taskID}`;
  return card.cardType;
}

const createCardPart = (cardType: Loose, input: Loose, requiredMessage: Loose) => {
  const card = parseContactCard({ type: 'card', cardType, ...input });
  if (!card) {
    const error: Loose = new Error(requiredMessage);
    error.code = 'validation_error';
    throw error;
  }
  return card;
};

/** Build a session card. Throws so insert paths fail closed. */
export function createSessionCardPart(input: Loose) {
  if (!string(input?.sessionID)) {
    const error: Loose = new Error('sessionID is required');
    error.code = 'validation_error';
    throw error;
  }
  return createCardPart('session', input, 'Invalid session card');
}

export function createAssistantCardPart(input: Loose) {
  if (!string(input?.assistantID)) {
    const error: Loose = new Error('assistantID is required');
    error.code = 'validation_error';
    throw error;
  }
  return createCardPart('assistant', input, 'Invalid assistant card');
}

export function createScheduleCardPart(input: Loose) {
  if (!string(input?.taskID) || typeof input?.projectID !== 'string') {
    const error: Loose = new Error('taskID and projectID (empty for a global task) are required');
    error.code = 'validation_error';
    throw error;
  }
  return createCardPart('schedule', input, 'Invalid schedule card');
}
