import { createHash, randomBytes } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import webPackage from '../../../package.json' with { type: 'json' };
import { AcpError, findAntigravityBinary, openAcpConnection } from './connection.js';
import { createTurnProjection, normalizeTitle, projectCommands, projectModels, projectPermission } from './presentation.js';
import { runShellCommand } from './shell-command.js';
import { openAntigravityStorage } from './storage.js';

const DEFAULT_TITLE = 'Antigravity';
const MAX_CONNECTIONS = 8;
const MAX_PERMISSIONS = 16;
const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
const INTERRUPTIONS = new Set(['agent_disconnected', 'agent_protocol_error', 'agent_timeout', 'cancel_timeout', 'storage_failed']);
const CANCELLED_PERMISSION = { outcome: { outcome: 'cancelled' } };
const localOwners = new Map();

const token = () => randomBytes(16).toString('hex');
export const isAntigravitySessionId = (value) => typeof value === 'string' && /^agy_[0-9a-f]{32}$/.test(value);

const isAbsoluteDirectory = (value) => typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && path.isAbsolute(value);
const isBusy = (phase) => phase === 'running' || phase === 'stopping';
const hasSessionCapability = (value) => value === true || (value !== null && typeof value === 'object' && !Array.isArray(value));
const directoryKey = (directory) => createHash('sha256').update(path.normalize(directory)).digest('base64url');

export function antigravitySummaryCursor(summary) {
  const fields = [directoryKey(summary.directory), summary.time.updated, summary.id];
  return `agy1.${Buffer.from(JSON.stringify(fields)).toString('base64url')}`;
}

function parseSummaryCursor(directory, cursor) {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== 'string' || !/^agy1\.[A-Za-z0-9_-]{1,160}$/.test(cursor)) throw new AcpError('invalid_cursor');
  try {
    const fields = JSON.parse(Buffer.from(cursor.slice(5), 'base64url').toString('utf8'));
    if (!Array.isArray(fields) || fields.length !== 3) throw new AcpError('invalid_cursor');
    const [key, updated, id] = fields;
    if (key !== directoryKey(directory) || !Number.isSafeInteger(updated) || updated < 0 || !isAntigravitySessionId(id)) {
      throw new AcpError('invalid_cursor');
    }
    return { updated, id };
  } catch {
    throw new AcpError('invalid_cursor');
  }
}

function summarize(row) {
  return {
    id: row.id,
    title: row.title,
    directory: path.sep === '\\' ? row.directory.replaceAll('\\', '/') : row.directory,
    time: { created: row.created, updated: row.updated },
    metadata: { yuri: { backend: 'antigravity', sessionStatus: { type: isBusy(row.phase) ? 'busy' : 'idle', changedAt: row.changed_at } } },
  };
}

