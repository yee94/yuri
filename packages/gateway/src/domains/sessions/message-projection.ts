/**
 * OpenCode v2 SessionMessageInfo -> Host `{ info, parts }` records, plus the
 * L1 diff summary and slim turn-page projections. Pure: no I/O, no logging.
 */
import { isPlainObject, type Json } from './shared.ts';

export interface MessageRecord {
  info: Json;
  parts: Json[];
}

const CONTROL_TYPES = new Set(['idle', 'model-switched', 'agent-selected', 'agent-switched', 'location-switched']);
const CHAT_TYPES = new Set(['user', 'assistant', 'system', 'synthetic', 'compaction']);
const CARRIER_KEYS = ['content', 'text', 'files', 'parts', 'agents', 'skills', 'native', 'type', 'rawFinish', 'outcome'];

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const fileURL = (file: Json): string | undefined => {
  const mime = str(file.mime) ?? 'application/octet-stream';
  // Inline bytes win: a native source is often a temporary path.
  if (typeof file.data === 'string' && file.data) return `data:${mime};base64,${file.data}`;
  const source = file.source?.type === 'uri' ? file.source.uri : undefined;
  return [file.uri, file.url, source].find((value) => typeof value === 'string' && value);
};

const projectParts = (entry: Json): Json[] => {
  if (Array.isArray(entry.parts)) return entry.parts;
  const messageID = str(entry.id) ?? '';
  const sessionID = str(entry.sessionID) ?? '';
  const base = (id: string) => ({ id, sessionID, messageID });
  const parts: Json[] = [];
  if (Array.isArray(entry.content) && entry.content.length > 0) {
    const ordinal: Record<string, number> = { text: 0, reasoning: 0 };
    entry.content.forEach((item: Json, index: number) => {
      if (!isPlainObject(item)) return;
      if (item.type === 'text' || item.type === 'reasoning') {
        const id = str(item.id) ?? `${messageID}:${item.type}:${ordinal[item.type]}`;
        ordinal[item.type] += 1;
        parts.push({ ...base(id), type: item.type, text: typeof item.text === 'string' ? item.text : '' });
      } else if (item.type === 'tool') {
        parts.push({ ...base(str(item.id) ?? `${messageID}:tool:${index}`), type: 'tool', tool: item.name, callID: item.id, state: item.state ?? {} });
      }
    });
  } else if (typeof entry.text === 'string' && entry.text) {
    parts.push({ ...base(`${messageID}:text:0`), type: 'text', text: entry.text });
  }
  if (Array.isArray(entry.files)) {
    entry.files.forEach((file: Json, index: number) => {
      parts.push({
        ...base(`${messageID}:file:${index}`),
        type: 'file',
        mime: file?.mime || 'application/octet-stream',
        url: fileURL(file ?? {}),
        ...(file?.name ? { filename: file.name } : {}),
      });
    });
  }
  return parts;
};

const projectInfo = (entry: Json, type: string): Json => {
  const info: Json = { ...entry };
  for (const key of CARRIER_KEYS) delete info[key];
  info.role = type === 'synthetic' ? 'user' : type;
  info.time = isPlainObject(entry.time) ? entry.time : { created: 0 };
  if (type === 'synthetic' || type === 'system') info.clientRole = 'system';
  if (type === 'compaction') info.clientRole = 'compaction';
  const model = isPlainObject(entry.model) ? entry.model : {};
  const modelID = str(model.id) ?? str(model.modelID) ?? str(entry.modelID);
  const providerID = str(model.providerID) ?? str(entry.providerID);
  const variant = str(model.variant) ?? str(entry.variant);
  if (modelID) info.modelID = modelID;
  if (providerID) info.providerID = providerID;
  if (variant) info.variant = variant;
  if (modelID || providerID || variant) {
    info.model = {
      ...(providerID ? { providerID } : {}),
      ...(modelID ? { modelID } : {}),
      ...(variant ? { variant } : {}),
    };
  }
  const finish = str(entry.finish) ?? str(entry.rawFinish);
  if (finish) info.finish = finish;
  return info;
};

/** Returns null for control rows that must never reach a transcript. */
export const projectSessionMessage = (entry: unknown): MessageRecord | null => {
  if (!isPlainObject(entry)) return null;
  if (isPlainObject(entry.info)) {
    const info: Json = { ...entry.info };
    const type = str(info.type);
    const role = str(info.role) ?? str(info.clientRole);
    if ((type && CONTROL_TYPES.has(type)) || !role || CONTROL_TYPES.has(role)) return null;
    for (const key of CARRIER_KEYS) delete info[key];
    return { info, parts: Array.isArray(entry.parts) ? entry.parts : [] };
  }
  const type = str(entry.type) ?? str(entry.role);
  if (!str(entry.id) || !type || !CHAT_TYPES.has(type)) return null;
  return { info: projectInfo(entry, type), parts: projectParts(entry) };
};

