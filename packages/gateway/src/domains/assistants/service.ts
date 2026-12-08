import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { CanonicalEventBus, type CanonicalEventBusService } from '../../core/event-bus.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import { executionTargetKey, rejectTarget, resolveExecutionTarget } from './execution-target.ts';
import { AssistantsPorts, type AssistantsPortsData } from './ports.ts';
import { createProgressiveTools } from './progressive-tools.ts';
import { ensureAssistantSchema } from './schema.ts';
import { httpError, invalid, isPlainObject, newId, notFound, optionalText, requireText, sha256 } from './support.ts';

export const SETTLE_ERROR_TEXT = 'oc.settle.error';
export const CHANNEL_TURN_PREFIXES = ['channel:', 'weixin:'] as const;
export const isChannelTurn = (turnId: string) => CHANNEL_TURN_PREFIXES.some((p) => turnId.startsWith(p));

const MAX_ASSISTANTS = 100;
export const ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const HISTORY_WINDOW = 40;

interface AssistantRow {
  assistant_id: string;
  revision: number;
  enabled: number;
  name: string;
  default_prompt: string;
  workspace_path: string | null;
  provider_id: string;
  model_id: string;
  agent: string | null;
  variant: string | null;
  mode: string;
  current_session_id: string | null;
  session_generation: number;
  created_at: number;
  updated_at: number;
  tombstone_at: number | null;
  avatar_seed: string | null;
  pinned_at: number | null;
}

interface MessageRow {
  message_id: string;
  assistant_id: string;
  role: string;
  turn_id: string;
  bubble_index: number;
  created_at: number;
  ordinal: number;
  status: string;
  from_assistant_id: string | null;
  from_assistant_name: string | null;
}

export interface ContactMessage {
  readonly messageID: string;
  readonly assistantID: string;
  readonly role: string;
  readonly turnID: string;
  readonly bubbleIndex: number;
  readonly createdAt: number;
  readonly ordinal: number;
  readonly status: string;
  readonly parts: Array<Record<string, unknown>>;
  readonly fromAssistantID?: string;
  readonly fromAssistantName?: string;
}

function validateParts(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) throw invalid('parts must be a non-empty array', 'parts');
  return value.map((part) => {
    if (isPlainObject(part)) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0 && part.text.length <= 200_000) {
        return { type: 'text', text: part.text };
      }
      if (part.type === 'file' && typeof part.attachmentID === 'string' && part.attachmentID) {
        return { type: 'file', attachmentID: part.attachmentID };
      }
    }
    throw invalid('parts must contain text or attachment references', 'parts');
  });
}