async function buildPrompt(text, directory) {
  const prompt = [{ type: 'text', text }];
  const paths = new Set();
  for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\r\n]{1,1024})"|([^\s"`]{1,1024})(?=\s|$))/g)) {
    const candidate = match[1] ?? match[2];
    if (path.isAbsolute(candidate) || candidate.includes('\0') || /^[a-z]:/i.test(candidate)) continue;
    // Plain @mentions are only treated as paths when they identify a real file
    // in the workspace. Resolve symlinks before admitting a file URI.
    paths.add(candidate);
    if (paths.size >= 8) break;
  }
  const references = await Promise.all([...paths].map(async (candidate) => {
    try {
      const file = await realpath(path.resolve(directory, candidate));
      const relative = path.relative(directory, file);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
      if (!(await stat(file)).isFile()) return null;
      return { type: 'resource_link', name: candidate, uri: pathToFileURL(file).href };
    } catch {
      return null;
    }
  }));
  return [...prompt, ...references.filter(Boolean)];
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function createAntigravityRuntime({
  dbPath,
  authorizeDirectory,
  onSessionChanged = () => {},
  onIndexChanged = () => {},
  resolveBinary = findAntigravityBinary,
  spawnAgent,
  shellConfig,
  clientVersion = webPackage.version,
  now = Date.now,
  setupTimeout,
  cancelTimeout = 5_000,
  idleTimeout = 120_000,
  streamInterval = 250,
}) {
  const store = openAntigravityStorage(dbPath);
  const owner = token();
  const processes = new Set();
  const connections = new Map();
  const activeTurns = new Map();
  const modelSelections = new Map();
  const modelDiscovery = new Map();
  localOwners.set(owner, { activeTurns, modelSelections });
  let indexRevision = 0;
  let stopped = false;
  let stopping;

  function publish(sessionId, index = false) {
    // Changes are already committed. A failed tip cannot invalidate a mutation receipt.
    if (index) indexRevision += 1;
    try { onSessionChanged({ sessionId }); } catch { /* next snapshot remains authoritative */ }
    if (index) {
      try { onIndexChanged(); } catch { /* next index read remains authoritative */ }
    }
  }

  function requireRunning() {
    if (stopped) throw new AcpError('host_stopping');
  }

  function recover(row) {
    if (!row?.owner) return row;
    const turn = isBusy(row.phase);
    const local = localOwners.get(row.owner);
    const live = row.owner_pid === process.pid
      ? (turn ? local?.activeTurns : local?.modelSelections)?.has(row.id)
      : processAlive(row.owner_pid);
    if (live) return row;
    if (!turn) {
      // A model selection reserves the session without creating a turn.
      store.releaseModel(row.id, row.owner);
      return store.get(row.id);
    }
    const settled = store.settle({
      id: row.id, owner: row.owner, phase: 'interrupted', status: 'interrupted',
      error: store.getRunningMode(row.id) === 'shell' ? 'shell_interrupted' : 'agent_disconnected', stopReason: null, now: now(),
    });
    if (settled) publish(row.id, true);
    return store.get(row.id);
  }

  function getRow(id, recoverOwner = true) {
    if (stopped || !isAntigravitySessionId(id)) return undefined;
    const row = store.get(id);
    return recoverOwner ? recover(row) : row;
  }

  function requireSession(id, recoverOwner = true) {
    requireRunning();
    const row = getRow(id, recoverOwner);
    if (!row) throw new AcpError('session_not_found');
    return row;
  }

  async function authorizedDirectory(input, expected) {
    if (!isAbsoluteDirectory(input)) throw new AcpError('invalid_request');
    const directory = await authorizeDirectory(input);
    requireRunning();
    if (!isAbsoluteDirectory(directory) || (expected !== undefined && expected !== directory)) {
      throw new AcpError('directory_forbidden');
    }
    return directory;
  }

  function saveProgress(turn) {
    clearTimeout(turn.flushTimer);
    turn.flushTimer = undefined;
    if (!turn.dirty) return;
    store.writeBlocks(turn.id, turn.projection.blocks);
    turn.dirty = false;
  }

  function changed(turn) {
    turn.dirty = true;
    if (turn.flushTimer) return;
    turn.flushTimer = setTimeout(() => {
      try {
        saveProgress(turn);
        publish(turn.id);
      } catch {
        if (turn.shellAbort) {
          turn.storageFailed = true;
          turn.shellAbort.abort();
        }
        void turn.entry?.connection.close(new AcpError('storage_failed'));
      }
    }, streamInterval);
    turn.flushTimer.unref();
  }

  function currentTurn(entry) {
    const turn = activeTurns.get(entry.id);
    return turn?.entry === entry && turn.dispatched ? turn : undefined;
  }

  function updateFromAgent(entry, params) {
    const update = params?.update;
    if (update?.sessionUpdate === 'available_commands_update') {
      const commands = projectCommands(update.availableCommands);
      if (!commands) return;
      if (!entry.nativeId && typeof params.sessionId === 'string' && params.sessionId.length <= 256 && entry.initialCommands.size < 16) {
        entry.initialCommands.set(params.sessionId, commands);
      } else if (entry.id && params.sessionId === entry.nativeId && store.setCommands(entry.id, commands)) {
        publish(entry.id);
      }
      return;
    }
    if (update?.sessionUpdate === 'session_info_update') {
      const title = normalizeTitle(update.title);
      if (!title) return;
      if (!entry.nativeId && typeof params.sessionId === 'string' && params.sessionId.length <= 256 && entry.initialTitles.size < 16) {
        entry.initialTitles.set(params.sessionId, title);
      } else if (entry.id && params.sessionId === entry.nativeId && store.setTitle({ id: entry.id, title, source: 'agent', owner, now: now() })) {
        publish(entry.id, true);
      }
      return;
    }
    if (params?.sessionId !== entry.nativeId) return;
    const turn = currentTurn(entry);
    if (turn?.projection.update(update)) changed(turn);
  }

  function askPermission(entry, params, respond, rpcId) {
    const turn = currentTurn(entry);
    const optionSet = params?.sessionId === entry.nativeId && projectPermission(params);
    if (!turn || turn.cancelled || !optionSet || turn.permissions.size >= MAX_PERMISSIONS) {
      respond(CANCELLED_PERMISSION);
      return;
    }
    const id = token();
    const { options, title, toolCall } = optionSet;
    if (turn.projection.updateTool(toolCall)) turn.dirty = true;
    saveProgress(turn);
    turn.permissions.set(id, { public: { id, options, title }, respond, rpcId });
    publish(turn.id);
  }

  function dismissAgentPermission(entry, rpcId) {
    const turn = currentTurn(entry);
    if (!turn) return;
    for (const [id, permission] of turn.permissions) {
      if (permission.rpcId !== rpcId) continue;
      turn.permissions.delete(id);
      publish(turn.id);
      return;
    }
  }

  function cancelPermissions(turn) {
    for (const permission of turn.permissions.values()) {
      try { permission.respond(CANCELLED_PERMISSION); } catch { /* disconnected */ }
    }
    turn.permissions.clear();
  }

  function park(entry) {
    if (stopped || !entry || entry.connection.closed) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => void entry.connection.close(), idleTimeout);
    entry.idleTimer.unref();
  }

  async function startConnection({ binary, directory, id, nativeId, turn }) {
    if (processes.size >= MAX_CONNECTIONS) {
      const idle = [...processes].find((entry) => entry.idleTimer);
      if (idle) await idle.connection.close();
    }
    requireRunning();
    if (turn?.cancelled) return null;
    if (processes.size >= MAX_CONNECTIONS) throw new AcpError('host_busy');
    const entry = { id, nativeId, initialTitles: new Map(), initialCommands: new Map() };
    entry.connection = openAcpConnection({
      binary, cwd: directory, spawnAgent, setupTimeout,
      onUpdate: (params) => updateFromAgent(entry, params),
      onPermission: (params, respond, rpcId) => askPermission(entry, params, respond, rpcId),
      onPermissionCancelled: (rpcId) => dismissAgentPermission(entry, rpcId),
      onDisconnect: () => {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
        const turn = currentTurn(entry);
        if (turn?.permissions.size) {
          turn.permissions.clear();
          publish(turn.id);
        }
        void entry.connection.close().then(() => {
          processes.delete(entry);
          if (connections.get(entry.id) === entry) connections.delete(entry.id);
        });
      },
    });
    processes.add(entry);
    if (id) connections.set(id, entry);
    return entry;
  }

  async function initialize(entry) {
    const result = await entry.connection.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'yuri', title: 'Yuri', version: clientVersion },
    });
    if (result?.protocolVersion !== 1) throw new AcpError('unsupported_protocol');
    return result.agentCapabilities;
  }

  async function openNewSession(directory) {
    const binary = resolveBinary();
    if (!binary) throw new AcpError('binary_unavailable');
    const entry = await startConnection({ binary, directory });
    try {
      const capabilities = await initialize(entry);
      const result = await entry.connection.request('session/new', { cwd: directory, mcpServers: [] });
      requireRunning();
      const nativeId = result?.sessionId;
      if (typeof nativeId !== 'string' || !nativeId || nativeId.length > 256) throw new AcpError('agent_protocol_error');
      entry.nativeId = nativeId;
      entry.models = projectModels(result.models);
      return { entry, nativeId, canClose: hasSessionCapability(capabilities?.sessionCapabilities?.close) };
    } catch (error) {
      await entry.connection.close();
      throw error;
    }
  }

  function activeModelId(entry) {
    return entry.models?.currentModelId ?? entry.modelId;
  }

  async function applyModel(entry, modelId) {
    if (!modelId || activeModelId(entry) === modelId) return;
    if (entry.models && !entry.models.models.some((model) => model.id === modelId)) throw new AcpError('invalid_model');
    await entry.connection.request('session/set_model', { sessionId: entry.nativeId, modelId });
    if (entry.models) entry.models = { ...entry.models, currentModelId: modelId };
    else entry.modelId = modelId;
  }

  async function discoverDirectoryModels(directory) {
    const pending = modelDiscovery.get(directory);
    if (pending) return pending;
    const request = (async () => {
      const { entry, nativeId, canClose } = await openNewSession(directory);
      try {
        if (canClose) await entry.connection.request('session/close', { sessionId: nativeId }).catch(() => {});
        requireRunning();
        return entry.models;
      } finally {
        await entry.connection.close();
      }
    })();
    modelDiscovery.set(directory, request);
    try { return await request; } finally { modelDiscovery.delete(directory); }
  }

  async function discoverModels(input) {
    return discoverDirectoryModels(await authorizedDirectory(input));
  }

  async function createSession(input, modelId) {
    const directory = await authorizedDirectory(input);
    const { entry, nativeId } = await openNewSession(directory);
    try {
      if (modelId && !entry.models) throw new AcpError('invalid_model');
      await applyModel(entry, modelId);
      requireRunning();
      const id = `agy_${token()}`;
      const title = entry.initialTitles.get(nativeId);
      store.insert({
        id, nativeId, directory, title: title || DEFAULT_TITLE, titleSource: title ? 'agent' : 'default', now: now(), owner,
        commands: entry.initialCommands.get(nativeId) ?? [], models: entry.models, modelId: modelId ?? null,
      });
      entry.id = id;
      entry.initialTitles.clear();
      entry.initialCommands.clear();
      connections.set(id, entry);
      park(entry);
      publish(id, true);
      return summarize(store.get(id));
    } catch (error) {
      await entry.connection.close();
      throw error;
    }
  }

  async function resume(row, binary, turn) {
    const existing = connections.get(row.id);
    if (existing && row.last_owner === owner && !existing.connection.closed) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
      return existing;
    }
    if (existing) await existing.connection.close();
    if (turn?.cancelled) return null;
    if (!binary) throw new AcpError('binary_unavailable');
    const entry = await startConnection({ binary, directory: row.directory, id: row.id, nativeId: row.native_id, turn });
    if (!entry) return null;
    if (turn) turn.entry = entry;
    try {
      if (turn?.cancelled) return null;
      const capabilities = await initialize(entry);
      let method;
      if (hasSessionCapability(capabilities?.sessionCapabilities?.resume)) method = 'session/resume';
      else if (capabilities?.loadSession === true) method = 'session/load';
      else throw new AcpError('resume_unsupported');
      // Updates during load are historical. Only a dispatched prompt owns transcript blocks.
      const restored = await entry.connection.request(method, { sessionId: row.native_id, cwd: row.directory, mcpServers: [] });
      entry.models = projectModels(restored?.models);
      return entry;
    } catch (error) {
      await entry.connection.close();
      throw error;
    }
  }

  function finish(turn, { status, phase = 'idle', error = null, stopReason = null }) {
    if (activeTurns.get(turn.id) !== turn) return;
    clearTimeout(turn.cancelTimer);
    clearTimeout(turn.flushTimer);
    cancelPermissions(turn);
    try {
      store.settle({ id: turn.id, owner, status, phase, error, stopReason, now: now(), blocks: turn.projection.blocks });
    } finally {
      activeTurns.delete(turn.id);
    }
    park(turn.entry);
    publish(turn.id, true);
  }

  async function runTurn(row, turn, binary, prompt) {
    let outcome;
    try {
      const entry = await resume(row, binary, turn);
      if (stopped || activeTurns.get(turn.id) !== turn) {
        void entry?.connection.close();
        return;
      }
      turn.entry = entry ?? turn.entry;
      if (!entry || turn.cancelled) {
        await turn.entry?.connection.close();
        outcome = { status: 'cancelled', stopReason: 'cancelled' };
      } else {
        if (entry.models && store.setModels(row.id, owner, entry.models)) publish(row.id);
        await applyModel(entry, row.model_id);
        if (turn.cancelled || stopped || activeTurns.get(turn.id) !== turn) {
          await entry.connection.close();
          complete(turn, { status: 'cancelled', stopReason: 'cancelled' });
          return;
        }
        const modelId = activeModelId(entry);
        if (modelId) store.setTurnModel(row.id, modelId);
        turn.dispatched = true;
        const result = await entry.connection.request('session/prompt', {
          sessionId: row.native_id,
          prompt,
        }, 0);
        if (!STOP_REASONS.has(result?.stopReason)) throw new AcpError('agent_protocol_error');
        outcome = { status: result.stopReason === 'cancelled' ? 'cancelled' : 'completed', stopReason: result.stopReason };
      }
    } catch (failure) {
      const error = failure instanceof AcpError ? failure.code : 'agent_failed';
      const interrupted = INTERRUPTIONS.has(error);
      outcome = turn.cancelled && !turn.dispatched ? { status: 'cancelled', stopReason: 'cancelled' }
        : { status: interrupted ? 'interrupted' : 'failed', phase: interrupted ? 'interrupted' : 'idle', error };
      if (interrupted || turn.entry?.connection.closed) await turn.entry?.connection.close();
    }
    complete(turn, outcome);
  }

  async function runShell(row, turn, text) {
    const [block] = turn.projection.blocks;
    let launched = false;
    try {
      launched = await runShellCommand({
        config: shellConfig, command: text, cwd: row.directory, block,
        signal: turn.shellAbort.signal, onProgress: () => changed(turn),
      });
    } catch {
      // Shell discovery and process errors stay local to this turn.
    }
    if (turn.storageFailed) {
      complete(turn, { status: 'interrupted', phase: 'interrupted', error: 'storage_failed' });
    } else if (turn.cancelled) {
      complete(turn, { status: 'cancelled' });
    } else if (!launched) {
      complete(turn, { status: 'failed', error: 'shell_start_failed' });
    } else {
      complete(turn, { status: block.exitCode === 0 ? 'completed' : 'failed' });
    }
  }

  function complete(turn, outcome) {
    if (stopped) return;
    try {
      finish(turn, outcome);
    } catch {
      // A subsequent authorized read can recover the durable in-flight marker.
      void turn.entry?.connection.close();
      publish(turn.id);
    }
  }

  async function submit(id, messageId, text, mode) {
    const shell = mode === 'shell';
    const row = requireSession(id);
    function existingReceipt() {
      const existing = store.getTurn(id, messageId);
      if (existing && (existing.prompt !== text || existing.mode !== mode)) throw new AcpError('message_id_conflict');
      return Boolean(existing);
    }
    if (existingReceipt()) return;
    if (row.owner) throw new AcpError('session_busy');
    await authorizedDirectory(row.directory, row.directory);
    const content = shell ? null : await buildPrompt(text, row.directory);
    const current = requireSession(id);
    if (existingReceipt()) return;
    if (current.owner) throw new AcpError('session_busy');
    const binary = shell ? null : resolveBinary();
    if (!shell && !binary && (current.last_owner !== owner || connections.get(id)?.connection.closed !== false)) {
      throw new AcpError('binary_unavailable');
    }
    if (shell && [...activeTurns.values()].filter((turn) => turn.shellAbort).length >= MAX_CONNECTIONS) {
      throw new AcpError('host_busy');
    }
    const projection = shell ? { blocks: [{ id: 'shell', kind: 'shell', text: '' }] } : createTurnProjection();
    const started = store.begin({
      id, messageId, text, title: shell ? null : normalizeTitle(text), mode, blocks: projection.blocks, now: now(), owner,
    });
    if (started === 'duplicate') return;
    if (started === 'missing') throw new AcpError('session_not_found');
    if (started === 'conflict') throw new AcpError('message_id_conflict');
    if (started === 'busy') throw new AcpError('session_busy');
    const turn = { id, projection, permissions: new Map(), shellAbort: shell ? new AbortController() : null };
    activeTurns.set(id, turn);
    publish(id, true);
    if (shell) turn.shellTask = runShell(started, turn, text);
    else void runTurn(started, turn, binary, content);
  }

  function cancel(id) {
    const row = requireSession(id);
    const turn = activeTurns.get(id);
    if (!turn) {
      if (row.owner) throw new AcpError('session_busy');
      return;
    }
    if (turn.cancelled) return;
    store.setStopping(id, owner);
    turn.cancelled = true;
    if (turn.shellAbort) {
      turn.shellAbort.abort();
    } else if (!turn.dispatched) {
      void turn.entry?.connection.close();
    } else {
      try {
        turn.entry.connection.notify('session/cancel', { sessionId: turn.entry.nativeId });
        turn.cancelTimer = setTimeout(() => void turn.entry.connection.close(new AcpError('cancel_timeout')), cancelTimeout);
        turn.cancelTimer.unref();
      } catch {
        void turn.entry.connection.close();
      }
    }
    cancelPermissions(turn);
    publish(id);
  }

  function answerPermission(id, permissionId, optionId) {
    requireSession(id);
    const turn = activeTurns.get(id);
    const pending = turn?.permissions.get(permissionId);
    if (!pending || turn.cancelled || turn.entry.connection.closed) throw new AcpError('permission_not_pending');
    if (!pending.public.options.some((option) => option.id === optionId)) throw new AcpError('invalid_permission_option');
    if (!pending.respond({ outcome: { outcome: 'selected', optionId } })) throw new AcpError('permission_not_pending');
    turn.permissions.delete(permissionId);
    publish(id);
  }

  function getSnapshot(id, before) {
    const row = requireSession(id, before === undefined);
    const page = store.page(id, before);
    if (!page) throw new AcpError('invalid_cursor');
    return {
      session: summarize(row),
      phase: row.phase,
      ...(row.error ? { error: row.error } : {}),
      ...(row.stop_reason ? { stopReason: row.stop_reason } : {}),
      ...(before === undefined ? { commands: JSON.parse(row.commands), ...(row.models ? { models: sessionModels(row) } : {}) } : {}),
      permissions: [...(activeTurns.get(id)?.permissions.values() ?? [])].map((item) => item.public),
      ...page,
    };
  }

  function sessionModels(row) {
    const models = JSON.parse(row.models);
    const currentModelId = row.model_id ?? models.currentModelId;
    return { ...models, currentModelId: models.models.some((model) => model.id === currentModelId) ? currentModelId : null };
  }

  async function runModelSelection(row, modelId) {
    const { id, directory } = row;
    let entry;
    let selected;
    let previousModelId;
    try {
      entry = await resume(row, resolveBinary());
      const hasModel = (catalog) => catalog?.models.some((model) => model.id === modelId);
      let catalog = entry.models ?? (row.models ? JSON.parse(row.models) : null);
      if (!entry.models && !hasModel(catalog)) catalog = await discoverDirectoryModels(directory);
      if (!hasModel(catalog)) throw new AcpError('invalid_model');
      previousModelId = activeModelId(entry);
      await applyModel(entry, modelId);
      requireRunning();
      selected = { ...catalog, currentModelId: modelId };
      if (!store.commitModel(id, owner, selected, modelId)) throw new AcpError('session_busy');
    } catch (error) {
      if (!stopped && previousModelId && !entry.connection.closed) {
        await applyModel(entry, previousModelId).catch(() => {});
      }
      await entry?.connection.close();
      store.releaseModel(id, owner);
      throw error;
    }
    park(entry);
    if (row.model_id !== modelId || row.models !== JSON.stringify(selected)) publish(id);
    return selected;
  }

  async function selectModel(id, modelId) {
    const row = requireSession(id);
    if (row.owner) throw new AcpError('session_busy');
    await authorizedDirectory(row.directory, row.directory);
    requireSession(id);
    const claimed = store.claimModel(id, owner);
    if (claimed === 'missing') throw new AcpError('session_not_found');
    if (claimed === 'busy') throw new AcpError('session_busy');
    const selection = runModelSelection(claimed, modelId);
    modelSelections.set(id, selection);
    try { return await selection; } finally { modelSelections.delete(id); }
  }

  function rename(id, title) {
    const row = requireSession(id);
    const normalized = normalizeTitle(title);
    if (!normalized) throw new AcpError('invalid_request');
    if (store.setTitle({ id, title: normalized, source: 'local', owner, now: now() })) {
      publish(id, true);
      return summarize(requireSession(id));
    }
    return summarize(row);
  }

  function remove(id) {
    const row = requireSession(id);
    if (row.owner || !store.remove(id)) throw new AcpError('session_busy');
    void connections.get(id)?.connection.close();
    publish(id, true);
  }

  function stop() {
    if (stopped) return stopping;
    stopped = true;
    const closing = [];
    for (const turn of activeTurns.values()) {
      cancelPermissions(turn);
      if (turn.shellAbort) {
        turn.shellAbort.abort();
        closing.push(turn.shellTask);
      }
    }
    closing.push(...[...processes].map((entry) => entry.connection.close()));
    closing.push(...[...modelSelections.values()].map((selection) => selection.catch(() => {})));
    stopping = Promise.all(closing).then(() => {
      for (const turn of activeTurns.values()) {
        try {
          finish(turn, {
            status: 'interrupted', phase: 'interrupted', error: turn.shellAbort ? 'shell_interrupted' : 'agent_disconnected',
          });
        } catch {
          // The next Host can recover in-flight records after an unclean stop.
        }
      }
      localOwners.delete(owner);
      store.close();
    });
    return stopping;
  }

  return {
    getCapability: () => ({ available: !stopped && Boolean(resolveBinary()) }),
    getIndexRevision: () => indexRevision,
    createSession, discoverModels, selectModel, cancel, answerPermission, getSnapshot, rename, remove, stop,
    prompt: (id, messageId, text) => submit(id, messageId, text, 'prompt'),
    shell: (id, messageId, command) => submit(id, messageId, command, 'shell'),
    getSummary(id) {
      const row = getRow(id);
      return row ? summarize(row) : null;
    },
    listSummaries() {
      if (stopped) return [];
      for (const row of store.getActive()) recover(row);
      return store.list().map(summarize);
    },
    listDirectorySummaries(directory, cursor) {
      requireRunning();
      if (!isAbsoluteDirectory(directory)) throw new AcpError('invalid_request');
      const canonical = path.normalize(directory);
      const anchor = parseSummaryCursor(canonical, cursor);
      for (const row of store.getActive(canonical)) recover(row);
      const { rows, hasMore } = store.listDirectoryPage(canonical, anchor);
      const sessions = rows.map(summarize);
      return { sessions, nextCursor: hasMore ? antigravitySummaryCursor(sessions.at(-1)) : null };
    },
  };
}
