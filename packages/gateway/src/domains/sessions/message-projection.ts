/**
 * OpenCode v2 SessionMessageInfo -> Host `{ info, parts }` records, plus the
 * L1 diff summary and slim turn-page projections. Pure: no I/O, no logging.
 */
import { shake } from 'radashi';
import { fleetToolTarget } from '../../../../ui/src/lib/fleetTool.ts';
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
    info.model = shake({ providerID, modelID, variant }, (value) => !value);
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

const fleetLocator = (part: Json, state: Json) => {
  const name = part.tool ?? part.name;
  if (typeof name !== 'string') return;
  const output = state.output ?? state.content?.[0]?.text;
  return fleetToolTarget(name.slice(name.lastIndexOf('.') + 1).toLowerCase(), state.input ?? {}, typeof output === 'string' ? output : '');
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
    const fleetTarget = fleetLocator(part, state);
    out.state = {
      ...(fleetTarget ? { fleetTarget } : {}),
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
  const slimSnap = slimSnapshot(summarized.info?.snapshot);
  const nextInfo = slimSnap ? { ...summarized.info, snapshot: slimSnap } : summarized.info;
  const userRow = (record.info.clientRole ?? record.info.role) === 'user';
  return { ...summarized, info: nextInfo, parts: summarized.parts.map((part) => (isPlainObject(part) ? slimPart(part, userRow) : part)) };
};

export const stripReasoning = (record: MessageRecord): MessageRecord => ({
  ...record,
  parts: record.parts.filter((part) => part?.type !== 'reasoning'),
});

/**
 * Threshold above which a settled tool part's heavy payload (output/content/diff/large input)
 * is deferred via `slim: true` on Relay message pages (`GET /api/session/:id/message`).
 * Small tools stay inline so expanding them needs no extra round trip.
 */
export const RELAY_SLIM_TOOL_THRESHOLD_BYTES = 2048;
export const RELAY_SLIM_SNAPSHOT_FILES_LIMIT = 50;
const RELAY_SLIM_FILE_DATA_THRESHOLD_BYTES = 16 * 1024;
const RELAY_SLIM_INPUT_STRING_LIMIT = 512;

const HEAVY_TOOL_METADATA_KEYS = new Set([
  'diff', 'before', 'after', 'patch', 'output', 'preview', 'content', 'stdout', 'stderr',
]);

const TOOL_FILE_SCALAR_KEYS = [
  'file', 'path', 'filePath', 'file_path', 'relativePath', 'movePath', 'status', 'type', 'additions', 'deletions', 'isBinary',
] as const;

const approxJsonBytes = (value: unknown): number => {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  try {
    const serialized = JSON.stringify(value);
    return serialized ? Buffer.byteLength(serialized, 'utf8') : 0;
  } catch {
    return 0;
  }
};

const isRawAssistantSettled = (row: Json): boolean => {
  const info = isPlainObject(row.info) ? row.info : row;
  const time = isPlainObject(info.time) ? info.time : undefined;
  return (
    (typeof time?.completed === 'number' && Number.isFinite(time.completed))
    || Boolean(str(info.finish) ?? str(info.rawFinish))
    || info.status === 'completed'
    || info.status === 'error'
  );
};

const slimRawDiffSummary = (summary: unknown): Json | undefined => {
  if (!isPlainObject(summary) || !Array.isArray(summary.diffs)) return undefined;
  const slim = summary.diffs.map(projectDiffEntry).filter(Boolean);
  return { ...summary, diffs: slim, diffCount: slim.length, hasDiffs: slim.length > 0 };
};

const slimSnapshot = (snapshot: unknown): Json | undefined => {
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.files)) return undefined;
  if (snapshot.files.length <= RELAY_SLIM_SNAPSHOT_FILES_LIMIT) return undefined;
  const fileCount = typeof snapshot.fileCount === 'number' && Number.isFinite(snapshot.fileCount) && snapshot.fileCount > snapshot.files.length
    ? snapshot.fileCount
    : snapshot.files.length;
  return {
    ...snapshot,
    files: snapshot.files.slice(0, RELAY_SLIM_SNAPSHOT_FILES_LIMIT),
    fileCount,
    filesTruncated: true,
  };
};

