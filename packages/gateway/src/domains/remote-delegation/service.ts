import crypto from 'node:crypto';
import os from 'node:os';
import { runHostFile, validHostFile, type FileTool, type HostFileInput } from '../remote-hosts/host-files.ts';
import { checkSelection, readEngines, targetEngine, terminalSelection, type Selection } from './models.ts';
import { engineProvider } from '../../runtime/agent-turn.ts';
import { isDelegationEngine } from './types.ts';
import { imageArtifacts, maxDelegationBody, promptFiles, validImages, type ImageArtifact } from './images.ts';
import { GatewayHttpError } from '../../core/errors.ts';
import type { GatewayRouter, RouteContext, RouteTier } from '../../core/router.ts';
import { body as readBody, json, route } from '../workspace/http.ts';
import { createRemoteDelegationStore, isTerminalStatus, type SettleInput } from './store.ts';
import type {
  DelegateInput,
  DelegationCaller,
  DelegationListFilter,
  DelegationMode,
  DelegationParentKind,
  DelegationReport,
  DelegationStatus,
  DelegationWaitMode,
  FleetHostNodeLike,
  HostExecRequestInput,
  HostExecResultLike,
  ListFleetOptions,
  LocalOpenCodeClientLike,
  RemoteDelegationPorts,
  RemoteDelegationRecord,
  RemoteDelegationService,
  RemoteDelegationTarget,
  RemoteTaskLeaseLike,
} from './types.ts';

type Json = Record<string, unknown>;

const DEFAULT_POLL_INTERVAL_MS = 2_500;
const DEFAULT_WAIT_CHUNK_MS = 25_000;
const DEFAULT_SYNC_TIMEOUT_MS = 600_000;
const MAX_REPLY_CHARS = 16_000;
const MAX_TRANSIENT_FAILURES = 20;
const MAX_PROMPT_CHARS = 50_000;
const MAX_COMMAND_CHARS = 8_192;
const CANCEL_SETTLE_GRACE_MS = 2_000;
const LEGACY_STATUSES = new Set([404, 405, 501]);
const TERMINAL_CODES = new Set([
  'remote_instance_mismatch',
  'remote_authorization_required',
  'remote_incompatible',
  'local_delegation_unavailable',
  'host_not_found',
]);
const ASSISTANT_PENDING_STATUSES = new Set(['running', 'streaming', 'pending', 'queued']);
const PARENT_KINDS: ReadonlyArray<DelegationParentKind> = ['session', 'assistant', 'api'];
const DELEGATION_STATUSES: ReadonlyArray<DelegationStatus> = [
  'pending',
  'running',
  'waiting_input',
  'completed',
  'failed',
  'cancelled',
];
const JSON_HEADERS = { 'content-type': 'application/json' };
const enc = encodeURIComponent;

const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;
// eslint-disable-next-line no-control-regex
const hasControlChars = (value: string): boolean => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);

const httpError = (status: number, code: string, message: string = code, details?: unknown) =>
  new GatewayHttpError({ status, code, message, details });

// Provider errors and markdown replies may echo an attachment URL into otherwise textual fields.
const withoutInlineImages = (value: string) => value.replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[image]');

class RemoteHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteHttpError';
  }
}

interface ErrorInfo {
  readonly status?: number;
  readonly code?: string;
  readonly message: string;
}

const errorInfo = (error: unknown): ErrorInfo => {
  if (error && typeof error === 'object') {
    const candidate = error as { status?: unknown; code?: unknown; message?: unknown };
    return {
      ...(typeof candidate.status === 'number' ? { status: candidate.status } : {}),
      ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
      message: typeof candidate.message === 'string' ? candidate.message : String(error),
    };
  }
  return { message: String(error) };
};

const isAbortError = (error: unknown): boolean =>
  Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError';

const toHttpError = (error: unknown, fallbackCode: string): GatewayHttpError => {
  if (error instanceof GatewayHttpError) return error;
  if (isAbortError(error)) return httpError(499, 'delegation_aborted', 'The request was aborted.');
  const info = errorInfo(error);
  const status = info.status !== undefined && info.status >= 400 && info.status < 500 ? info.status : 502;
  return httpError(error instanceof RemoteHttpError ? 502 : status, info.code ?? fallbackCode, info.message);
};

function launchError(error: unknown, images: DelegateInput['images']) {
  if (!images?.length || isAbortError(error)) return error;
  const { message, code, status } = errorInfo(error);
  if (images.some(image => message.includes(image.data) || code?.includes(image.data)) || withoutInlineImages(message) !== message) {
    return httpError(status && status >= 400 && status < 500 ? status : 502, 'delegation_image_rejected', 'Target rejected the image request.');
  }
  return error;
}

const isTerminalFailure = (info: ErrorInfo): boolean =>
  (info.status !== undefined && [401, 403, 404].includes(info.status)) ||
  (info.code !== undefined && TERMINAL_CODES.has(info.code));

const terminalFailureCode = (info: ErrorInfo): string => {
  if (info.code) return info.code;
  if (info.status === 404) return 'remote_not_found';
  if (info.status === 401 || info.status === 403) return 'remote_unauthorized';
  return 'remote_error';
};

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

let lastMessageTs = 0;
let messageCounter = 0;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Time-ordered `msg_` identifier so the remote can compare "after this message" lexicographically. */
export function newMessageId(): string {
  const now = Date.now();
  if (now !== lastMessageTs) {
    lastMessageTs = now;
    messageCounter = 0;
  }
  messageCounter += 1;
  const stamp = (BigInt(now) * 0x1000n + BigInt(messageCounter)).toString(16).padStart(12, '0').slice(-12);
  const random = Array.from(crypto.randomBytes(14), (byte) => BASE62[byte % 62]).join('');
  return `msg_${stamp}${random}`;
}

const newDelegationId = (): string => `dlg_${crypto.randomUUID().replace(/-/g, '')}`;

