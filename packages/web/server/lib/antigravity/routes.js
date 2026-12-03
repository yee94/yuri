import { AcpError } from './connection.js';

const PREFIX = '/api/yuri/antigravity';
const SESSION = `${PREFIX}/sessions/:id`;
const MAX_PROMPT_BYTES = 64 * 1024;
const isMessageId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const isModelId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_.:/-]{0,159}$/i.test(value);
const SERVER_ERRORS = {
  invalid_request: [400, 'Invalid Antigravity request.'],
  body_too_large: [413, 'Antigravity request body is too large.'],
  json_required: [415, 'Antigravity requests require a JSON body.'],
  invalid_cursor: [400, 'Invalid Antigravity history cursor.'],
  invalid_permission_option: [400, 'The permission option is invalid.'],
  invalid_model: [400, 'The Antigravity model is unavailable.'],
  directory_forbidden: [403, 'The directory is outside the registered local projects.'],
  session_not_found: [404, 'Antigravity session not found.'],
  native_session_unavailable: [409, 'The Antigravity CLI can no longer open this session.'],
  resume_unsupported: [409, 'The Antigravity CLI does not support reopening this session.'],
  message_id_conflict: [409, 'The message ID was already used for a different turn.'],
  session_busy: [409, 'The Antigravity session already has an active turn.'],
  permission_not_pending: [409, 'The permission request is no longer pending.'],
  authentication_required: [412, 'Sign in to Antigravity on the Host.'],
  binary_unavailable: [503, 'Antigravity CLI is unavailable on the Host.'],
  host_busy: [503, 'All Antigravity process slots for this operation are in use.'],
  host_stopping: [503, 'The Antigravity Host is shutting down.'],
  agent_start_failed: [502, 'The Antigravity CLI could not start.'],
  agent_disconnected: [502, 'The Antigravity CLI disconnected.'],
  unsupported_protocol: [502, 'The Antigravity CLI did not negotiate ACP v1.'],
  agent_protocol_error: [502, 'The Antigravity CLI returned an invalid protocol message.'],
  agent_failed: [502, 'The Antigravity CLI could not complete the request.'],
  agent_timeout: [504, 'The Antigravity CLI did not respond in time.'],
  internal_error: [500, 'The Antigravity Host could not complete the request.'],
};

function requireBody(req, ...keys) {
  if (!req.is('application/json')) throw new AcpError('json_required');
  const { body } = req;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== keys.length
    || !keys.every((key) => Object.hasOwn(body, key))) throw new AcpError('invalid_request');
  return body;
}

function cursorOf(before) {
  if (before === undefined) return undefined;
  if (typeof before !== 'string' || !/^\d{1,16}$/.test(before) || !Number.isSafeInteger(Number(before)) || Number(before) < 1) {
    throw new AcpError('invalid_cursor');
  }
  return Number(before);
}

function sendError(res, code) {
  const [status, error] = SERVER_ERRORS[code];
  res.set('Cache-Control', 'private, no-store').status(status).json({ code, error });
}

function handle(action) {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      await action(req, res);
    } catch (failure) {
      const code = failure instanceof AcpError && Object.hasOwn(SERVER_ERRORS, failure.code) ? failure.code : 'internal_error';
      sendError(res, code);
    }
  };
}

export function registerAntigravityRoutes(app, runtime) {
  app.use(PREFIX, (failure, _req, res, next) => {
    if (failure?.type === 'entity.parse.failed') return sendError(res, 'invalid_request');
    if (failure?.type === 'entity.too.large') return sendError(res, 'body_too_large');
    if (failure?.type === 'charset.unsupported' || failure?.type === 'encoding.unsupported') return sendError(res, 'json_required');
    return next(failure);
  });
  app.get(`${PREFIX}/capability`, handle((_req, res) => res.json(runtime.getCapability())));
  app.post(`${PREFIX}/models`, handle(async (req, res) => {
    const { directory } = requireBody(req, 'directory');
    res.json({ catalog: await runtime.discoverModels(directory) });
  }));
  app.get(`${PREFIX}/sessions`, handle((req, res) => {
    const { directory, cursor } = req.query;
    res.json(runtime.listDirectorySummaries(directory, cursor));
  }));
  app.post(`${PREFIX}/sessions`, handle(async (req, res) => {
    const { directory, modelId } = Object.hasOwn(req.body ?? {}, 'modelId')
      ? requireBody(req, 'directory', 'modelId') : requireBody(req, 'directory');
    if (modelId !== undefined && !isModelId(modelId)) throw new AcpError('invalid_request');
    const session = await runtime.createSession(directory, modelId);
    res.status(201).json({ session });
  }));
  app.get(SESSION, handle((req, res) => res.json(runtime.getSnapshot(req.params.id, cursorOf(req.query.before)))));
  app.patch(`${SESSION}/model`, handle(async (req, res) => {
    const { modelId } = requireBody(req, 'modelId');
    if (!isModelId(modelId)) throw new AcpError('invalid_request');
    res.json(await runtime.selectModel(req.params.id, modelId));
  }));
  app.post(`${SESSION}/prompt`, handle(async (req, res) => {
    const { messageId, text } = requireBody(req, 'messageId', 'text');
    if (!isMessageId(messageId) || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > MAX_PROMPT_BYTES) {
      throw new AcpError('invalid_request');
    }
    await runtime.prompt(req.params.id, messageId, text);
    res.status(202).json({ accepted: true });
  }));
  app.post(`${SESSION}/shell`, handle(async (req, res) => {
    const { messageId, command } = requireBody(req, 'messageId', 'command');
    if (!isMessageId(messageId) || typeof command !== 'string' || !command.trim()
      || command.includes('\0') || Buffer.byteLength(command) > MAX_PROMPT_BYTES) {
      throw new AcpError('invalid_request');
    }
    await runtime.shell(req.params.id, messageId, command);
    res.status(202).json({ accepted: true });
  }));
  app.post(`${SESSION}/cancel`, handle((req, res) => {
    requireBody(req);
    runtime.cancel(req.params.id);
    res.status(202).json({ accepted: true });
  }));
  app.post(`${SESSION}/permissions/:permissionId`, handle((req, res) => {
    const { optionId } = requireBody(req, 'optionId');
    if (typeof optionId !== 'string' || !optionId || optionId.length > 256) throw new AcpError('invalid_request');
    runtime.answerPermission(req.params.id, req.params.permissionId, optionId);
    res.status(204).end();
  }));
  app.patch(SESSION, handle((req, res) => {
    const { title } = requireBody(req, 'title');
    if (typeof title !== 'string' || title.length > 160) throw new AcpError('invalid_request');
    res.json({ session: runtime.rename(req.params.id, title) });
  }));
  app.delete(SESSION, handle((req, res) => {
    runtime.remove(req.params.id);
    res.status(204).end();
  }));
}