const inlineDataPayloadBytes = (entry: Json): { bytes: number; hasInlineUrl: boolean; hasInlineUri: boolean; hasInlineData: boolean } => {
  const url = typeof entry.url === 'string' && entry.url.startsWith('data:') ? entry.url : '';
  const uri = typeof entry.uri === 'string' && entry.uri.startsWith('data:') ? entry.uri : '';
  const data = typeof entry.data === 'string' ? entry.data : '';
  let bytes = 0;
  if (url.length > RELAY_SLIM_FILE_DATA_THRESHOLD_BYTES) {
    const comma = url.indexOf(',');
    bytes = Math.max(bytes, comma > 0
      ? Buffer.byteLength(url.slice(comma + 1), url.slice(0, comma).endsWith(';base64') ? 'base64' : 'utf8')
      : Buffer.byteLength(url, 'utf8'));
  }
  if (uri.length > RELAY_SLIM_FILE_DATA_THRESHOLD_BYTES) {
    const comma = uri.indexOf(',');
    bytes = Math.max(bytes, comma > 0
      ? Buffer.byteLength(uri.slice(comma + 1), uri.slice(0, comma).endsWith(';base64') ? 'base64' : 'utf8')
      : Buffer.byteLength(uri, 'utf8'));
  }
  if (data.length > RELAY_SLIM_FILE_DATA_THRESHOLD_BYTES) {
    bytes = Math.max(bytes, Buffer.byteLength(data, 'base64'));
  }
  return {
    bytes,
    hasInlineUrl: url.length > RELAY_SLIM_FILE_DATA_THRESHOLD_BYTES,
    hasInlineUri: uri.length > RELAY_SLIM_FILE_DATA_THRESHOLD_BYTES,
    hasInlineData: data.length > RELAY_SLIM_FILE_DATA_THRESHOLD_BYTES,
  };
};

const slimRawFileRecord = (entry: unknown, forceFileType = false): unknown => {
  if (!isPlainObject(entry) || entry.slim === true) return entry;
  const info = inlineDataPayloadBytes(entry);
  if (!info.hasInlineUrl && !info.hasInlineUri && !info.hasInlineData) return entry;
  const out: Json = { ...identity(entry), slim: true };
  if (forceFileType || entry.type !== undefined) out.type = entry.type ?? 'file';
  for (const key of ['mime', 'filename', 'name', 'size', 'width', 'height', 'byteSize', 'attachmentID', 'kind']) {
    if (entry[key] !== undefined) out[key] = entry[key];
  }
  if (!info.hasInlineUrl && typeof entry.url === 'string') out.url = entry.url;
  if (!info.hasInlineUri && typeof entry.uri === 'string') out.uri = entry.uri;
  if (entry.source !== undefined) out.source = entry.source;
  if (info.bytes > 0) out.byteSize = info.bytes;
  return out;
};

const slimRawFileList = (files: unknown): { next: unknown[]; savedBytes: number; changed: boolean } => {
  if (!Array.isArray(files)) return { next: [], savedBytes: 0, changed: false };
  let savedBytes = 0;
  let changed = false;
  const next = files.map((entry) => {
    if (!isPlainObject(entry) || entry.slim === true) return entry;
    const info = inlineDataPayloadBytes(entry);
    if (!info.hasInlineUrl && !info.hasInlineUri && !info.hasInlineData) return entry;
    savedBytes += info.bytes || approxJsonBytes(entry);
    changed = true;
    return slimRawFileRecord(entry);
  });
  return { next, savedBytes, changed };
};

const slimToolMetadataFiles = (files: unknown[]): { slimmed: Json[]; savedBytes: number } => {
  let savedBytes = 0;
  const slimmed: Json[] = [];
  for (const entry of files) {
    if (!isPlainObject(entry)) continue;
    const out: Json = {};
    for (const key of TOOL_FILE_SCALAR_KEYS) {
      if (entry[key] !== undefined) out[key] = entry[key];
    }
    for (const heavy of ['before', 'after', 'patch', 'diff'] as const) {
      if (entry[heavy] !== undefined) savedBytes += approxJsonBytes(entry[heavy]);
    }
    if (Object.keys(out).length > 0) slimmed.push(out);
  }
  return { slimmed, savedBytes };
};