const withHeader = (hubName: string, delegationId: string, prompt: string): string => {
  const name = hubName.replace(/["\r\n]+/g, ' ').trim() || 'hub';
  return `[Yuri Remote Delegation from "${name}" | delegationId=${delegationId}]\nYou are acting as a remote subagent on this machine. Complete the task and provide a concise, structured final report.\n\n${prompt}`;
};

const unwrapSession = (payload: unknown): Json => {
  if (!isRecord(payload)) return {};
  if (isRecord(payload.data) && !payload.id) return payload.data;
  return payload;
};

const rowsOf = (payload: unknown, ...keys: string[]): Json[] => {
  const list = Array.isArray(payload)
    ? payload
    : isRecord(payload)
      ? [...keys, 'data'].map((key) => payload[key]).find((value) => Array.isArray(value))
      : undefined;
  return Array.isArray(list) ? list.filter(isRecord) : [];
};

const textOfContent = (content: unknown): string => {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
};

interface NormalizedMessage {
  readonly artifacts: ImageArtifact[];
  readonly id?: string;
  readonly role: string;
  readonly completed: boolean;
  readonly error?: string;
  readonly text: string;
}

const errorText = (error: unknown): string => {
  if (typeof error === 'string') return error;
  if (isRecord(error)) {
    const data = isRecord(error.data) ? error.data : {};
    return str(data.message) ?? str(error.message) ?? str(error.name) ?? 'Remote assistant error';
  }
  return 'Remote assistant error';
};

const normalizeMessage = (row: Json): NormalizedMessage => {
  const info = isRecord(row.info) ? row.info : row;
  const time = isRecord(info.time) ? info.time : {};
  const id = str(info.id) ?? str(row.id);
  const text =
    textOfContent(row.parts) || textOfContent(info.parts) || textOfContent(row.content) || textOfContent(info.content) ||
    textOfContent(info.text) || textOfContent(row.text);
  return {
    ...(id ? { id } : {}),
    role: str(info.role) ?? str(info.type) ?? '',
    artifacts: id ? imageArtifacts(id, row.files ?? info.files ?? row.parts) : [],
    completed: typeof time.completed === 'number' && time.completed > 0,
    ...(info.error ? { error: errorText(info.error) } : {}),
    text,
  };
};

interface MessageAnalysis {
  readonly artifacts: ImageArtifact[];
  readonly reply: string;
  readonly messageID?: string;
  readonly error?: string;
}

/** First assistant reply after `since` that is completed or errored, else undefined (still in progress). */
const analyzeMessages = (rows: Json[], since?: string): MessageAnalysis | undefined => {
  let messages = rows.map(normalizeMessage);
  const first = messages[0]?.id;
  const last = messages[messages.length - 1]?.id;
  if (first && last && first > last) messages = [...messages].reverse();
  const assistants = messages.filter((message) => message.role === 'assistant' && (!since || (message.id && message.id > since)));
  const latest = assistants[assistants.length - 1];
  if (!latest) return undefined;
  const reply = [...assistants].reverse().find((message) => message.text)?.text ?? '';
  const artifacts = assistants.flatMap(message => message.artifacts);
  if (latest.error) return { reply, artifacts, error: latest.error, ...(latest.id ? { messageID: latest.id } : {}) };
  if (!latest.completed) return undefined;
  return { reply, artifacts, ...(latest.id ? { messageID: latest.id } : {}) };
};

const readJson = async (res: Response): Promise<unknown> => {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
};

const discard = async (res: Response): Promise<void> => {
  try {
    await res.body?.cancel();
  } catch {
    // body already consumed
  }
};

const ensureOk = async (res: Response): Promise<void> => {
  if (res.ok) return;
  const payload = await readJson(res);
  const info = isRecord(payload) ? payload : {};
  throw new RemoteHttpError(
    res.status,
    str(info.code),
    str(info.error) ?? str(info.message) ?? `Remote responded with HTTP ${res.status}`,
  );
};

interface WaitResponse {
  readonly status: number;
  readonly body?: Json;
}

type SessionModel = { providerID: string; id: string; variant?: string };

interface AgentApi {
  session(sessionID: string, signal?: AbortSignal): Promise<Json>;
  switchModel(sessionID: string, model: SessionModel, signal?: AbortSignal): Promise<void>;
  readonly lease?: RemoteTaskLeaseLike;
  readonly target?: RemoteDelegationTarget;
  createSession(
    input: { directory: string; title?: string; metadata: Json; model?: SessionModel },
    signal?: AbortSignal,
  ): Promise<{ id: string }>;
  prompt(
    sessionId: string,
    input: { id: string; text: string; images?: DelegateInput['images'] },
    signal?: AbortSignal,
    options?: { tolerateConflict?: boolean },
  ): Promise<void>;
  interrupt(sessionId: string, signal?: AbortSignal): Promise<void>;
  activeSessions(signal?: AbortSignal): Promise<Set<string>>;
  message?(sessionID: string, messageID: string, signal: AbortSignal): Promise<unknown>;
  messages(sessionId: string, signal?: AbortSignal): Promise<Json[]>;
  wait(
    sessionId: string,
    query: { sinceMessageID?: string; timeoutMs: number; directory?: string },
    signal?: AbortSignal,
  ): Promise<WaitResponse>;
  home(signal?: AbortSignal): Promise<string | undefined>;
  listAssistants(signal?: AbortSignal): Promise<Json[]>;
  sendAssistant(assistantId: string, input: { messageID: string; text: string; images?: DelegateInput['images'] }, signal?: AbortSignal, checkStop?: () => void): Promise<void>;
  assistantMessages(assistantId: string, signal?: AbortSignal): Promise<Json[]>;
  abortAssistant(assistantId: string, signal?: AbortSignal): Promise<void>;
  release(): void;
}

const activeFrom = (payload: unknown): Set<string> => {
  const active = new Set<string>();
  const source = isRecord(payload) && isRecord(payload.data) ? payload.data : payload;
  if (Array.isArray(source)) {
    for (const entry of source) {
      if (typeof entry === 'string' && entry) active.add(entry);
      else if (isRecord(entry)) {
        const id = str(entry.id) ?? str(entry.sessionID);
        if (id) active.add(id);
      }
    }
  } else if (isRecord(source)) {
    for (const [id, state] of Object.entries(source)) {
      if (id && (state === true || (isRecord(state) && state.type === 'running'))) active.add(id);
    }
  }
  return active;
};

function sessionModel(selection: Selection): SessionModel {
  return { providerID: selection.model.providerID, id: selection.model.modelID, ...(selection.variant ? { variant: selection.variant } : {}) };
}

function confirmedModel(session: Json, expected?: SessionModel): SessionModel {
  const model = session.model;
  if (!isRecord(model) || typeof model.providerID !== 'string' || typeof model.id !== 'string' ||
      (expected && (model.providerID !== expected.providerID || model.id !== expected.id))) {
    throw httpError(409, 'delegation_engine_mismatch', 'Target session did not confirm the requested model. No prompt sent.');
  }
  return { providerID: model.providerID, id: model.id };
}

const createdSessionId = (payload: unknown, model?: SessionModel): string => {
  if (model) confirmedModel(unwrapSession(payload), model);
  const id = str(unwrapSession(payload).id);
  if (!id) throw new RemoteHttpError(502, 'remote_response_invalid', 'Remote session response had no id.');
  return id;
};

/** Raw HTTP over one authenticated, authority-fenced task lease; paths mirror the OpenCode v2 SDK routes. */
function remoteApi(lease: RemoteTaskLeaseLike): AgentApi {
  const withSignal = (init: RequestInit, signal?: AbortSignal): RequestInit => (signal ? { ...init, signal } : init);
  const post = (path: string, payload: unknown, signal?: AbortSignal) =>
    lease.request(
      path,
      withSignal({ method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload ?? {}) }, signal),
      { longRunning: true },
    );
  const get = (path: string, signal?: AbortSignal, longRunning = false) =>
    lease.request(path, withSignal({ method: 'GET' }, signal), longRunning ? { longRunning: true } : undefined);

  return {
    target: lease.target,
    lease,

    async createSession(input, signal) {
      const res = await post(
        '/api/session',
        {
          ...(input.title ? { title: input.title } : {}),
          ...(input.model ? { model: input.model } : {}),
          location: { directory: input.directory },
          metadata: input.metadata,
        },
        signal,
      );
      await ensureOk(res);
      return { id: createdSessionId(await readJson(res), input.model) };
    },
    async session(sessionID, signal) {
      const res = await get(`/api/session/${enc(sessionID)}`, signal);
      await ensureOk(res);
      return unwrapSession(await readJson(res));
    },
    async switchModel(sessionID, model, signal) {
      const res = await post(`/api/session/${enc(sessionID)}/model`, { model }, signal);
      await ensureOk(res);
      await discard(res);
    },
    async prompt(sessionId, input, signal, options) {
      const res = await post(
        `/api/session/${enc(sessionId)}/prompt`,
        {
          id: input.id,
          text: input.text,
          ...promptFiles(input.images),
          delivery: 'steer',
        },
        signal,
      );
      if (options?.tolerateConflict && res.status === 409) return discard(res);
      await ensureOk(res);
      await discard(res);
    },

    async interrupt(sessionId, signal) {
      let res = await post(`/api/session/${enc(sessionId)}/interrupt`, {}, signal);
      if (res.status === 404 || res.status === 405) {
        await discard(res);
        res = await post(`/api/session/${enc(sessionId)}/abort`, {}, signal);
        // Both routes missing: nothing addressable is left to stop.
        if (res.status === 404 || res.status === 405) return discard(res);
      }
      await ensureOk(res);
      await discard(res);
    },

    async activeSessions(signal) {
      const res = await get('/api/session/active', signal);
      await ensureOk(res);
      return activeFrom(await readJson(res));
    },

    // Exact reads on a Gateway return the projected { info, parts } envelope.
    message: (sessionID, messageID, signal) => lease.json(`/api/session/${enc(sessionID)}/message/${enc(messageID)}`, { signal }),
    async messages(sessionId, signal) {
      const res = await get(`/api/session/${enc(sessionId)}/message?limit=10&order=desc`, signal);
      await ensureOk(res);
      return rowsOf(await readJson(res), 'messages');
    },

    async wait(sessionId, query, signal) {
      const params = new URLSearchParams({ timeoutMs: String(query.timeoutMs) });
      if (query.sinceMessageID) params.set('sinceMessageID', query.sinceMessageID);
      if (query.directory) params.set('directory', query.directory);
      const res = await get(`/api/yuri/sessions/${enc(sessionId)}/wait?${params}`, signal, true);
      if (LEGACY_STATUSES.has(res.status)) {
        await discard(res);
        return { status: res.status };
      }
      await ensureOk(res);
      const payload = await readJson(res);
      return { status: res.status, ...(isRecord(payload) ? { body: payload } : {}) };
    },

    async home(signal) {
      try {
        const res = await get('/api/fs/home', signal);
        if (!res.ok) return await discard(res).then(() => undefined);
        const payload = await readJson(res);
        if (typeof payload === 'string') return str(payload);
        return isRecord(payload) ? (str(payload.home) ?? str(payload.path) ?? str(payload.directory)) : undefined;
      } catch (error) {
        if (isAbortError(error)) throw error;
        return undefined;
      }
    },

    async listAssistants(signal) {
      const res = await get('/api/yuri/assistants/snapshot', signal);
      await ensureOk(res);
      return rowsOf(await readJson(res), 'assistants');
    },

    async sendAssistant(assistantId, { messageID, text, images }, signal, checkStop) {
      const base = `/api/yuri/assistants/${enc(assistantId)}`;
      const parts: Json[] = [{ type: 'text', text }];
      const uploads: string[] = [];
      try {
        for (const image of images ?? []) {
          const path = `${base}/contact/attachments/uploads/${enc(messageID)}_${uploads.length}`;
          const response = await lease.request(path, withSignal({
            method: 'PUT', headers: { 'content-type': image.mime }, body: Buffer.from(image.data, 'base64'),
          }, signal));
          await ensureOk(response);
          uploads.push(path);
          const file = await readJson(response);
          if (!isRecord(file) || !str(file.attachmentID) || file.mime !== image.mime) throw httpError(502, 'invalid_attachment_receipt');
          parts.push({ type: 'file', attachmentID: file.attachmentID });
          checkStop?.();
        }
        const res = await post(`${base}/messages`, uploads.length ? { messageID, parts } : { messageID, text }, signal);
        await ensureOk(res);
        await discard(res);
      } catch (error) {
        await Promise.allSettled(uploads.map(path => lease.request(path, { method: 'DELETE' }).then(discard)));
        throw error;
      }
    },

    async assistantMessages(assistantId, signal) {
      const res = await get(`/api/yuri/assistants/${enc(assistantId)}/contact/messages?limit=20`, signal);
      await ensureOk(res);
      return rowsOf(await readJson(res), 'messages');
    },

    async abortAssistant(assistantId, signal) {
      const res = await post(`/api/yuri/assistants/${enc(assistantId)}/session/abort`, {}, signal);
      if (res.status === 404 || res.status === 405) return discard(res);
      await ensureOk(res);
      await discard(res);
    },

    release: () => lease.release(),
  };
}

/** Hub-local delegation through the in-process OpenCode v2 SDK client. */
function localApi(client: LocalOpenCodeClientLike): AgentApi {
  const unsupported = (): never => {
    throw httpError(501, 'local_assistant_delegation_unsupported', 'Assistant delegation to the local host is not supported.');
  };
  const options = (signal?: AbortSignal) => (signal ? { signal } : undefined);
  const message = client.session.message;
  return {
    async session(sessionID, signal) {
      if (!client.session.get) throw httpError(501, 'delegation_engine_unavailable');
      return unwrapSession(await client.session.get({ sessionID }, options(signal)));
    },
    async switchModel(sessionID, model, signal) {
      if (!client.session.switchModel) throw httpError(501, 'model_switch_unsupported');
      await client.session.switchModel({ sessionID, model }, options(signal));
    },
    message: message && ((sessionID, messageID, signal) => message.get({ sessionID, messageID }, { signal })),
    async createSession(input, signal) {
      const created = await client.session.create(
        {
          location: { directory: input.directory },
          ...(input.model ? { model: input.model } : {}),
          ...(input.title ? { title: input.title } : {}),
          metadata: input.metadata,
        },
        options(signal),
      );
      return { id: createdSessionId(created, input.model) };
    },
    async prompt(sessionId, input, signal, opts) {
      try {
        await client.session.prompt(
          {
            sessionID: sessionId,
            id: input.id,
            text: input.text,
            ...promptFiles(input.images),
            delivery: 'steer',
          },
          options(signal),
        );
      } catch (error) {
        if (!(opts?.tolerateConflict && errorInfo(error).status === 409)) throw error;
      }
    },
    async interrupt(sessionId, signal) {
      await client.session.interrupt({ sessionID: sessionId }, options(signal));
    },
    async activeSessions(signal) {
      return activeFrom(await client.session.active(options(signal)));
    },
    async messages(sessionId, signal) {
      return rowsOf(await client.message.list({ sessionID: sessionId, limit: 10, order: 'desc' }, options(signal)), 'messages');
    },
    // The local gateway has no `/wait` hop; the follower uses the active + messages poll.
    wait: async () => ({ status: 404 }),
    home: async () => os.homedir(),
    listAssistants: async () => unsupported(),
    sendAssistant: async () => unsupported(),
    assistantMessages: async () => unsupported(),
    abortAssistant: async () => unsupported(),
    release: () => {},
  };
}

type Step =
  | { readonly kind: 'running' | 'waiting'; readonly delayMs: number; readonly pendingRequest?: DelegationReport['pendingRequest'] }
  | { readonly kind: 'settled'; readonly outcome: SettleInput }
  | { readonly kind: 'stopped' };

interface FollowerState {
  readonly lifetime: AbortController;
  iter?: AbortController;
  finishing: boolean;
  done: Promise<void>;
  nudge(): void;
}

class LaunchCancelled extends Error {}

const isSelfNode = (node: FleetHostNodeLike): boolean => node.id === 'self' || node.role === 'hub';

export function createRemoteDelegationService(ports: RemoteDelegationPorts): RemoteDelegationService {
  const store = createRemoteDelegationStore(ports.db);
  const pollIntervalMs = ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const waitChunkMs = ports.waitChunkMs ?? DEFAULT_WAIT_CHUNK_MS;
  const syncTimeoutMs = ports.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;

  let closed = false;
  const followers = new Map<string, FollowerState>();
  const launching = new Map<string, Promise<RemoteDelegationRecord>>();
  const waiters = new Map<string, Set<(record: RemoteDelegationRecord) => void>>();
  const syncHolds = new Map<string, number>();
  const legacyWait = new Set<string>();
  const assistantSignatures = new Map<string, string>();

  const publish = (record: RemoteDelegationRecord | undefined) => {
    if (!record) return;
    try {
      ports.publishEvent?.({
        type: 'yuri:remote-delegation-updated',
        properties: {
          delegation: record,
          delegationId: record.id,
          hostId: record.hostId,
          parentKind: record.parentKind,
          parentId: record.parentId,
        },
        persist: false,
      });
    } catch {
      // Event delivery is best-effort.
    }
  };

  const resolveWaiters = (record: RemoteDelegationRecord | undefined) => {
    if (!record || (!isTerminalStatus(record.status) && record.status !== 'waiting_input')) return;
    const set = waiters.get(record.id);
    if (!set) return;
    waiters.delete(record.id);
    for (const resolve of set) resolve(record);
  };

  const hold = (id: string): (() => void) => {
    syncHolds.set(id, (syncHolds.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (syncHolds.get(id) ?? 1) - 1;
      if (next <= 0) syncHolds.delete(id);
      else syncHolds.set(id, next);
    };
  };

  const waitSettled = (id: string, signal?: AbortSignal, timeoutMs = syncTimeoutMs): Promise<RemoteDelegationRecord> =>
    new Promise<RemoteDelegationRecord>((resolve, reject) => {
      const current = store.getById(id);
      if (!current) return reject(httpError(404, 'delegation_not_found', `Delegation ${id} was not found.`));
      if (isTerminalStatus(current.status) || current.status === 'waiting_input') return resolve(current);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = waiters.get(id);
        set?.delete(onSettled);
        if (set && set.size === 0) waiters.delete(id);
      };
      const onSettled = (record: RemoteDelegationRecord) => {
        cleanup();
        resolve(record);
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(store.getById(id) ?? current);
      }, timeoutMs);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const set = waiters.get(id) ?? new Set();
      set.add(onSettled);
      waiters.set(id, set);
    });

  const settle = async (record: RemoteDelegationRecord, outcome: SettleInput): Promise<void> => {
    const settled = store.markSettled(record.id, outcome);
    if (!settled) return;
    publish(settled);
    resolveWaiters(settled);
    const wake = (settled.status === 'completed' || settled.status === 'failed') && !syncHolds.has(settled.id);
    if (!wake) return;
    try {
      await ports.onDelegationSettled?.(settled);
    } catch {
      // A failing wake-up must not undo the persisted outcome.
    }
  };

  const confirmStop = (id: string) => {
    const confirmed = store.markStopConfirmed(id);
    publish(confirmed);
    resolveWaiters(confirmed);
  };

  const buildOutcome = (
    record: RemoteDelegationRecord,
    input: { reply?: string; error?: string; messageID?: string; failed?: boolean; errorCode?: string; artifacts?: ImageArtifact[]; artifactsUnavailable?: boolean },
  ): SettleInput => {
    const reply = withoutInlineImages(input.reply ?? '');
    const error = input.error && withoutInlineImages(input.error);
    const truncated = reply.length > MAX_REPLY_CHARS;
    const report: DelegationReport = {
      reply: truncated ? reply.slice(0, MAX_REPLY_CHARS) : reply,
      ...(input.artifacts?.length ? { artifacts: input.artifacts } : {}),
      ...(input.artifactsUnavailable ? { artifactsUnavailable: true } : {}),
      ...(input.messageID ? { messageID: input.messageID } : {}),
      ...(error ? { error } : {}),
      durationMs: Math.max(0, Date.now() - record.createdAt),
      ...(truncated ? { truncated: true } : {}),
    };
    if (input.failed || input.error) {
      return {
        status: 'failed',
        report,
        errorCode: input.errorCode ?? 'remote_session_failed',
        errorMessage: error ?? 'Remote delegation failed.',
      };
    }
    return { status: 'completed', report };
  };

  const acquireApi = async (hostId: string, instanceId: string | undefined, signal?: AbortSignal): Promise<AgentApi> => {
    if (hostId === 'self') {
      const client = ports.localOpenCodeClient?.();
      if (!client) {
        throw httpError(501, 'local_delegation_unavailable', 'The local OpenCode client is unavailable for delegation.');
      }
      return localApi(client);
    }
    const lease = await ports.acquireTask(hostId, {
      ...(instanceId ? { instanceId } : {}),
      ...(signal ? { signal } : {}),
    });
    return remoteApi(lease);
  };

  const listModels: RemoteDelegationService['listModels'] = async (host, directory, signal) => {
    const node = await ports.resolveHost(host);
    if (node.annotations.agentAccess === 'off') throw httpError(403, 'host_access_denied');
    if (directory !== undefined && (!str(directory) || directory.length > 4096 || hasControlChars(directory))) {
      throw httpError(400, 'validation_error', 'Invalid target directory.');
    }
    const lease = node.id === 'self' ? undefined : await ports.acquireTask(node.id, { instanceId: node.instanceId, signal });
    try {
      const cwd = directory ?? node.annotations.defaultWorkdir ?? node.projects?.[0]?.path;
      const engines = await readEngines(ports, lease, cwd, signal);
      const external = engines.flatMap(({ id, available, models }) => available && id !== 'opencode'
        ? models.map(model => `${engineProvider(id)}/${model.id}`) : []);
      let models: string[] = [];
      let openCodeCatalogUnavailable = false;
      try {
        models = [...(await ports.catalog(lease, cwd, signal)).keys()].filter(key => !key.startsWith('yuri-cli-'));
      } catch (error) {
        if (!engines.length || errorInfo(error).code !== 'model_catalog_unavailable') throw error;
        openCodeCatalogUnavailable = true;
      }
      return { host: node, models: [...models, ...external], engines, defaultModel: node.annotations.defaultModel,
        ...(openCodeCatalogUnavailable ? { openCodeCatalogUnavailable } : {}) };
    } finally {
      lease?.release();
    }
  };

  async function validateTerminal(api: AgentApi, model: SessionModel, directory?: string, signal?: AbortSignal) {
    const engine = targetEngine(model);
    const catalog = await readEngines(ports, api.lease, directory, signal, engine);
    const target = catalog.find(item => item.id === engine);
    if (!target?.available) throw httpError(409, 'delegation_engine_unavailable', `Target does not offer ${model.providerID}. No prompt sent.`);
    if (!target.models.some(item => item.id === model.id)) {
      throw httpError(409, 'delegation_model_unavailable', 'Target terminal does not offer the requested model. No prompt sent.', {
        suggestions: target.models.slice(0, 5).map(item => `${model.providerID}/${item.id}`),
      });
    }
  }

  async function continueModel(api: AgentApi, record: RemoteDelegationRecord, sessionID: string, selected?: Selection, signal?: AbortSignal) {
    const expected = record.engine;
    const cli = targetEngine(selected?.model);
    const pinned = expected !== undefined && expected !== 'opencode';
    if (pinned) {
      const session = await api.session(sessionID, signal);
      const current = confirmedModel(session);
      if (session.id !== sessionID || targetEngine(current) !== expected) throw httpError(409, 'delegation_engine_mismatch');
      if (!selected) await validateTerminal(api, current, record.directory, signal);
    }
    if (!selected) return;
    const model = sessionModel(selected);
    if (cli) await validateTerminal(api, model, record.directory, signal);
    else checkSelection(await ports.catalog(api.lease, record.directory, signal), selected);
    await api.switchModel(sessionID, model, signal);
    if (cli || pinned) {
      const session = await api.session(sessionID, signal);
      if (session.id !== sessionID) throw httpError(409, 'delegation_engine_mismatch');
      confirmedModel(session, model);
      store.updateRemote(record.id, { engine: cli ?? 'opencode' });
    }
  }

  // ---------------------------------------------------------------- guards

  const assertCallerAllowed = async (caller: DelegationCaller): Promise<void> => {
    if (caller.parentKind === 'session' && ports.isDelegatedSession && (await ports.isDelegatedSession(caller.parentId))) {
      throw httpError(
        403,
        'delegation_recursion_denied',
        'This session was started by a remote delegation and may not delegate or execute on other hosts.',
      );
    }
  };

  const assertAccess = (node: FleetHostNodeLike, need: 'delegate' | 'exec'): void => {
    const access = node.annotations.agentAccess;
    const allowed = need === 'exec' ? access === 'full' : access === 'delegate' || access === 'full';
    if (!allowed) {
      const suggestedOperation = need === 'exec' && access === 'delegate' ? 'delegate' : undefined;
      throw httpError(
        403,
        'host_access_denied',
        suggestedOperation
          ? `Host "${node.annotations.alias ?? node.name}" allows delegation but not direct execution. Use remote delegation for this task.`
          : `Host "${node.annotations.alias ?? node.name}" does not allow agent ${need === 'exec' ? 'direct execution' : 'delegation'} (access: ${access}).`,
        {
          host: node.id,
          access,
          requested: need,
          ...(suggestedOperation ? { suggestedOperation } : {}),
        },
      );
    }
  };

  // ------------------------------------------------------------- host_exec

  const execOnHost = async (
    input: HostExecRequestInput,
    caller: DelegationCaller,
    signal?: AbortSignal,
  ): Promise<HostExecResultLike> => {
    await assertCallerAllowed(caller);
    const command = typeof input.command === 'string' ? input.command : '';
    if (!command.trim() || command.length > MAX_COMMAND_CHARS || command.includes('\0')) {
      throw httpError(400, 'validation_error', `command must be 1..${MAX_COMMAND_CHARS} characters without NUL bytes.`);
    }
    const hostRef = str(input.host);
    if (!hostRef) throw httpError(400, 'validation_error', 'host is required.');
    for (const key of ['timeoutMs', 'maxOutputBytes'] as const) {
      const value = input[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw httpError(400, 'validation_error', `${key} must be a finite number.`);
      }
    }
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.trim() || hasControlChars(input.cwd))) {
      throw httpError(400, 'validation_error', 'cwd must be a non-empty path.');
    }

    const node = await ports.resolveHost(hostRef);
    assertAccess(node, 'exec');
    const payload = {
      command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
    };

    if (isSelfNode(node)) return ports.runLocalExec(payload, signal);
    return await remoteOperation(node, 'exec', payload, signal) as unknown as HostExecResultLike;
  };

  const fileOnHost = async (tool: FileTool, input: HostFileInput, caller: DelegationCaller, signal?: AbortSignal) => {
    await assertCallerAllowed(caller);
    if (!validHostFile(tool, input)) throw httpError(400, 'validation_error', 'Invalid host file arguments.');
    const { host, ...payload } = input;
    const node = await ports.resolveHost(host.trim());
    assertAccess(node, 'exec');
    payload.cwd ??= node.annotations.defaultWorkdir ?? undefined;
    if (isSelfNode(node)) return runHostFile(tool, { ...payload, host: 'self' }, signal);
    const result = await remoteOperation(node, tool, payload, signal);
    const valid = tool === 'write' ? result.bytes === Buffer.byteLength(input.content!)
      : tool === 'edit' ? result.replacements === input.edits!.length
      : typeof result.text === 'string' && typeof result.truncated === 'boolean'
        && (tool !== 'read' || !result.truncated || (typeof result.nextOffset === 'number' && result.nextOffset > (input.offset ?? 1)));
    if (!valid) throw httpError(502, 'remote_response_invalid', `Invalid host_${tool} response.`);
    return result;
  };

  const remoteOperation = async (node: FleetHostNodeLike, tool: FileTool | 'exec', payload: Json, signal?: AbortSignal) => {
    const lease = await ports.acquireTask(node.id, {
      ...(node.instanceId ? { instanceId: node.instanceId } : {}),
      ...(signal ? { signal } : {}),
    });
    try {
      const res = await lease.request(
        `/api/yuri/host/${tool}`,
        { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload), ...(signal ? { signal } : {}) },
        { longRunning: true },
      );
      if (LEGACY_STATUSES.has(res.status)) {
        await discard(res);
        throw httpError(
          501,
          `remote_${tool}_unsupported`,
          `Remote host gateway does not support direct host_${tool} yet; upgrade the remote host or use remote_delegate.`,
        );
      }
      try {
        await ensureOk(res);
      } catch (error) {
        const info = errorInfo(error);
        const status = info.status !== undefined && info.status < 500 ? info.status : 502;
        throw httpError(status, info.code ?? `remote_${tool}_failed`, info.message);
      }
      const result = await readJson(res);
      if (!isRecord(result)) throw httpError(502, 'remote_response_invalid', `Remote host_${tool} returned an invalid response.`);
      return result;
    } finally {
      lease.release();
    }
  };

  // -------------------------------------------------------------- followers

  const stopRemote = async (record: RemoteDelegationRecord, api: AgentApi, signal: AbortSignal): Promise<Step> => {
    try {
      if (record.mode === 'assistant') {
        if (record.remoteAssistantId) await api.abortAssistant(record.remoteAssistantId, signal);
      } else if (record.remoteSessionId) {
        await api.interrupt(record.remoteSessionId, signal);
      }
    } catch (error) {
      // A missing remote session has nothing left to stop.
      if (errorInfo(error).status !== 404) throw error;
    }
    return { kind: 'stopped' };
  };

  const interpretWait = async (
    record: RemoteDelegationRecord,
    body: Json,
    api: AgentApi,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<Step> => {
    const status = str(body.status) ?? '';
    const error = str(body.error);
    const messageID = str(body.messageID);
    if (body.settled === true && ['completed', 'failed', 'idle'].includes(status)) {
      let reply = typeof body.lastReply === 'string' ? body.lastReply : '';
      let artifacts: ImageArtifact[] = [];
      let artifactsUnavailable = false;
      if (record.remoteSessionId && (messageID || (!reply && !error))) {
        try {
          const sessionID = record.remoteSessionId;
          if (messageID && api.message) {
            if (!/^[A-Za-z0-9_:-][A-Za-z0-9._:-]{0,255}$/.test(messageID)) throw httpError(502, 'remote_response_invalid');
            const message = await api.message(sessionID, messageID, signal);
            const row = normalizeMessage(unwrapSession(message));
            if (row.id !== messageID || row.role !== 'assistant') throw httpError(502, 'remote_response_invalid');
            artifacts = row.artifacts;
            reply ||= row.text;
          } else {
            const found = analyzeMessages(await api.messages(sessionID, signal), record.remoteMessageId);
            reply ||= found?.reply ?? '';
            artifacts = found?.artifacts ?? [];
          }
        } catch (readError) {
          if (signal.aborted) throw readError;
          artifactsUnavailable = true;
        }
      }
      return {
        kind: 'settled',
        outcome: buildOutcome(record, {
          reply,
          artifacts, artifactsUnavailable,
          ...(error ? { error } : {}),
          ...(messageID ? { messageID } : {}),
          failed: status === 'failed',
        }),
      };
    }
    const delayMs = Date.now() - startedAt >= waitChunkMs / 2 ? 0 : pollIntervalMs;
    if (status === 'waiting_input') {
      const pending = body.pendingRequest;
      const pendingRequest: DelegationReport['pendingRequest'] = isRecord(pending) && typeof pending.id === 'string' &&
        (pending.kind === 'permission' || pending.kind === 'question')
        ? { kind: pending.kind, id: pending.id.slice(0, 256), summary: (str(pending.summary) ?? '').slice(0, 512) } : undefined;
      return { kind: 'waiting', delayMs: pollIntervalMs, pendingRequest };
    }
    return { kind: 'running', delayMs };
  };

  const followLegacy = async (record: RemoteDelegationRecord, api: AgentApi, signal: AbortSignal): Promise<Step> => {
    const sessionId = record.remoteSessionId!;
    if (ports.observeSession) {
      try {
        const snapshot = await ports.observeSession(api.lease, sessionId, record.remoteMessageId, signal);
        return interpretWait(record, { ...snapshot }, api, signal, Date.now());
      } catch (error) {
        if (!LEGACY_STATUSES.has(errorInfo(error).status ?? 0)) throw error;
      }
    }
    const active = await api.activeSessions(signal);
    if (active.has(sessionId)) return { kind: 'running', delayMs: pollIntervalMs };
    const found = analyzeMessages(await api.messages(sessionId, signal), record.remoteMessageId);
    if (!found) return { kind: 'running', delayMs: pollIntervalMs };
    return {
      kind: 'settled',
      outcome: buildOutcome(record, {
        reply: found.reply,
        artifacts: found.artifacts,
        ...(found.error ? { error: found.error } : {}),
        ...(found.messageID ? { messageID: found.messageID } : {}),
      }),
    };
  };

  const followCoding = async (record: RemoteDelegationRecord, api: AgentApi, signal: AbortSignal): Promise<Step> => {
    if (!record.remoteSessionId) {
      return {
        kind: 'settled',
        outcome: {
          status: 'failed',
          errorCode: 'delegation_incomplete',
          errorMessage: 'The delegation has no remote session to follow.',
        },
      };
    }
    if (!legacyWait.has(record.id)) {
      const startedAt = Date.now();
      const res = await api.wait(
        record.remoteSessionId,
        {
          timeoutMs: waitChunkMs,
          ...(record.remoteMessageId ? { sinceMessageID: record.remoteMessageId } : {}),
          ...(record.directory ? { directory: record.directory } : {}),
        },
        signal,
      );
      if (!LEGACY_STATUSES.has(res.status)) return interpretWait(record, res.body ?? {}, api, signal, startedAt);
      legacyWait.add(record.id);
    }
    return followLegacy(record, api, signal);
  };

  const followAssistant = async (record: RemoteDelegationRecord, api: AgentApi, signal: AbortSignal): Promise<Step> => {
    if (!record.remoteAssistantId || !record.remoteMessageId) {
      return {
        kind: 'settled',
        outcome: {
          status: 'failed',
          errorCode: 'delegation_incomplete',
          errorMessage: 'The delegation has no remote assistant message to follow.',
        },
      };
    }
    const running: Step = { kind: 'running', delayMs: pollIntervalMs };
    const rows = await api.assistantMessages(record.remoteAssistantId, signal);
    const user = rows.find((row) => row.messageID === record.remoteMessageId);
    if (!user) return running;
    const turnID = str(user.turnID);
    const isAssistant = (row: Json) => row.role === 'assistant';
    const replies = turnID ? rows.filter((row) => isAssistant(row) && row.turnID === turnID) : [];
    if (replies.length === 0 || replies.some((row) => ASSISTANT_PENDING_STATUSES.has(String(row.status)))) {
      assistantSignatures.delete(record.id);
      return running;
    }
    replies.sort(
      (left, right) =>
        Number(left.ordinal ?? 0) - Number(right.ordinal ?? 0) || Number(left.bubbleIndex ?? 0) - Number(right.bubbleIndex ?? 0),
    );
    // Bubbles can arrive one after another: require the same reply set on two consecutive polls.
    const signature = replies.map((row) => `${String(row.messageID)}:${String(row.status)}`).join('|');
    if (assistantSignatures.get(record.id) !== signature) {
      assistantSignatures.set(record.id, signature);
      return running;
    }
    assistantSignatures.delete(record.id);
    const failedRow = replies.find((row) => row.status === 'error');
    const reply = replies
      .filter((row) => row.status !== 'error')
      .map((row) => textOfContent(row.parts))
      .filter(Boolean)
      .join('\n\n');
    const lastId = str(replies[replies.length - 1]?.messageID);
    return {
      kind: 'settled',
      outcome: buildOutcome(record, {
        reply,
        artifacts: replies.flatMap(row => typeof row.messageID === 'string' ? imageArtifacts(row.messageID, row.parts) : []),
        ...(failedRow ? { error: textOfContent(failedRow.parts) || 'Remote assistant reported an error.' } : {}),
        ...(lastId ? { messageID: lastId } : {}),
        ...(failedRow ? { errorCode: 'remote_assistant_error' } : {}),
      }),
    };
  };

  const followOnce = async (record: RemoteDelegationRecord, signal: AbortSignal): Promise<Step> => {
    if (record.stopOwed && !record.remoteSessionId && !record.remoteAssistantId) return { kind: 'stopped' };
    const api = await acquireApi(record.hostId, record.target?.instanceId, signal);
    try {
      if (record.stopOwed) return await stopRemote(record, api, signal);
      return record.mode === 'assistant'
        ? await followAssistant(record, api, signal)
        : await followCoding(record, api, signal);
    } finally {
      api.release();
    }
  };

  const failTerminal = async (record: RemoteDelegationRecord, info: ErrorInfo): Promise<void> => {
    const code = terminalFailureCode(info);
    if (record.stopOwed) {
      // The remote can no longer be addressed (gone / re-authorized); the debt cannot be paid.
      await settle(record, { status: 'cancelled', errorCode: code, errorMessage: info.message });
      confirmStop(record.id);
      return;
    }
    await settle(record, { status: 'failed', errorCode: code, errorMessage: info.message });
  };

  const giveUp = async (record: RemoteDelegationRecord, info: ErrorInfo): Promise<void> => {
    const message = `Remote host is unreachable: ${info.message}`;
    // Keep `stop_owed = 1` so the next recovery retries the remote abort.
    await settle(record, {
      status: record.stopOwed ? 'cancelled' : 'failed',
      errorCode: 'remote_unreachable',
      errorMessage: message,
    });
  };

  const runFollower = async (id: string, state: FollowerState): Promise<void> => {
    const life = state.lifetime.signal;
    let failures = 0;
    while (!life.aborted) {
      const record = store.getById(id);
      if (!record || record.status === 'pending' || (isTerminalStatus(record.status) && !record.stopOwed)) {
        state.finishing = true;
        return;
      }
      const iter = new AbortController();
      state.iter = iter;
      const relay = () => iter.abort();
      life.addEventListener('abort', relay, { once: true });
      try {
        const step = await followOnce(record, iter.signal);
        if (iter.signal.aborted) continue;
        failures = 0;
        if (step.kind === 'settled') {
          state.finishing = true;
          await settle(record, step.outcome);
          return;
        }
        if (step.kind === 'stopped') {
          state.finishing = true;
          confirmStop(id);
          return;
        }
        if (step.kind === 'waiting' && (record.status !== 'waiting_input' || record.report?.pendingRequest?.id !== step.pendingRequest?.id)) {
          const blocked = store.markWaitingInput(id, { reply: '', durationMs: Date.now() - record.createdAt, pendingRequest: step.pendingRequest });
          publish(blocked);
          resolveWaiters(blocked);
          if (blocked && !syncHolds.has(id)) await ports.onWaitingInput?.(blocked).catch(() => {
            console.warn('[remote-delegation] could not deliver waiting notification', id);
          });
        }
        if (step.kind === 'running' && record.status === 'waiting_input') publish(store.markRunning(id));
        await sleep(step.delayMs, iter.signal);
      } catch (error) {
        if (life.aborted) return;
        if (iter.signal.aborted) continue;
        const info = errorInfo(error);
        if (isTerminalFailure(info)) {
          state.finishing = true;
          await failTerminal(record, info);
          return;
        }
        failures += 1;
        if (failures > MAX_TRANSIENT_FAILURES) {
          state.finishing = true;
          await giveUp(record, info);
          return;
        }
        await sleep(pollIntervalMs, iter.signal);
      } finally {
        life.removeEventListener('abort', relay);
        state.iter = undefined;
      }
    }
  };

  const startFollower = (id: string): FollowerState | undefined => {
    if (closed) return undefined;
    const current = followers.get(id);
    if (current && !current.finishing) return current;
    const state: FollowerState = {
      lifetime: new AbortController(),
      finishing: false,
      done: Promise.resolve(),
      nudge: () => state.iter?.abort(),
    };
    followers.set(id, state);
    state.done = runFollower(id, state)
      .catch(() => {})
      .finally(() => {
        if (followers.get(id) === state) followers.delete(id);
        legacyWait.delete(id);
        assistantSignatures.delete(id);
      });
    return state;
  };

  // ---------------------------------------------------------------- launch

  const resolveAssistant = async (api: AgentApi, signal?: AbortSignal): Promise<string> => {
    const rows = (await api.listAssistants(signal)).filter((row) => row.enabled !== false && (str(row.id) ?? str(row.assistantID)));
    const pinned = rows.find((row) => Boolean(row.pinned) || (typeof row.pinnedAt === 'number' && row.pinnedAt > 0));
    const chosen = pinned ?? rows[0];
    const id = chosen ? (str(chosen.id) ?? str(chosen.assistantID)) : undefined;
    if (!id) throw httpError(404, 'remote_assistant_unavailable', 'The remote host has no assistant to delegate to.');
    return id;
  };

  const assertNotCancelled = (id: string) => {
    if (store.getById(id)?.stopOwed) throw new LaunchCancelled();
  };

  const runLaunch = async (
    initial: RemoteDelegationRecord,
    hub: { hubId: string; hubName: string },
    signal: AbortSignal | undefined,
    resume: boolean,
    images: DelegateInput['images'],
    modelOpt?: Selection,
  ): Promise<RemoteDelegationRecord> => {
    const id = initial.id;
    let api: AgentApi | undefined;
    try {
      signal?.throwIfAborted();
      api = await acquireApi(initial.hostId, initial.target?.instanceId, signal);
      if (api.target) store.updateRemote(id, { target: api.target });
      const record = store.getById(id) ?? initial;
      const messageId = record.remoteMessageId ?? newMessageId();
      const text = withHeader(hub.hubName, id, record.prompt);

      if (record.mode === 'assistant') {
        const assistantId = record.remoteAssistantId ?? (await resolveAssistant(api, signal));
        store.updateRemote(id, { remoteAssistantId: assistantId, remoteMessageId: messageId });
        assertNotCancelled(id);
        await api.sendAssistant(assistantId, { messageID: messageId, text, images }, signal, () => assertNotCancelled(id));
      } else {
        let directory = record.directory;
        if (!directory) {
          directory = await api.home(signal);
          if (!directory) {
            throw httpError(400, 'directory_required', 'No working directory could be resolved for the remote host; pass `directory`.');
          }
          store.updateRemote(id, { directory });
        }
        let sessionId = record.remoteSessionId;
        if (sessionId) {
          await continueModel(api, record, sessionId, modelOpt, signal);
        } else {
          const cliModel = modelOpt && targetEngine(modelOpt.model) ? sessionModel(modelOpt) : undefined;
          if (cliModel) await validateTerminal(api, cliModel, directory, signal);
          else if (modelOpt || record.parentKind !== 'api' || record.parentId.startsWith('script:')) {
            checkSelection(await ports.catalog(api.lease, directory, signal), modelOpt);
          }
          assertNotCancelled(id);
          const created = await api.createSession(
            {
              directory,
              model: cliModel,
              ...(record.title ? { title: record.title } : {}),
              metadata: {
                yuri: {
                  delegatedFrom: {
                    hubId: hub.hubId,
                    hubName: hub.hubName,
                    parentKind: record.parentKind,
                    parentId: record.parentId,
                    delegationId: id,
                  },
                },
              },
            },
            signal,
          );
          sessionId = created.id;
          store.updateRemote(id, { remoteSessionId: sessionId });
          assertNotCancelled(id);
          if (modelOpt && !cliModel) await api.switchModel(sessionId, sessionModel(modelOpt), signal);
        }
        store.updateRemote(id, { remoteMessageId: messageId });
        assertNotCancelled(id);
        await api.prompt(
          sessionId,
          { id: messageId, text, images },
          signal,
          { tolerateConflict: resume },
        );
      }

      const running = store.markRunning(id);
      publish(running);
      startFollower(id);
      return running ?? store.getById(id) ?? initial;
    } catch (error) {
      if (error instanceof LaunchCancelled) {
        const cancelled = store.markSettled(id, { status: 'cancelled' });
        publish(cancelled);
        confirmStop(id);
        resolveWaiters(store.getById(id));
        throw httpError(409, 'delegation_cancelled', 'The delegation was cancelled before it started.');
      }
      const safeError = launchError(error, images);
      const info = errorInfo(safeError);
      const failed = store.markSettled(id, {
        status: 'failed',
        errorCode: isAbortError(error) ? 'delegation_aborted' : (info.code ?? 'remote_launch_failed'),
        errorMessage: info.message,
      });
      publish(failed);
      resolveWaiters(failed);
      throw toHttpError(safeError, 'remote_launch_failed');
    } finally {
      api?.release();
    }
  };

  const startLaunch = (
    record: RemoteDelegationRecord,
    hub: { hubId: string; hubName: string },
    signal: AbortSignal | undefined,
    resume: boolean,
    images: DelegateInput['images'],
    modelOpt?: Selection,
  ): Promise<RemoteDelegationRecord> => {
    const inflight = launching.get(record.id);
    if (inflight) return inflight;
    const promise = runLaunch(record, hub, signal, resume, images, modelOpt).finally(() => launching.delete(record.id));
    launching.set(record.id, promise);
    return promise;
  };

  // -------------------------------------------------------------- delegate

  const withHold = async <T>(id: string, wait: DelegationWaitMode, task: () => Promise<T>): Promise<T> => {
    const release = wait === 'sync' ? hold(id) : undefined;
    try {
      return await task();
    } finally {
      release?.();
    }
  };

  const finish = async (
    record: RemoteDelegationRecord,
    wait: DelegationWaitMode,
    signal?: AbortSignal,
  ): Promise<RemoteDelegationRecord> => {
    if (wait !== 'sync' || isTerminalStatus(record.status)) return record;
    return waitSettled(record.id, signal);
  };

  const validatePrompt = (value: unknown): string => {
    const prompt = typeof value === 'string' ? value.trim() : '';
    if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
      throw httpError(400, 'validation_error', `prompt must be 1..${MAX_PROMPT_CHARS} characters.`);
    }
    return prompt;
  };

  const validateCaller = (caller: DelegationCaller): void => {
    if (!PARENT_KINDS.includes(caller.parentKind) || !str(caller.parentId)) {
      throw httpError(400, 'validation_error', 'A caller with parentKind and parentId is required.');
    }
  };

  const defaultTitle = (prompt: string): string => {
    const line = (prompt.split('\n').find((entry) => entry.trim()) ?? '').trim();
    return line.length > 80 ? `${line.slice(0, 77)}...` : line;
  };

  const followUp = async (
    input: DelegateInput,
    caller: DelegationCaller,
    prompt: string,
    wait: DelegationWaitMode,
    signal?: AbortSignal,
  ): Promise<RemoteDelegationRecord> => {
    const previous = store.getById(input.delegationId!);
    if (!previous) throw httpError(404, 'delegation_not_found', `Delegation ${input.delegationId} was not found.`);
    if (previous.parentKind !== caller.parentKind || previous.parentId !== caller.parentId) {
      throw httpError(403, 'delegation_forbidden', 'This delegation belongs to another parent.');
    }
    const hostRef = str(input.host);
    if (hostRef) {
      const requested = await ports.resolveHost(hostRef);
      if (requested.id !== previous.hostId) {
        throw httpError(400, 'validation_error', 'host does not match the delegation being continued.');
      }
    }
    const node = await ports.resolveHost(previous.hostId);
    assertAccess(node, 'delegate');
    if (previous.mode === 'assistant' && (input.engine !== undefined || input.model !== undefined)) throw httpError(400, 'assistant_model_fixed');
    if (!isTerminalStatus(previous.status) || launching.has(previous.id)) {
      throw httpError(409, 'delegation_busy', 'The delegation is still running; wait for it or cancel it first.');
    }
    const target = previous.mode === 'assistant' ? previous.remoteAssistantId : previous.remoteSessionId;
    if (!target) {
      throw httpError(409, 'delegation_not_continuable', 'The delegation never reached a remote session to continue.');
    }
    const hub = await ports.getFleet();
    const hubInfo = { hubId: hub.hubId, hubName: hub.self.name };

    return withHold(previous.id, wait, async () => {
      const api = await acquireApi(previous.hostId, previous.target?.instanceId, signal).catch((error) => {
        throw toHttpError(error, 'remote_launch_failed');
      });
      const messageId = newMessageId();
      const text = withHeader(hubInfo.hubName, previous.id, prompt);
      try {
        if (previous.mode === 'assistant') {
          await api.sendAssistant(target, { messageID: messageId, text, images: input.images }, signal);
        } else {
          const changing = input.engine !== undefined && input.engine !== (previous.engine ?? 'opencode');
          if (changing && !input.model) throw httpError(409, 'delegation_engine_mismatch', 'Specify the target model to switch terminals.');
          const selected = input.model === undefined ? undefined : terminalSelection(input.engine, input.model);
          await continueModel(api, previous, target, selected, signal);
          await api.prompt(
            target,
            { id: messageId, text, images: input.images },
            signal,
          );
        }
      } catch (error) {
        throw toHttpError(launchError(error, input.images), 'remote_launch_failed');
      } finally {
        api.release();
      }
      const reopened = store.markRunning(previous.id, { reopen: true, remoteMessageId: messageId, prompt });
      publish(reopened);
      startFollower(previous.id);
      return finish(reopened ?? previous, wait, signal);
    });
  };

  const delegate = async (
    input: DelegateInput,
    caller: DelegationCaller,
    signal?: AbortSignal,
  ): Promise<RemoteDelegationRecord> => {
    validateCaller(caller);
    await assertCallerAllowed(caller);
    if (closed) throw httpError(503, 'delegation_closed', 'The delegation service is shut down.');
    const prompt = validatePrompt(input.prompt);
    if (input.images !== undefined && !validImages(input.images)) {
      throw httpError(400, 'validation_error', 'Expected up to 8 inline PNG, JPEG, GIF or WebP images (8 MiB total).');
    }
    if (input.engine !== undefined && (!isDelegationEngine(input.engine) || input.mode === 'assistant')) {
      throw httpError(400, 'validation_error', 'Specify a supported engine for coding-agent delegation only.');
    }
    const wait: DelegationWaitMode = input.wait === 'sync' ? 'sync' : 'async';

    if (str(input.delegationId)) return followUp(input, caller, prompt, wait, signal);

    const hostRef = str(input.host);
    if (!hostRef) throw httpError(400, 'validation_error', 'host is required.');
    const mode: DelegationMode = input.mode ?? 'coding-agent';
    if (mode !== 'coding-agent' && mode !== 'assistant') {
      throw httpError(400, 'validation_error', 'mode must be "coding-agent" or "assistant".');
    }
    const launchKey = str(input.launchKey) ?? `lk_${crypto.randomUUID()}`;
    if (launchKey.length > 256 || hasControlChars(launchKey)) {
      throw httpError(400, 'validation_error', 'launchKey must be at most 256 characters.');
    }
    if (input.directory !== undefined && (typeof input.directory !== 'string' || input.directory.length > 4096 || hasControlChars(input.directory))) {
      throw httpError(400, 'validation_error', 'directory must be a path of at most 4096 characters.');
    }

    const node = await ports.resolveHost(hostRef);
    assertAccess(node, 'delegate');
    if (mode === 'assistant' && isSelfNode(node)) {
      throw httpError(400, 'validation_error', 'Assistant delegation targets another host; use a coding-agent session locally.');
    }

    const hub = await ports.getFleet();
    const hubInfo = { hubId: hub.hubId, hubName: hub.self.name };

    const existing = store.getByLaunchKey(launchKey);
    if (mode === 'assistant' && input.model !== undefined) throw httpError(400, 'assistant_model_fixed', 'A named assistant uses its configured model. Use coding-agent to specify a model.');
    if (existing && (existing.parentKind !== caller.parentKind || existing.parentId !== caller.parentId ||
      existing.hostId !== node.id || existing.mode !== mode || (input.engine !== undefined && input.engine !== existing.engine))) {
      throw httpError(409, 'launch_key_conflict', 'launchKey belongs to another caller or target.');
    }
    const requested = input.engine ?? (input.model === undefined ? existing?.engine : undefined);
    if (requested !== undefined && !isDelegationEngine(requested)) throw httpError(409, 'delegation_engine_unavailable');
    const modelOpt = mode === 'coding-agent'
      ? terminalSelection(requested, input.model, node.annotations.defaultModel ?? caller.model) : undefined;
    const engine = targetEngine(modelOpt?.model) ?? input.engine;
    if (existing && input.model !== undefined && (engine ?? 'opencode') !== (existing.engine ?? 'opencode')) {
      throw httpError(409, 'launch_key_conflict', 'launchKey belongs to another terminal.');
    }
    let record = existing;
    let resume = false;
    if (!record) {
      const directory =
        mode === 'coding-agent'
          ? (str(input.directory) ?? node.annotations.defaultWorkdir ?? node.projects?.[0]?.path)
          : undefined;
      const title = str(input.title) ?? (mode === 'coding-agent' ? defaultTitle(prompt) : undefined);
      const inserted = store.insertPending({
        id: newDelegationId(),
        launchKey,
        parentKind: caller.parentKind,
        parentId: caller.parentId,
        ...(caller.parentDirectory ? { parentDirectory: caller.parentDirectory } : {}),
        hostId: node.id,
        hostName: node.name,
        engine,
        ...(node.id !== 'self' && node.instanceId ? { target: { hubId: hub.hubId, hostId: node.id, instanceId: node.instanceId } } : {}),
        ...(node.annotations.alias ? { hostAlias: node.annotations.alias } : {}),
        mode,
        ...(directory ? { directory } : {}),
        ...(mode === 'assistant' && str(input.assistantId) ? { remoteAssistantId: str(input.assistantId)! } : {}),
        ...(title ? { title: title.slice(0, 256) } : {}),
        prompt,
      });
      record = inserted.record;
      if (inserted.created) publish(record);
      else resume = true;
    } else {
      resume = true;
    }

    const current = record;
    return withHold(current.id, wait, async () => {
      let latest = store.getById(current.id) ?? current;
      if (latest.status === 'pending') latest = await startLaunch(latest, hubInfo, signal, resume, input.images, modelOpt);
      return finish(latest, wait, signal);
    });
  };

  // ---------------------------------------------------------------- others

  const cancel = async (id: string): Promise<RemoteDelegationRecord> => {
    const record = store.getById(id);
    if (!record) throw httpError(404, 'delegation_not_found', `Delegation ${id} was not found.`);
    if (isTerminalStatus(record.status) && !record.stopOwed) return record;
    if (record.status === 'pending' && !launching.has(id) && !record.remoteSessionId && !record.remoteAssistantId) {
      const cancelled = store.markSettled(id, { status: 'cancelled' });
      publish(cancelled);
      resolveWaiters(cancelled);
      return store.getById(id) ?? record;
    }
    store.requestStop(id);
    // A launch in flight observes `stop_owed` before sending the prompt; a follower handles the rest.
    if (!launching.has(id)) {
      const state = startFollower(id);
      if (state) {
        state.nudge();
        const grace = new AbortController();
        await Promise.race([state.done, sleep(CANCEL_SETTLE_GRACE_MS, grace.signal)]);
        grace.abort();
      }
    }
    return store.getById(id) ?? record;
  };

  const listFleet = async (options: ListFleetOptions = {}): Promise<ReadonlyArray<FleetHostNodeLike>> => {
    const fleet = await ports.getFleet();
    const nodes = [...(options.includeSelf === false ? [] : [fleet.self]), ...fleet.hosts];
    return nodes.filter((node) => {
      const access = node.annotations.agentAccess;
      if (access === 'off') return false;
      if (options.capability === 'exec') return access === 'full';
      if (options.capability === 'delegate') return access === 'delegate' || access === 'full';
      return true;
    });
  };

  const recover = (): number => {
    if (closed) return 0;
    let started = 0;
    for (const record of store.listOpenForRecovery()) {
      if (record.status === 'pending' || followers.has(record.id)) continue;
      if (startFollower(record.id)) started += 1;
    }
    // No launch can be in flight across a restart: a leftover `pending` row is a dangling launch.
    for (const record of store.list({ status: 'pending', limit: 200 })) {
      if (launching.has(record.id)) continue;
      if (record.stopOwed) {
        publish(store.markSettled(record.id, { status: 'cancelled' }));
        confirmStop(record.id);
      } else {
        const failed = store.markSettled(record.id, {
          status: 'failed',
          errorCode: 'launch_interrupted',
          errorMessage: 'The gateway stopped before the remote launch completed.',
        });
        publish(failed);
        resolveWaiters(failed);
      }
    }
    return started;
  };

  const close = async (): Promise<void> => {
    closed = true;
    const active = [...followers.values()];
    for (const state of active) state.lifetime.abort();
    await Promise.allSettled(active.map((state) => state.done));
    followers.clear();
    for (const [id, set] of [...waiters]) {
      const record = store.getById(id);
      if (record) for (const resolve of set) resolve(record);
    }
    waiters.clear();
  };

  // ----------------------------------------------------------------- HTTP

  const requireAuth = (ctx: RouteContext): string | undefined => {
    if (!ctx.auth?.authenticated || ctx.auth.method === 'none' || ctx.auth.method === 'url-token') throw httpError(401, 'unauthorized', 'Authentication required.');
    return ctx.auth.clientId;
  };

  const callerFromBody = (ctx: RouteContext, input: Json): DelegationCaller => {
    const clientId = requireAuth(ctx);
    if (input.parentKind !== undefined || input.parentId !== undefined || input.parentDirectory !== undefined) {
      throw httpError(400, 'validation_error', 'Use the bound fleet helper for session and assistant delegations.');
    }
    return { parentKind: 'api', parentId: clientId ?? 'api' };
  };

  const apiRecord = (ctx: RouteContext) => {
    const caller = callerFromBody(ctx, {});
    const record = store.getById(ctx.params.id!);
    if (!record || record.parentKind !== caller.parentKind || record.parentId !== caller.parentId) {
      throw httpError(404, 'delegation_not_found', 'Delegation not found.');
    }
    return record;
  };

  const register = (router: GatewayRouter, tier?: RouteTier): void => {
    router.get('/api/hosts/:hostId/models', route(async (ctx) => {
      requireAuth(ctx);
      const { host: _host, ...catalog } = await listModels(ctx.params.hostId!, ctx.query.get('directory') ?? undefined, ctx.request.signal);
      return json(catalog);
    }), tier);
    router.get(
      '/api/yuri/delegations',
      route((ctx) => {
        requireAuth(ctx);
        const status = ctx.query.get('status');
        if (status && !DELEGATION_STATUSES.includes(status as DelegationStatus)) {
          throw httpError(400, 'validation_error', 'Unknown delegation status.');
        }
        const limit = ctx.query.get('limit');
        const filter: DelegationListFilter = {
          ...callerFromBody(ctx, {}),
          ...(ctx.query.get('hostId') ? { hostId: ctx.query.get('hostId')! } : {}),
          ...(status ? { status: status as DelegationStatus } : {}),
          ...(limit && Number.isFinite(Number(limit)) ? { limit: Number(limit) } : {}),
        };
        return json({ delegations: store.list(filter) });
      }),
      tier,
    );
    router.get(
      '/api/yuri/delegations/:id',
      route((ctx) => {
        return json({ delegation: apiRecord(ctx) });
      }),
      tier,
    );
    router.post(
      '/api/yuri/delegations',
      route(async (ctx) => {
        const input = await readBody(ctx, maxDelegationBody);
        const caller = callerFromBody(ctx, input);
        const delegation = await delegate(
          {
            prompt: input.prompt as string,
            images: input.images as DelegateInput['images'],
            engine: input.engine as DelegateInput['engine'],
            ...(str(input.host) ? { host: str(input.host)! } : {}),
            ...(input.mode ? { mode: input.mode as DelegationMode } : {}),
            ...(input.wait ? { wait: input.wait as DelegationWaitMode } : {}),
            ...(str(input.directory) ? { directory: str(input.directory)! } : {}),
            ...(str(input.title) ? { title: str(input.title)! } : {}),
            ...(input.model !== undefined ? { model: input.model as DelegateInput['model'] } : {}),
            ...(str(input.assistantId) ? { assistantId: str(input.assistantId)! } : {}),
            ...(str(input.delegationId) ? { delegationId: str(input.delegationId)! } : {}),
            ...(str(input.launchKey) ? { launchKey: str(input.launchKey)! } : {}),
          },
          caller,
          ctx.request.signal,
        );
        return json({ delegation });
      }),
      tier,
    );
    router.post(
      '/api/yuri/delegations/:id/cancel',
      route(async (ctx) => {
        return json({ delegation: await cancel(apiRecord(ctx).id) });
      }),
      tier,
    );
    router.post(
      '/api/hosts/:hostId/exec',
      route(async (ctx) => {
        const input = await readBody(ctx);
        const caller = callerFromBody(ctx, input);
        const result = await execOnHost(
          {
            host: ctx.params.hostId!,
            command: input.command as string,
            ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs as number } : {}),
            ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes as number } : {}),
          },
          caller,
          ctx.request.signal,
        );
        return json(result);
      }),
      tier,
    );
  };

  recover();

  return {
    delegate,
    execOnHost,
    fileOnHost,
    cancel,
    get: (id) => store.getById(id),
    list: (filter) => store.list(filter),
    listFleet,
    listModels,
    register,
    recover,
    close,
  };
}