export function makeAssistantsService(
  config: GatewayConfigData,
  db: SqliteDb,
  bus: CanonicalEventBusService,
  ports: AssistantsPortsData,
  clock: () => number = Date.now,
) {
  ensureAssistantSchema(db, clock());

  const turns = new Map<string, Set<{ turnId: string; controller: AbortController }>>();
  const lanes = new Map<string, Promise<void>>();
  const turnListeners = new Set<(event: { assistantID: string; turnID: string; phase: 'start' | 'end' }) => void>();
  const pendingShares = new Map<string, Promise<void>>();
  let closed = false;

  const meta = (key: string) => db.prepare('SELECT value FROM assistant_meta WHERE key=?').get<{ value: string }>(key)?.value;
  const revision = () => Number(meta('revision') ?? 0);
  const bump = () => {
    db.prepare("UPDATE assistant_meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision'").run();
    return revision();
  };

  const find = (id: string) => db.prepare('SELECT * FROM assistant_v2 WHERE assistant_id=?').get<AssistantRow>(id);
  const active = (id: string): AssistantRow => {
    const row = find(id);
    if (!row || row.tombstone_at) throw notFound('assistant');
    return row;
  };

  const managedWorkspace = (id: string) => path.join(config.dataDir, 'assistant-workspaces', id);
  const effectiveWorkspace = (row: AssistantRow) => row.workspace_path ?? managedWorkspace(row.assistant_id);
  const resolveWorkspace = (value: string): string => {
    const roots = [
      path.join(config.dataDir, 'assistant-workspaces'),
      ...(ports.allowedRoots?.() ?? [config.opencodeWorkspaceDir]),
    ];
    let real: string;
    try {
      real = fs.realpathSync(value);
    } catch {
      throw invalid('workspacePath must be an existing directory', 'workspacePath');
    }
    const contained = path.isAbsolute(value) && fs.statSync(real).isDirectory() && roots.some((root) => {
      let base = path.resolve(root);
      try {
        base = fs.realpathSync(base);
      } catch {
        return false;
      }
      return real === base || real.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
    });
    if (!contained) throw httpError(403, 'workspace_forbidden', 'workspacePath is outside the allowed roots');
    return real;
  };

  const generationOf = (id: string) =>
    Number(
      db.prepare('SELECT generation FROM assistant_contact_generation WHERE assistant_id=?').get<{ generation: number }>(id)
        ?.generation ?? 0,
    );

  const toMessage = (row: MessageRow): ContactMessage => ({
    messageID: row.message_id,
    assistantID: row.assistant_id,
    role: row.role,
    turnID: row.turn_id,
    bubbleIndex: row.bubble_index,
    createdAt: row.created_at,
    ordinal: row.ordinal,
    status: row.status,
    parts: db
      .prepare('SELECT part_json FROM assistant_contact_part WHERE message_id=? ORDER BY ordinal, part_id')
      .all<{ part_json: string }>(row.message_id)
      .map((part) => JSON.parse(part.part_json) as Record<string, unknown>),
    ...(row.from_assistant_id ? { fromAssistantID: row.from_assistant_id } : {}),
    ...(row.from_assistant_name ? { fromAssistantName: row.from_assistant_name } : {}),
  });

  const findMessage = (messageID: string) => {
    const row = db.prepare('SELECT * FROM assistant_contact_message WHERE message_id=?').get<MessageRow>(messageID);
    return row ? toMessage(row) : null;
  };

  /** Callers own the surrounding transaction. */
  const insertMessage = (input: {
    messageID: string;
    assistantID: string;
    role: string;
    turnID: string;
    bubbleIndex?: number;
    status?: string;
    parts: Array<Record<string, unknown>>;
    fromAssistantID?: string;
    fromAssistantName?: string;
  }) => {
    const ordinal = Number(
      db
        .prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS next FROM assistant_contact_message WHERE assistant_id=?')
        .get<{ next: number }>(input.assistantID)?.next ?? 1,
    );
    db.prepare(
      `INSERT INTO assistant_contact_message(message_id,assistant_id,role,turn_id,bubble_index,created_at,ordinal,status,
        from_assistant_id,from_assistant_name) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      input.messageID,
      input.assistantID,
      input.role,
      input.turnID,
      input.bubbleIndex ?? 0,
      clock(),
      ordinal,
      input.status ?? 'complete',
      input.fromAssistantID ?? null,
      input.fromAssistantName ?? null,
    );
    input.parts.forEach((part, index) => {
      db.prepare('INSERT INTO assistant_contact_part(message_id,part_id,ordinal,part_json) VALUES (?,?,?,?)').run(
        input.messageID,
        `part_${index}`,
        index,
        JSON.stringify(part),
      );
    });
  };

  // Message bodies are never written to the gateway event log; clients pull them over HTTP.
  const publish = (properties: Record<string, unknown>) =>
    Effect.runPromise(bus.publish({ type: 'yuri:assistant-message', properties, persist: false })).then(() => undefined);
  const publishChanged = (rev: number) =>
    void Effect.runFork(
      bus.publish({ type: 'yuri:assistants-changed', properties: { revision: rev, occurredAt: clock() }, persist: false }),
    );

  const output = (row: AssistantRow) => {
    const id = row.assistant_id;
    const generation = generationOf(id);
    const latest = db
      .prepare('SELECT * FROM assistant_contact_message WHERE assistant_id=? ORDER BY ordinal DESC, message_id DESC LIMIT 1')
      .get<MessageRow>(id);
    const read = db.prepare('SELECT * FROM assistant_contact_read_state WHERE assistant_id=?').get<{
      last_read_ordinal: number;
      last_read_message_id: string;
      generation: number;
    }>(id);
    const watermark = read && read.generation === generation ? read : null;
    const unread = db
      .prepare(
        `SELECT COUNT(*) AS count FROM assistant_contact_message WHERE assistant_id=? AND role IN ('assistant','peer') AND ordinal>?`,
      )
      .get<{ count: number }>(id, watermark?.last_read_ordinal ?? 0);
    const activeTurns = [...(turns.get(id) ?? [])].map((turn) => turn.turnId);
    const preview = latest ? toMessage(latest) : null;
    return {
      id,
      revision: row.revision,
      enabled: Boolean(row.enabled),
      pinnedAt: row.pinned_at,
      name: row.name,
      avatarSeed: row.avatar_seed,
      defaultPrompt: row.default_prompt,
      workspacePath: row.workspace_path,
      managedWorkspacePath: managedWorkspace(id),
      effectiveWorkspacePath: effectiveWorkspace(row),
      providerID: row.provider_id,
      modelID: row.model_id,
      agent: row.agent,
      variant: row.variant,
      mode: row.mode,
      sessionID: row.current_session_id,
      sessionGeneration: row.session_generation,
      working: activeTurns.length > 0,
      activeContactTurns: activeTurns,
      activeContactTurn: activeTurns[0] ?? null,
      latestMessagePreview: preview
        ? {
            messageID: preview.messageID,
            ordinal: preview.ordinal,
            role: preview.role,
            text: String(preview.parts.find((p) => p.type === 'text')?.text ?? '').slice(0, 200),
          }
        : null,
      unreadCount: Number(unread?.count ?? 0),
      readWatermark: {
        generation,
        ordinal: watermark?.last_read_ordinal ?? 0,
        messageID: watermark?.last_read_message_id ?? '',
      },
      readTip: { generation, ordinal: preview?.ordinal ?? 0, messageID: preview?.messageID ?? '' },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      tombstoneAt: row.tombstone_at,
    };
  };

  const snapshot = () => ({
    revision: revision(),
    enabled: meta('enabled') !== '0',
    assistants: db
      .prepare('SELECT * FROM assistant_v2 WHERE tombstone_at IS NULL ORDER BY created_at, rowid')
      .all<AssistantRow>()
      .map(output),
  });

  const createAssistant = (input: Record<string, unknown>) => {
    const name = requireText(input.name, 'name');
    const providerID = requireText(input.providerID, 'providerID');
    const modelID = requireText(input.modelID, 'modelID');
    const mode = input.mode ?? 'continuous';
    if (mode !== 'continuous' && mode !== 'stateless') throw invalid('mode must be continuous or stateless', 'mode');
    const workspacePath = input.workspacePath == null ? null : resolveWorkspace(requireText(input.workspacePath, 'workspacePath', 4096));
    const id = newId('assistant');
    const at = clock();
    const rev = db.transaction(() => {
      const count = db.prepare('SELECT COUNT(*) AS count FROM assistant_v2 WHERE tombstone_at IS NULL').get<{ count: number }>();
      if (Number(count?.count ?? 0) >= MAX_ASSISTANTS) throw httpError(400, 'assistant_limit');
      db.prepare(
        `INSERT INTO assistant_v2(assistant_id,revision,enabled,name,default_prompt,workspace_path,provider_id,model_id,agent,
          variant,mode,current_session_id,session_generation,created_at,updated_at,tombstone_at,avatar_seed)
         VALUES (?,1,1,?,?,?,?,?,?,?,?,NULL,0,?,?,NULL,?)`,
      ).run(
        id,
        name,
        optionalText(input.defaultPrompt, 'defaultPrompt', 200_000) ?? '',
        workspacePath,
        providerID,
        modelID,
        optionalText(input.agent, 'agent'),
        optionalText(input.variant, 'variant'),
        mode,
        at,
        at,
        optionalText(input.avatarSeed, 'avatarSeed'),
      );
      return bump();
    });
    fs.mkdirSync(managedWorkspace(id), { recursive: true });
    publishChanged(rev);
    return output(active(id));
  };

  const ensureDefaultAssistant = async () => {
    // Tombstones count: deleting the last assistant must not recreate it.
    if (db.prepare('SELECT 1 FROM assistant_v2 LIMIT 1').get()) return;
    const model = await ports.defaultModel?.();
    if (!model || db.prepare('SELECT 1 FROM assistant_v2 LIMIT 1').get()) return;
    createAssistant({ name: 'Yuri', ...model });
  };

  const updateAssistant = (assistantID: string, input: Record<string, unknown>) => {
    const row = active(assistantID);
    if (input.expectedRevision !== row.revision) throw httpError(409, 'revision_conflict');
    const next: Record<string, unknown> = {};
    if (input.name !== undefined) next.name = requireText(input.name, 'name');
    if (input.providerID !== undefined) next.provider_id = requireText(input.providerID, 'providerID');
    if (input.modelID !== undefined) next.model_id = requireText(input.modelID, 'modelID');
    if (input.defaultPrompt !== undefined) next.default_prompt = optionalText(input.defaultPrompt, 'defaultPrompt', 200_000) ?? '';
    if (input.agent !== undefined) next.agent = optionalText(input.agent, 'agent');
    if (input.variant !== undefined) next.variant = optionalText(input.variant, 'variant');
    if (input.avatarSeed !== undefined) next.avatar_seed = optionalText(input.avatarSeed, 'avatarSeed');
    if (input.mode !== undefined) {
      if (input.mode !== 'continuous' && input.mode !== 'stateless') throw invalid('mode must be continuous or stateless', 'mode');
      next.mode = input.mode;
    }
    if (input.workspacePath !== undefined) {
      next.workspace_path = input.workspacePath === null ? null : resolveWorkspace(requireText(input.workspacePath, 'workspacePath', 4096));
      if (next.workspace_path !== row.workspace_path) {
        next.current_session_id = null;
        next.session_generation = row.session_generation + 1;
      }
    }
    if (input.pinned !== undefined) {
      if (typeof input.pinned !== 'boolean') throw invalid('pinned must be a boolean', 'pinned');
      next.pinned_at = input.pinned ? clock() : null;
    }
    const rev = db.transaction(() => {
      if (input.pinned === true) {
        db.prepare(
          'UPDATE assistant_v2 SET pinned_at=NULL, revision=revision+1, updated_at=? WHERE pinned_at IS NOT NULL AND assistant_id!=?',
        ).run(clock(), assistantID);
      }
      const keys = Object.keys(next);
      const result = db
        .prepare(
          `UPDATE assistant_v2 SET ${keys.map((key) => `${key}=?, `).join('')}revision=revision+1, updated_at=?
           WHERE assistant_id=? AND revision=? AND tombstone_at IS NULL`,
        )
        .run(...keys.map((key) => next[key]), clock(), assistantID, row.revision);
      if (!result.changes) throw httpError(409, 'revision_conflict');
      return bump();
    });
    publishChanged(rev);
    return output(active(assistantID));
  };

  const abortTurns = (assistantID: string) => {
    const running = turns.get(assistantID);
    for (const turn of running ?? []) turn.controller.abort();
    return Boolean(running?.size);
  };

  const deleteTranscript = (assistantID: string) => {
    db.prepare(
      'DELETE FROM assistant_contact_part WHERE message_id IN (SELECT message_id FROM assistant_contact_message WHERE assistant_id=?)',
    ).run(assistantID);
    for (const table of ['assistant_contact_message', 'assistant_contact_summary', 'assistant_contact_read_state']) {
      db.prepare(`DELETE FROM ${table} WHERE assistant_id=?`).run(assistantID);
    }
  };

  const removeAssistant = (assistantID: string, expectedRevision: unknown) => {
    const at = clock();
    const rev = db.transaction(() => {
      const result = db
        .prepare(
          `UPDATE assistant_v2 SET tombstone_at=?, revision=revision+1, updated_at=?
           WHERE assistant_id=? AND revision=? AND tombstone_at IS NULL`,
        )
        .run(at, at, assistantID, typeof expectedRevision === 'number' ? expectedRevision : -1);
      if (!result.changes) {
        active(assistantID);
        throw httpError(409, 'revision_conflict');
      }
      deleteTranscript(assistantID);
      for (const table of [
        'assistant_memory',
        'assistant_contact_watch',
        'assistant_remote_watch',
        'assistant_scheduled_task',
        'assistant_scheduled_result',
      ]) {
        db.prepare(`DELETE FROM ${table} WHERE assistant_id=?`).run(assistantID);
      }
      return bump();
    });
    abortTurns(assistantID);
    publishChanged(rev);
    return { assistantID, tombstoneAt: at };
  };

  const setSettings = (input: Record<string, unknown>) => {
    if (typeof input.enabled !== 'boolean' || input.expectedRevision !== revision()) throw httpError(409, 'revision_conflict');
    // Assistants are always on; the persisted flag exists only for older clients.
    return { enabled: true, revision: revision() };
  };

  const capability = () => ({
    supported: true,
    enabled: meta('enabled') !== '0',
    revision: revision(),
    executionAvailable: Boolean(ports.executor),
    sessionsAvailable: Boolean(ports.sessions),
    remoteAvailable: Boolean(ports.remote),
    sharingAvailable: false,
  });

  const sessions = () => {
    if (!ports.sessions) throw httpError(503, 'runtime_unavailable', 'Assistant session runtime is unavailable');
    return ports.sessions;
  };
  const binding = (row: AssistantRow) => ({
    sessionID: row.current_session_id,
    directory: effectiveWorkspace(row),
    sessionGeneration: row.session_generation,
  });

  const replaceSession = async (row: AssistantRow) => {
    const directory = effectiveWorkspace(row);
    fs.mkdirSync(managedWorkspace(row.assistant_id), { recursive: true });
    const created = await sessions().create({
      assistantId: row.assistant_id,
      directory,
      providerID: row.provider_id,
      modelID: row.model_id,
      agent: row.agent,
      variant: row.variant,
    });
    db.prepare(
      `UPDATE assistant_v2 SET current_session_id=?, session_generation=session_generation+1, updated_at=?
       WHERE assistant_id=? AND session_generation=? AND tombstone_at IS NULL`,
    ).run(created.sessionId, clock(), row.assistant_id, row.session_generation);
    return binding(active(row.assistant_id));
  };

  const ensure = async (assistantID: string) => {
    const row = active(assistantID);
    if (row.current_session_id && (await sessions().exists(row.current_session_id, effectiveWorkspace(row)))) return binding(row);
    return replaceSession(row);
  };
  const createNew = (assistantID: string) => replaceSession(active(assistantID));

  const expectBinding = (assistantID: string, input: Record<string, unknown>) => {
    const row = active(assistantID);
    if (!row.current_session_id || input.sessionID !== row.current_session_id || input.sessionGeneration !== row.session_generation) {
      throw httpError(409, 'revision_conflict');
    }
    return row;
  };
  const compact = async (assistantID: string, input: Record<string, unknown>) => {
    const row = expectBinding(assistantID, input);
    await sessions().compact(row.current_session_id!);
    return { binding: binding(row), summarized: true };
  };
  const abort = async (assistantID: string, input: Record<string, unknown>) => {
    const row = active(assistantID);
    const interrupted = abortTurns(assistantID);
    if (!input.sessionID && interrupted) return { binding: binding(row), aborted: true };
    expectBinding(assistantID, input);
    await sessions().abort(row.current_session_id!);
    return { binding: binding(row), aborted: true };
  };

  const getSummary = (assistantID: string) => {
    const row = db
      .prepare('SELECT summary_text, generation FROM assistant_contact_summary WHERE assistant_id=?')
      .get<{ summary_text: string; generation: number }>(assistantID);
    return row && row.generation === generationOf(assistantID) ? row.summary_text : null;
  };

  const setSummary = (assistantID: string, text: string, coversThroughOrdinal: number, generation: number) => {
    active(assistantID);
    if (generation !== generationOf(assistantID)) return false;
    db.prepare(
      `INSERT OR REPLACE INTO assistant_contact_summary(assistant_id,summary_text,covers_through_ordinal,after_ordinal,
        assistant_after_ordinal,generation,updated_at) VALUES (?,?,?,0,0,?,?)`,
    ).run(assistantID, text, coversThroughOrdinal, generation, clock());
    return true;
  };

  const memory = {
    set: (assistantID: string, key: string, value: string) => {
      active(assistantID);
      db.prepare('INSERT OR REPLACE INTO assistant_memory(assistant_id,key,value,updated_at) VALUES (?,?,?,?)').run(
        assistantID,
        requireText(key, 'key'),
        requireText(value, 'value', 20_000),
        clock(),
      );
    },
    list: (assistantID: string) =>
      db.prepare('SELECT key, value FROM assistant_memory WHERE assistant_id=? ORDER BY key').all<{ key: string; value: string }>(assistantID),
    remove: (assistantID: string, key: string) => {
      db.prepare('DELETE FROM assistant_memory WHERE assistant_id=? AND key=?').run(assistantID, key);
    },
  };

  const runTurn = async (assistantID: string, turnID: string, parts: Array<Record<string, unknown>>, signal: AbortSignal, generation: number) => {
    const current = () => !closed && Boolean(find(assistantID)) && !find(assistantID)!.tombstone_at && generationOf(assistantID) === generation;
    let bubbles: string[] = [];
    let status = 'complete';
    let errorCode: string | undefined;
    try {
      if (!ports.executor) throw httpError(503, 'executor_unavailable');
      signal.throwIfAborted();
      const row = active(assistantID);
      const history = db
        .prepare('SELECT * FROM assistant_contact_message WHERE assistant_id=? ORDER BY ordinal DESC LIMIT ?')
        .all<MessageRow>(assistantID, HISTORY_WINDOW)
        .reverse()
        .map((message) => ({ ...toMessage(message) }));
      const tools = createProgressiveTools(ports.tools?.(assistantID) ?? [], { signal });
      const reply = await ports.executor.reply({
        assistant: output(row),
        turnId: turnID,
        parts,
        history,
        summary: getSummary(assistantID),
        get tools() {
          return tools.getTools();
        },
        signal,
      });
      signal.throwIfAborted();
      bubbles = reply.bubbles.filter((text) => typeof text === 'string' && text.length > 0);
    } catch (error) {
      status = signal.aborted ? 'cancelled' : 'error';
      errorCode = signal.aborted ? 'cancelled' : String((error as { code?: unknown }).code ?? 'upstream_error');
      bubbles = signal.aborted ? [] : [SETTLE_ERROR_TEXT];
    }
    if (!current()) return;
    const written = bubbles.map((text, index) => ({ messageID: newId('msg'), text, index }));
    const rev = db.transaction(() => {
      for (const bubble of written) {
        insertMessage({
          messageID: bubble.messageID,
          assistantID,
          role: 'assistant',
          turnID,
          bubbleIndex: bubble.index,
          status,
          parts: [{ type: 'text', text: bubble.text }],
        });
      }
      return written.length ? bump() : null;
    });
    if (rev !== null) publishChanged(rev);
    for (const bubble of written) {
      await publish({ assistantID, turnID, messageID: bubble.messageID, role: 'assistant', phase: status, ...(errorCode ? { errorCode } : {}) });
    }
    if (!written.length) await publish({ assistantID, turnID, phase: status, ...(errorCode ? { errorCode } : {}) });
  };

  /** One serial lane per assistant keeps replies in admission order. */
  const enqueueTurn = (assistantID: string, turnID: string, parts: Array<Record<string, unknown>>) => {
    const entry = { turnId: turnID, controller: new AbortController() };
    const running = turns.get(assistantID) ?? new Set();
    running.add(entry);
    turns.set(assistantID, running);
    const generation = generationOf(assistantID);
    for (const listener of turnListeners) listener({ assistantID, turnID, phase: 'start' });
    const next = (lanes.get(assistantID) ?? Promise.resolve())
      .then(() => runTurn(assistantID, turnID, parts, entry.controller.signal, generation))
      .catch((error) => {
        console.error('[assistants] contact turn failed to persist:', error instanceof Error ? error.message : error);
      })
      .finally(() => {
        running.delete(entry);
        for (const listener of turnListeners) listener({ assistantID, turnID, phase: 'end' });
      });
    lanes.set(assistantID, next);
  };

  const requireAttachments = (assistantID: string, parts: Array<Record<string, unknown>>) =>
    parts.map((part) => (part.type === 'file' ? descriptor(readableAttachment(assistantID, String(part.attachmentID))) : part));

  const send = async (assistantID: string, input: Record<string, unknown>) => {
    // Resolve the target before anything else so a bad remote request has no local effect.
    const target = resolveExecutionTarget(input);
    const row = active(assistantID);
    const rawParts = validateParts(input.parts ?? (typeof input.text === 'string' ? [{ type: 'text', text: input.text }] : undefined));
    const messageID = optionalText(input.messageID, 'messageID') ?? newId('msg');

    if (target) {
      const remote = ports.remote;
      if (!remote) throw rejectTarget('remote_unavailable', 'Remote execution is unavailable.');
      if (target.hubId !== remote.hubId) throw rejectTarget('target_forbidden', 'Remote target belongs to another Hub.');
      const sent = await remote.send(target, { assistantId: assistantID, messageId: messageID, parts: rawParts });
      db.prepare(
        `INSERT OR REPLACE INTO assistant_remote_watch(assistant_id,target_key,session_id,directory,status,updated_at)
         VALUES (?,?,?,?,'busy',?)`,
      ).run(assistantID, executionTargetKey(target), sent.sessionId, sent.directory ?? null, clock());
      await publish({ assistantID, messageID, phase: 'remote-admitted', target, sessionID: sent.sessionId });
      return { binding: binding(row), messageID, admitted: true, revision: row.revision, target, remoteSessionID: sent.sessionId };
    }

    const parts = requireAttachments(assistantID, rawParts);
    let replayed = false;
    const rev = db.transaction(() => {
      const existing = findMessage(messageID);
      if (existing) {
        if (existing.assistantID !== assistantID || existing.role !== 'user' || JSON.stringify(existing.parts) !== JSON.stringify(parts)) {
          throw httpError(409, 'idempotency_conflict');
        }
        replayed = true;
        return null;
      }
      insertMessage({ messageID, assistantID, role: 'user', turnID: messageID, parts });
      return bump();
    });
    if (!replayed) {
      if (rev !== null) publishChanged(rev);
      await publish({ assistantID, turnID: messageID, messageID, role: 'user', phase: 'admitted' });
      enqueueTurn(assistantID, messageID, parts);
    }
    return { binding: binding(row), messageID, admitted: true, revision: row.revision, ...(replayed ? { replayed } : {}) };
  };

  const contactMessages = (assistantID: string, query: { cursor?: string | null; limit?: string | null }) => {
    active(assistantID);
    const generation = generationOf(assistantID);
    const limit = query.limit ? Number(query.limit) : 50;
    if (!Number.isInteger(limit) || limit < 1) throw invalid('limit must be a positive integer', 'limit');
    const size = Math.min(limit, 100);
    let cursor: { generation: number; ordinal: number; messageID: string } | null = null;
    if (query.cursor) {
      try {
        cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      } catch {
        throw invalid('Invalid cursor', 'cursor');
      }
      if (!cursor || !Number.isInteger(cursor.ordinal) || typeof cursor.messageID !== 'string') throw invalid('Invalid cursor', 'cursor');
      if (cursor.generation !== generation) throw httpError(409, 'contact_generation_conflict');
    }
    const rows = db
      .prepare(
        `SELECT * FROM assistant_contact_message WHERE assistant_id=?
         ${cursor ? 'AND (ordinal<? OR (ordinal=? AND message_id<?))' : ''}
         ORDER BY ordinal DESC, message_id DESC LIMIT ?`,
      )
      .all<MessageRow>(assistantID, ...(cursor ? [cursor.ordinal, cursor.ordinal, cursor.messageID] : []), size + 1);
    const page = rows.slice(0, size);
    const oldest = page[page.length - 1];
    const more = rows.length > size;
    return {
      messages: page.reverse().map(toMessage),
      nextCursor:
        more && oldest
          ? Buffer.from(JSON.stringify({ generation, ordinal: oldest.ordinal, messageID: oldest.message_id })).toString('base64url')
          : null,
      complete: !more,
      generation,
      revision: revision(),
    };
  };

  const historicalMessages = async (assistantID: string, query: Record<string, string>) => {
    const row = active(assistantID);
    if (!row.current_session_id) return { entries: [], nextCursor: null, complete: true, partial: false };
    return sessions().history(row.current_session_id, query);
  };

  const resetContact = (assistantID: string) => {
    active(assistantID);
    abortTurns(assistantID);
    const rev = db.transaction(() => {
      deleteTranscript(assistantID);
      db.prepare(
        `INSERT INTO assistant_contact_generation(assistant_id,generation) VALUES (?,1)
         ON CONFLICT(assistant_id) DO UPDATE SET generation=generation+1`,
      ).run(assistantID);
      return bump();
    });
    publishChanged(rev);
    return { assistantID, reset: true, historyCleared: true, generation: generationOf(assistantID) };
  };

  const markContactRead = (assistantID: string, input: Record<string, unknown>) => {
    active(assistantID);
    const { generation, ordinal, messageID } = input;
    if (!Number.isInteger(ordinal) || typeof messageID !== 'string') throw invalid('generation, ordinal and messageID are required');
    if (generation !== generationOf(assistantID)) throw httpError(409, 'contact_generation_conflict');
    let changed = false;
    const rev = db.transaction(() => {
      const exists = db
        .prepare('SELECT 1 FROM assistant_contact_message WHERE assistant_id=? AND ordinal=? AND message_id=?')
        .get(assistantID, ordinal, messageID);
      if (!exists) throw invalid('Unknown read position');
      changed =
        db
          .prepare(
            `INSERT INTO assistant_contact_read_state(assistant_id,last_read_ordinal,last_read_message_id,generation,updated_at)
             VALUES (?,?,?,?,?)
             ON CONFLICT(assistant_id) DO UPDATE SET last_read_ordinal=excluded.last_read_ordinal,
               last_read_message_id=excluded.last_read_message_id, generation=excluded.generation, updated_at=excluded.updated_at
             WHERE assistant_contact_read_state.generation!=excluded.generation
               OR assistant_contact_read_state.last_read_ordinal<excluded.last_read_ordinal`,
          )
          .run(assistantID, ordinal, messageID, generation, clock()).changes > 0;
      return changed ? bump() : null;
    });
    if (rev !== null) publishChanged(rev);
    const view = output(active(assistantID));
    return {
      assistantID,
      changed,
      unreadCount: view.unreadCount,
      readWatermark: view.readWatermark,
      readTip: view.readTip,
      revision: revision(),
    };
  };

  const appendContactCard = async (assistantID: string, input: Record<string, unknown>) => {
    active(assistantID);
    const cardType = optionalText(input.cardType, 'cardType') ?? 'session';
    if (cardType === 'session') requireText(input.sessionID, 'sessionID');
    const { messageID: _m, turnID: _t, role, ...fields } = input;
    const card = { ...fields, type: 'card', cardType };
    if (JSON.stringify(card).length > 32_000) throw invalid('card is too large', 'card');
    const messageID = optionalText(input.messageID, 'messageID') ?? newId('card');
    const rev = db.transaction(() => {
      if (findMessage(messageID)) throw httpError(409, 'idempotency_conflict');
      insertMessage({
        messageID,
        assistantID,
        role: role === 'user' ? 'user' : 'assistant',
        turnID: optionalText(input.turnID, 'turnID') ?? messageID,
        parts: [card],
      });
      if (cardType === 'session') {
        db.prepare(
          'INSERT OR REPLACE INTO assistant_contact_watch(assistant_id,session_id,directory,status,updated_at) VALUES (?,?,?,?,?)',
        ).run(assistantID, String(input.sessionID), typeof input.directory === 'string' ? input.directory : null, 'busy', clock());
      }
      return bump();
    });
    publishChanged(rev);
    await publish({ assistantID, messageID, phase: 'complete' });
    return { messageID, admitted: true, card };
  };

  const deliverPeerMessage = async (fromAssistantID: string, input: Record<string, unknown>) => {
    const sender = active(fromAssistantID);
    const recipient = active(requireText(input.toAssistantID, 'toAssistantID'));
    if (recipient.assistant_id === sender.assistant_id) throw invalid('toAssistantID must be another assistant', 'toAssistantID');
    if (!ports.executor) throw httpError(503, 'executor_unavailable');
    const parts = requireAttachments(
      recipient.assistant_id,
      validateParts(input.parts ?? (typeof input.text === 'string' ? [{ type: 'text', text: input.text }] : undefined)),
    );
    const messageID = optionalText(input.messageID, 'messageID') ?? newId('peer');
    const result = {
      messageID,
      admitted: true,
      role: 'peer',
      fromAssistantID: sender.assistant_id,
      fromAssistantName: sender.name,
      toAssistantID: recipient.assistant_id,
    };
    let replayed = false;
    const rev = db.transaction(() => {
      const existing = findMessage(messageID);
      if (existing) {
        if (existing.assistantID !== recipient.assistant_id || existing.role !== 'peer' || JSON.stringify(existing.parts) !== JSON.stringify(parts)) {
          throw httpError(409, 'idempotency_conflict');
        }
        replayed = true;
        return null;
      }
      insertMessage({
        messageID,
        assistantID: recipient.assistant_id,
        role: 'peer',
        turnID: messageID,
        parts,
        fromAssistantID: sender.assistant_id,
        fromAssistantName: sender.name,
      });
      return bump();
    });
    if (replayed) return { ...result, replayed };
    if (rev !== null) publishChanged(rev);
    await publish({ assistantID: recipient.assistant_id, messageID, role: 'peer', phase: 'admitted' });
    enqueueTurn(recipient.assistant_id, messageID, parts);
    return result;
  };

  interface ShareRow {
    operation_id: string;
    assistant_id: string;
    payload_hash: string;
    phase: string;
    session_id: string | null;
    message_id: string | null;
    state: string;
    error_code: string | null;
    attempt: number;
    lease_expires_at: number | null;
  }
  const shareRow = (operationID: string) =>
    db.prepare('SELECT * FROM assistant_share_operation WHERE operation_id=?').get<ShareRow>(operationID);
  const shareOperation = (operationID: string) => {
    const row = shareRow(operationID);
    if (!row) throw notFound('share operation');
    return {
      operationID: row.operation_id,
      assistantID: row.assistant_id,
      sessionID: row.session_id,
      messageID: row.message_id,
      state: row.state,
      phase: row.phase,
      attempt: row.attempt,
      leaseExpiresAt: row.lease_expires_at,
      errorCode: row.error_code,
    };
  };
  const share = async (assistantID: string, input: Record<string, unknown>) => {
    active(assistantID);
    const operationID = requireText(input.operationID, 'operationID', 128);
    if (!isPlainObject(input.payload)) throw invalid('payload is required', 'payload');
    const payload = input.payload;
    const parts = validateParts(payload.parts);
    const messageID = requireText(payload.messageID, 'messageID');
    const payloadHash = sha256(JSON.stringify(payload));
    const runtime = sessions();
    const existing = shareRow(operationID);
    if (existing && (existing.assistant_id !== assistantID || existing.payload_hash !== payloadHash)) {
      throw httpError(409, 'idempotency_conflict');
    }
    const inflight = pendingShares.get(operationID);
    if (inflight) await inflight;
    else if (!existing || existing.state === 'failed') {
      const at = clock();
      db.prepare(
        `INSERT INTO assistant_share_operation(operation_id,assistant_id,payload_hash,phase,session_id,message_id,state,attempt,created_at,updated_at)
         VALUES (?,?,?,'reserving',NULL,?,'running',1,?,?)
         ON CONFLICT(operation_id) DO UPDATE SET phase='reserving', state='running', error_code=NULL, attempt=attempt+1, updated_at=excluded.updated_at`,
      ).run(operationID, assistantID, payloadHash, messageID, at, at);
      const work = (async () => {
        try {
          const row = active(assistantID);
          const bound = row.mode === 'stateless' ? await createNew(assistantID) : await ensure(assistantID);
          db.prepare("UPDATE assistant_share_operation SET phase='submitted', session_id=?, updated_at=? WHERE operation_id=?").run(
            bound.sessionID,
            clock(),
            operationID,
          );
          await runtime.prompt({ sessionId: bound.sessionID!, directory: bound.directory, messageId: messageID, parts });
          db.prepare("UPDATE assistant_share_operation SET state='completed', updated_at=? WHERE operation_id=?").run(clock(), operationID);
        } catch {
          db.prepare("UPDATE assistant_share_operation SET state='failed', error_code='upstream_error', updated_at=? WHERE operation_id=?").run(
            clock(),
            operationID,
          );
        }
      })().finally(() => pendingShares.delete(operationID));
      pendingShares.set(operationID, work);
      await work;
    }
    return shareOperation(operationID);
  };

  interface AttachmentRow {
    attachment_id: string;
    assistant_id: string;
    generation: number;
    sha256: string;
    size: number;
    mime: string;
    filename: string | null;
    relative_path: string;
    upload_id: string | null;
    retired_at: number | null;
  }
  const attachmentRoot = path.join(config.dataDir, 'prompt-attachments');
  const descriptor = (row: AttachmentRow): Record<string, unknown> => ({
    type: 'file',
    attachmentID: row.attachment_id,
    sha256: row.sha256,
    size: row.size,
    mime: row.mime,
    generation: row.generation,
    ...(row.filename ? { filename: row.filename } : {}),
  });
  const readableAttachment = (assistantID: string, attachmentID: string): AttachmentRow => {
    const row = db.prepare('SELECT * FROM assistant_contact_attachment WHERE attachment_id=?').get<AttachmentRow>(attachmentID);
    if (!row || !row.relative_path || row.assistant_id !== assistantID) throw notFound('attachment');
    return row;
  };

  const putAttachment = async (
    assistantID: string,
    uploadID: string,
    input: { bytes: Uint8Array; mime: string; filename?: string | null; sha256?: string | null; generation?: string | null },
  ) => {
    active(assistantID);
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(uploadID)) throw invalid('Invalid uploadID', 'uploadID');
    if (!input.bytes.byteLength) throw invalid('Attachment body is empty');
    const generation = generationOf(assistantID);
    if (input.generation != null && Number(input.generation) !== generation) throw httpError(409, 'contact_generation_conflict');
    const digest = sha256(input.bytes);
    if (input.sha256 && input.sha256 !== digest) throw invalid('Attachment digest mismatch');
    const reuse = () => {
      const row = db
        .prepare('SELECT * FROM assistant_contact_attachment WHERE assistant_id=? AND upload_id=?')
        .get<AttachmentRow>(assistantID, uploadID);
      if (!row) return null;
      if (row.retired_at != null) throw httpError(409, 'attachment_retired');
      if (row.sha256 !== digest) throw httpError(409, 'idempotency_conflict');
      return descriptor(row);
    };
    const existing = reuse();
    if (existing) return existing;
    const relative = path.posix.join(digest.slice(0, 2), digest);
    const absolute = path.join(attachmentRoot, relative);
    await fsp.mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
    const temporary = `${absolute}.${newId('tmp')}`;
    await fsp.writeFile(temporary, input.bytes, { mode: 0o600 });
    await fsp.rename(temporary, absolute);
    if (generationOf(assistantID) !== generation) throw httpError(409, 'contact_generation_conflict');
    const raced = reuse();
    if (raced) return raced;
    const attachmentID = newId('att');
    db.prepare(
      `INSERT INTO assistant_contact_attachment(attachment_id,assistant_id,generation,sha256,size,mime,filename,relative_path,upload_id,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(attachmentID, assistantID, generation, digest, input.bytes.byteLength, input.mime, input.filename ?? null, relative, uploadID, clock());
    return descriptor(readableAttachment(assistantID, attachmentID));
  };

  const getAttachment = async (assistantID: string, attachmentID: string) => {
    active(assistantID);
    const row = readableAttachment(assistantID, attachmentID);
    const absolute = path.resolve(attachmentRoot, row.relative_path);
    if (!absolute.startsWith(`${path.resolve(attachmentRoot)}${path.sep}`)) throw notFound('attachment');
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(absolute);
    } catch {
      throw notFound('attachment');
    }
    if (sha256(bytes) !== row.sha256) throw httpError(500, 'attachment_corrupt');
    return { bytes, mime: row.mime, filename: row.filename, sha256: row.sha256 };
  };

  /**
   * Externally deliverable assistant output after `afterOrdinal`. Replies to built-in
   * Yuri input stay in Yuri; channel replies and proactive turns are returned.
   */
  const channelPage = (assistantID: string, options: { afterOrdinal?: number; generation?: number } = {}) => {
    active(assistantID);
    const generation = generationOf(assistantID);
    const tip = Number(
      db
        .prepare('SELECT COALESCE(MAX(ordinal),0) AS tip FROM assistant_contact_message WHERE assistant_id=?')
        .get<{ tip: number }>(assistantID)?.tip ?? 0,
    );
    const after = options.generation !== undefined && options.generation !== generation ? 0 : (options.afterOrdinal ?? tip);
    const rows = db
      .prepare('SELECT * FROM assistant_contact_message WHERE assistant_id=? AND ordinal>? ORDER BY ordinal, message_id LIMIT 50')
      .all<MessageRow>(assistantID, after);
    const messages = rows
      .filter((row) => row.role === 'assistant')
      .filter(
        (row) =>
          isChannelTurn(row.turn_id) ||
          !db
            .prepare("SELECT 1 FROM assistant_contact_message WHERE message_id=? AND role IN ('user','peer')")
            .get(row.turn_id),
      )
      .map(toMessage);
    return { generation, ordinal: rows.length ? rows[rows.length - 1].ordinal : Math.max(after, 0), tip, messages };
  };

  const listScheduledTaskLinks = (assistantID: string) => {
    active(assistantID);
    return db
      .prepare(
        'SELECT project_id, task_id, created_at FROM assistant_scheduled_task WHERE assistant_id=? ORDER BY created_at DESC',
      )
      .all<{ project_id: string; task_id: string; created_at: number }>(assistantID)
      .map((row) => ({ assistantID, projectID: row.project_id, taskID: row.task_id, createdAt: row.created_at }));
  };

  const linkScheduledTask = (assistantID: string, projectID: string, taskID: string) => {
    active(assistantID);
    db.prepare('INSERT OR IGNORE INTO assistant_scheduled_task(assistant_id,project_id,task_id,created_at) VALUES (?,?,?,?)').run(
      assistantID,
      projectID,
      taskID,
      clock(),
    );
  };

  /** `true` once linked assistants have the result; `false` keeps ordinary notification delivery. */
  const reportScheduledTaskResult = async (run: {
    id: string;
    projectId: string;
    taskId: string;
    taskName: string;
    status: string;
    error: string | null;
    prompt: string | null;
  }) => {
    const owners = db
      .prepare('SELECT assistant_id FROM assistant_scheduled_task WHERE project_id=? AND task_id=?')
      .all<{ assistant_id: string }>(run.projectId, run.taskId);
    if (!owners.length || !ports.executor) return false;
    for (const { assistant_id: assistantID } of owners) {
      const claimed = db
        .prepare("INSERT OR IGNORE INTO assistant_scheduled_result(assistant_id,run_id,status) VALUES (?,?,'complete')")
        .run(assistantID, run.id);
      if (!claimed.changes) continue;
      enqueueTurn(assistantID, `task:${run.id}`, [
        { type: 'text', text: `Scheduled task ${JSON.stringify(run.taskName)} finished with status ${run.status}.` },
      ]);
    }
    return true;
  };

  const whenSettled = async (assistantID?: string) => {
    await Promise.all(assistantID ? [lanes.get(assistantID)] : [...lanes.values()]);
  };

  return {
    capability,
    snapshot,
    ensureDefaultAssistant,
    hasAssistant: (assistantID: string) => {
      const row = find(assistantID);
      return Boolean(row) && !row!.tombstone_at;
    },
    hasContactMessage: (assistantID: string, messageID: string) => {
      const msg = findMessage(messageID);
      return Boolean(msg && msg.assistantID === assistantID);
    },
    getAssistant: (assistantID: string) => output(active(assistantID)),
    createAssistant,
    updateAssistant,
    removeAssistant,
    setSettings,
    ensure,
    createNew,
    compact,
    abort,
    send,
    contactMessages,
    historicalMessages,
    resetContact,
    markContactRead,
    appendContactCard,
    deliverPeerMessage,
    share,
    shareOperation,
    putAttachment,
    getAttachment,
    channelPage,
    memory,
    getSummary,
    setSummary,
    listScheduledTaskLinks,
    linkScheduledTask,
    reportScheduledTaskResult,
    onTurn: (listener: (event: { assistantID: string; turnID: string; phase: 'start' | 'end' }) => void) => {
      turnListeners.add(listener);
      return () => {
        turnListeners.delete(listener);
      };
    },
    whenSettled,
    close: async () => {
      closed = true;
      for (const id of turns.keys()) abortTurns(id);
      await whenSettled();
    },
  };
}

export type AssistantsServiceShape = ReturnType<typeof makeAssistantsService>;

export class AssistantsService extends Context.Service<AssistantsService, AssistantsServiceShape>()(
  '@yuriai/gateway/AssistantsService',
) {}

export const AssistantsServiceLive = Layer.effect(
  AssistantsService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const bus = yield* CanonicalEventBus;
    const ports = yield* AssistantsPorts;
    const db = yield* sqlite.open(config.assistantsDbPath);
    return yield* Effect.acquireRelease(
      Effect.sync(() => makeAssistantsService(config, db, bus, ports)),
      (service) => Effect.promise(() => service.close()),
    );
  }),
);