const slimRawToolPart = (part: Json): Json => {
  if (part.slim === true) return part;
  const state = isPlainObject(part.state) ? part.state : undefined;
  if (!state) return part;
  const status = str(state.status);
  // Never defer running/pending/streaming tool parts; live turns stay authoritative.
  if (status !== 'completed' && status !== 'error') return part;

  const toolName = (str(part.name) ?? str(part.tool) ?? '').toLowerCase();
  let heavyBytes = approxJsonBytes(state.output) + approxJsonBytes(state.content);

  const slimAttachments = slimRawFileList(state.attachments);
  if (slimAttachments.changed) heavyBytes += slimAttachments.savedBytes;

  let nextMetadata: Json | undefined;
  if (isPlainObject(state.metadata)) {
    let metaChanged = false;
    const outMeta: Json = {};
    for (const [k, v] of Object.entries(state.metadata)) {
      if (HEAVY_TOOL_METADATA_KEYS.has(k)) {
        heavyBytes += approxJsonBytes(v);
        metaChanged = true;
        continue;
      }
      if (k === 'files' && Array.isArray(v)) {
        const { slimmed, savedBytes } = slimToolMetadataFiles(v);
        if (savedBytes > 0) {
          heavyBytes += savedBytes;
          outMeta[k] = slimmed;
          metaChanged = true;
          continue;
        }
      }
      if (k === 'attachments' && Array.isArray(v)) {
        const metaAttachments = slimRawFileList(v);
        if (metaAttachments.changed) {
          heavyBytes += metaAttachments.savedBytes;
          outMeta[k] = metaAttachments.next;
          metaChanged = true;
          continue;
        }
      }
      outMeta[k] = v;
    }
    if (metaChanged) nextMetadata = outMeta;
  }

  let nextInput: Json | undefined;
  if (isPlainObject(state.input)) {
    let inputChanged = false;
    const outInput: Json = {};
    for (const [k, v] of Object.entries(state.input)) {
      // Preserve todowrite todos inline so the task list renders without materialization.
      if (toolName === 'todowrite' && k === 'todos') {
        outInput[k] = v;
        continue;
      }
      if (typeof v === 'string' && v.length > RELAY_SLIM_INPUT_STRING_LIMIT) {
        heavyBytes += Buffer.byteLength(v, 'utf8');
        inputChanged = true;
        continue;
      }
      outInput[k] = v;
    }
    if (inputChanged) nextInput = outInput;
  } else if (typeof state.input === 'string' && state.input.length > RELAY_SLIM_INPUT_STRING_LIMIT) {
    heavyBytes += Buffer.byteLength(state.input, 'utf8');
  }

  if (heavyBytes <= RELAY_SLIM_TOOL_THRESHOLD_BYTES) return part;

  const nextState: Json = {};
  for (const [k, v] of Object.entries(state)) {
    if (k === 'output' || k === 'content') continue;
    if (k === 'attachments' && slimAttachments.changed) {
      nextState.attachments = slimAttachments.next;
      continue;
    }
    if (k === 'metadata' && nextMetadata !== undefined) {
      if (Object.keys(nextMetadata).length > 0) nextState.metadata = nextMetadata;
      continue;
    }
    if (k === 'input') {
      if (nextInput !== undefined) {
        if (Object.keys(nextInput).length > 0) nextState.input = nextInput;
      } else if (typeof v === 'string' && v.length > RELAY_SLIM_INPUT_STRING_LIMIT) {
        // Omit oversized raw input body; exact-fill recovers full input on expand.
      } else {
        nextState.input = v;
      }
      continue;
    }
    nextState[k] = v;
  }
  const fleetTarget = fleetLocator(part, state);
  if (fleetTarget) nextState.fleetTarget = fleetTarget;
  return { ...part, slim: true, state: nextState };
};

const slimRawContentPart = (part: unknown, userRow: boolean): unknown => {
  if (!isPlainObject(part)) return part;
  if (part.type === 'file') {
    return slimRawFileRecord(part, true);
  }
  if (userRow) return part;
  if (part.type === 'reasoning') {
    if (part.slim === true) return part;
    if (typeof part.text !== 'string' || part.text.length === 0) return part;
    const { text: _omitted, ...rest } = part;
    return { ...rest, slim: true };
  }
  if (part.type === 'tool') return slimRawToolPart(part);
  return part;
};