export const projectSessionMessages = (entries: unknown[]): MessageRecord[] =>
  entries.map(projectSessionMessage).filter((record): record is MessageRecord => record !== null);

export const isSettled = (info: Json): boolean =>
  (info.clientRole ?? info.role) !== 'assistant'
  || typeof info.time?.completed === 'number'
  || Boolean(str(info.finish));

export const projectDiffEntry = (entry: unknown) => {
  if (!isPlainObject(entry) || typeof entry.file !== 'string' || !entry.file) return null;
  return {
    file: entry.file,
    ...(typeof entry.status === 'string' ? { status: entry.status as string } : {}),
    additions: Number.isFinite(entry.additions) ? (entry.additions as number) : 0,
    deletions: Number.isFinite(entry.deletions) ? (entry.deletions as number) : 0,
  };
};

/** L1: `summary.diffs` keeps file scalars only; patch bodies never leave the Host. */
export const projectDiffSummary = (record: MessageRecord): MessageRecord => {
  const diffs = record.info?.summary?.diffs;
  if (!Array.isArray(diffs)) return record;
  const slim = diffs.map(projectDiffEntry).filter(Boolean);
  return {
    ...record,
    info: { ...record.info, summary: { ...record.info.summary, diffs: slim, diffCount: slim.length, hasDiffs: slim.length > 0 } },
  };
};

const TOOL_INPUT_KEYS = [
  'path', 'filePath', 'file_path', 'pattern', 'glob', 'include', 'exclude', 'query', 'target', 'command',
  'offset', 'limit', 'description', 'subagent_type', 'subagentType', 'agent', 'subagent', 'name', 'id',
];

const pickLocators = (value: unknown, keys: string[]): Json | undefined => {
  if (!isPlainObject(value)) return undefined;
  const out: Json = {};
  for (const key of keys) {
    const field = value[key];
    if (typeof field === 'string' && field.trim()) out[key] = field.trim().slice(0, 240);
    else if (typeof field === 'number' && Number.isFinite(field)) out[key] = field;
  }
  return Object.keys(out).length ? out : undefined;
};

const identity = (part: Json): Json => {
  const out: Json = {};
  for (const key of ['id', 'sessionID', 'messageID']) if (part[key] !== undefined) out[key] = part[key];
  return out;
};

const slimPart = (part: Json, userRow: boolean): Json => {
  if (part.type === 'file') {
    const url = typeof part.url === 'string' && part.url.startsWith('data:') ? part.url : '';
    const comma = url.indexOf(',');
    const out: Json = { ...identity(part), type: 'file', slim: true };
    for (const key of ['mime', 'filename', 'size', 'width', 'height', 'byteSize']) if (part[key] !== undefined) out[key] = part[key];
    if (comma > 0) out.byteSize = Buffer.byteLength(url.slice(comma + 1), url.slice(0, comma).endsWith(';base64') ? 'base64' : 'utf8');
    return out;
  }
  if (userRow) return part;
  if (part.type === 'reasoning') {
    return { ...identity(part), type: 'reasoning', ...(part.time === undefined ? {} : { time: part.time }), slim: true };
  }
  if (part.type !== 'tool') return part;
  const state = isPlainObject(part.state) ? part.state : undefined;
  const input = pickLocators(state?.input, TOOL_INPUT_KEYS);
  const metadata = pickLocators(state?.metadata, ['sessionId', 'sessionID', 'name', 'additions', 'deletions']);
  const out: Json = { ...identity(part), type: 'tool', slim: true };
  for (const key of ['callID', 'tool']) if (part[key] !== undefined) out[key] = part[key];
  if (state) {
    out.state = {
      ...(state.status === undefined ? {} : { status: state.status }),
      ...(state.title === undefined ? {} : { title: state.title }),
      ...(state.time === undefined ? {} : { time: state.time }),
      ...(input ? { input } : {}),
      ...(metadata ? { metadata } : {}),
    };
  }
  return out;
};

export const projectSlimRecord = (record: MessageRecord): MessageRecord => {
  const summarized = projectDiffSummary(record);
  const userRow = (record.info.clientRole ?? record.info.role) === 'user';
  return { ...summarized, parts: summarized.parts.map((part) => (isPlainObject(part) ? slimPart(part, userRow) : part)) };
};

export const stripReasoning = (record: MessageRecord): MessageRecord => ({
  ...record,
  parts: record.parts.filter((part) => part?.type !== 'reasoning'),
});