/**
 * Lossless Relay projection for `GET /api/session/:id/message` pages.
 * Defers bulky settled tool outputs, collapsed reasoning bodies, inline file blobs,
 * oversized `snapshot.files` lists, and `summary.diffs` patch bodies to on-demand
 * exact-fill (`GET /api/session/:id/message/:messageID` / `/api/session/:id/diff`
 * / `/api/yuri/sessions/:id/changes`) while preserving the native wire shape and unsettled live turns.
 */
export const slimRelayMessageRow = (row: unknown): unknown => {
  if (!isPlainObject(row)) return row;
  if (isPlainObject(row.info) && Array.isArray(row.parts)) {
    const role = str(row.info.clientRole) ?? str(row.info.role) ?? str(row.info.type);
    const userRow = role === 'user';
    const settledAssistant = role === 'assistant' && isRawAssistantSettled(row);
    const slimSummary = (userRow || settledAssistant) ? slimRawDiffSummary(row.info.summary) : undefined;
    const slimSnap = settledAssistant ? slimSnapshot(row.info.snapshot) : undefined;
    const nextInfo = slimSummary || slimSnap
      ? {
          ...row.info,
          ...(slimSummary ? { summary: slimSummary } : {}),
          ...(slimSnap ? { snapshot: slimSnap } : {}),
        }
      : row.info;
    if (!userRow && !settledAssistant) return (slimSummary || slimSnap) ? { ...row, info: nextInfo } : row;
    let changed = Boolean(slimSummary || slimSnap);
    const nextParts = row.parts.map((part) => {
      const next = slimRawContentPart(part, userRow);
      if (next !== part) changed = true;
      return next;
    });
    return changed ? { ...row, info: nextInfo, parts: nextParts } : row;
  }

  const type = str(row.type) ?? str(row.role);
  if (type === 'user') {
    const slimSummary = slimRawDiffSummary(row.summary);
    const slimFiles = slimRawFileList(row.files);
    let contentChanged = false;
    const nextContent = Array.isArray(row.content)
      ? row.content.map((part) => {
        const next = slimRawContentPart(part, true);
        if (next !== part) contentChanged = true;
        return next;
      })
      : row.content;
    if (!slimSummary && !slimFiles.changed && !contentChanged) return row;
    return {
      ...row,
      ...(slimSummary ? { summary: slimSummary } : {}),
      ...(slimFiles.changed ? { files: slimFiles.next } : {}),
      ...(contentChanged ? { content: nextContent } : {}),
    };
  }
  if (type !== 'assistant' || !isRawAssistantSettled(row)) return row;
  const slimSummary = slimRawDiffSummary(row.summary);
  const slimSnap = slimSnapshot(row.snapshot);
  let changed = Boolean(slimSummary || slimSnap);
  const nextContent = Array.isArray(row.content)
    ? row.content.map((part) => {
      const next = slimRawContentPart(part, false);
      if (next !== part) changed = true;
      return next;
    })
    : row.content;
  if (!changed) return row;
  return {
    ...row,
    ...(slimSummary ? { summary: slimSummary } : {}),
    ...(slimSnap ? { snapshot: slimSnap } : {}),
    ...(Array.isArray(row.content) ? { content: nextContent } : {}),
  };
};

const isReasoningPart = (part: unknown) => isPlainObject(part) && part.type === 'reasoning';

/** `includeReasoning=false` on `GET /api/session/:id/message`: drops reasoning parts from both row shapes. */
export const stripReasoningFromMessagePage = (payload: unknown): unknown => {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return payload;
  let changed = false;
  const data = payload.data.map((row) => {
    if (!isPlainObject(row)) return row;
    const key = Array.isArray(row.parts) ? 'parts' : Array.isArray(row.content) ? 'content' : null;
    if (!key || !(row[key] as unknown[]).some(isReasoningPart)) return row;
    changed = true;
    return { ...row, [key]: (row[key] as unknown[]).filter((part) => !isReasoningPart(part)) };
  });
  return changed ? { ...payload, data } : payload;
};

export const slimRelayMessagePage = (payload: unknown): unknown => {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return payload;
  let changed = false;
  const data = payload.data.map((row) => {
    const next = slimRelayMessageRow(row);
    if (next !== row) changed = true;
    return next;
  });
  return changed ? { ...payload, data } : payload;
};
