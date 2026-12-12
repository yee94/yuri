import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;

export class AssignError extends Error {
  declare code: string;
  declare ambiguous?: boolean;
  declare sessionID?: string;
  declare messageID?: string;

  constructor(code: Loose, message: Loose, details: Loose = {}) {
    super(message);
    this.name = 'AssignError';
    this.code = code;
    if (details.ambiguous === true) this.ambiguous = true;
    if (typeof details.sessionID === 'string' && details.sessionID) this.sessionID = details.sessionID;
    if (typeof details.messageID === 'string' && details.messageID) this.messageID = details.messageID;
  }
}

export const ASSIGN_CODES = Object.freeze({
  PROJECT_REQUIRED: 'project_required',
  WORKSPACE_FORBIDDEN: 'workspace_forbidden',
  WORKTREE_NOT_FOUND: 'worktree_not_found',
  VALIDATION: 'validation_error',
  UPSTREAM: 'upstream_error',
  MODEL_NOT_FOUND: 'model_not_found',
  MODEL_AMBIGUOUS: 'model_ambiguous',
  IMAGE_NOT_SUPPORTED: 'image_not_supported',
  NO_PROVIDER: 'no_provider',
  PROMPT_AMBIGUOUS: 'prompt_ambiguous',
  NOT_FOUND: 'not_found',
});

export const PROJECT_REQUIRED_MESSAGE = 'No registered project is configured. Add a project in Settings before assigning work. Do not use assistant-workspaces.';

/** Bounded deadlines for worker session side effects (Promise.race + optional signal). */
export const ASSIGN_CREATE_TIMEOUT_MS = 30_000;
export const ASSIGN_PROMPT_TIMEOUT_MS = 45_000;
export const ASSIGN_DELETE_TIMEOUT_MS = 10_000;
export const ASSIGN_LOOKUP_TIMEOUT_MS = 8_000;

export interface ExecutionTarget {
  readonly hubId: string;
  readonly hostId: string;
  readonly instanceId: string;
}

export const executionTargetSchema = {
  type: 'object', additionalProperties: false, required: ['hubId', 'hostId', 'instanceId'],
  properties: Object.fromEntries(['hubId', 'hostId', 'instanceId'].map((key: Loose) => [key, { type: 'string', minLength: 1, maxLength: 256 }])),
  description: 'Exact remote machine identity from discovery. Omit only for the local Hub. Never omit a known remote target.',
};

/**
 * Contact-side target parsing: `undefined` means the local Hub. Differs from
 * `execution-target.ts`, whose parser rejects a missing target.
 */
export function parseExecutionTarget(value: any): ExecutionTarget | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key: Loose) => !['hubId', 'hostId', 'instanceId'].includes(key))
    || ['hubId', 'hostId', 'instanceId'].some((key: Loose) => typeof value[key] !== 'string' || !value[key].trim() || value[key].trim() !== value[key] || /[\x00-\x1f]/.test(value[key]) || value[key].length > 256)) {
    throw new AssignError('validation_error', 'target requires hubId, hostId and instanceId. A malformed remote target cannot use the local Hub.');
  }
  return { hubId: value.hubId.trim(), hostId: value.hostId.trim(), instanceId: value.instanceId.trim() };
}

/** Persisted in remote watch rows; the object JSON form is part of the stored contract. */
export const executionTargetKey = (target: unknown): string => target === undefined ? '' : JSON.stringify(parseExecutionTarget(target));
export const executionSessionKey = (sessionID: string, target?: unknown): string => target === undefined ? sessionID : `remote:${executionTargetKey(target)}:${sessionID}`;
const directoryKey = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
export const remoteDirectoryContained = (directory: unknown, root: unknown): boolean => {
  if (typeof directory !== 'string' || typeof root !== 'string' || /[\x00-\x1f]/.test(directory)
    || directory.replace(/\\/g, '/').split('/').some((segment: Loose) => segment === '.' || segment === '..')) return false;
  const candidate = directoryKey(directory), parent = directoryKey(root);
  return candidate === parent || candidate.startsWith(parent === '/' ? '/' : `${parent}/`);
};

const contained = (candidate: Loose, root: Loose) => candidate === root || candidate.startsWith(`${root}${path.sep}`);

/** Soft trim for optional path/title fields — missing stays null. */
const trim = (value: Loose, max: Loose = 10_000) => {
  if (typeof value !== 'string') return null;
  const next = value.trim();
  if (!next || next.length > max) return null;
  return next;
};

/**
 * Fail-closed string when the caller *provided* a field (not undefined).
 * Objects, blank strings, and over-max lengths throw — never silent null fallback.
 */
export function requireProvidedString(value: Loose, { field, max }: Loose) {
  if (value === undefined) return null;
  if (value === null) {
    throw new AssignError(
      ASSIGN_CODES.VALIDATION,
      `assign_session ${field} must be a non-empty string when provided.`,
    );
  }
  if (typeof value !== 'string') {
    throw new AssignError(
      ASSIGN_CODES.VALIDATION,
      `assign_session ${field} must be a string (got ${typeof value}).`,
    );
  }
  const next = value.trim();
  if (!next) {
    throw new AssignError(
      ASSIGN_CODES.VALIDATION,
      `assign_session ${field} must be a non-empty string when provided.`,
    );
  }
  if (next.length > max) {
    throw new AssignError(
      ASSIGN_CODES.VALIDATION,
      `assign_session ${field} exceeds ${max} characters.`,
    );
  }
  return next;
}

const promptAdmitted = (result: Loose) => (
  !result?.error
  && (result?.response?.status === 204 || result?.status === 204 || result?.data !== undefined || result?.response?.ok === true
    || (typeof result?.id === 'string' && result.id.length > 0 && result.type === 'user'))
);

const isTransportError = (error: Loose) => {
  if (!error) return false;
  if (error.name === 'TypeError' || error.name === 'FetchError' || error.name === 'AbortError') return true;
  const code = error.cause?.code || error.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE' || code === 'ABORT_ERR') {
    return true;
  }
  if (error.timedOut === true) return true;
  if (typeof error.message === 'string' && /timed out|aborted|network|fetch failed/i.test(error.message)) return true;
  return false;
};

const resultHttpStatus = (result: Loose) => {
  const status = result?.response?.status
    ?? result?.error?.status
    ?? result?.error?.statusCode
    ?? result?.status;
  return Number.isFinite(status) ? status : null;
};

/** Ambiguous: transport/timeout/5xx/no status — prompt may already be admitted upstream. */
export function isAmbiguousPromptFailure(error: Loose, result: Loose) {
  if (error && isTransportError(error)) return true;
  if (error?.timedOut === true) return true;
  if (!result && error) return isTransportError(error);
  if (!result) return true;
  if (promptAdmitted(result)) return false;
  const status = resultHttpStatus(result);
  if (status == null) return true;
  return status === 408 || status === 429 || status >= 500;
}

function raceDeadline(work: Loose, ms: Loose, label: Loose) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise((_: Loose, reject: Loose) => {
    timer = setTimeout(() => {
      const error: Loose = new Error(`${label} timed out after ${ms}ms`);
      error.code = ASSIGN_CODES.UPSTREAM;
      error.timedOut = true;
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

function normalizeProjectRoots(allowedRoots: Loose = []) {
  const seen = new Set();
  const roots = [];
  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    // realpath so /var vs /private/var (and prior resolveAssignDirectory results) still match.
    let resolved = path.resolve(root.trim());
    try {
      resolved = fs.realpathSync(resolved);
    } catch {
      // Keep path.resolve when the root is not yet on disk.
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    roots.push(resolved);
  }
  return roots;
}

export function isManagedAssistantWorkspace(candidate: Loose, managedWorkspaceRoot: Loose) {
  if (!candidate || !managedWorkspaceRoot) return false;
  const realpathOrResolve = (value: Loose) => {
    const resolved = path.resolve(value);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  return contained(realpathOrResolve(candidate), realpathOrResolve(managedWorkspaceRoot));
}

export function resolveAssignDirectory({
  projectPath,
  directory,
  branch,
  allowedRoots,
  managedWorkspaceRoot,
  defaultProjectPath = null,
  worktrees = [],
}: Loose) {
  const roots = normalizeProjectRoots(allowedRoots);
  if (roots.length === 0) {
    throw new AssignError(ASSIGN_CODES.PROJECT_REQUIRED, PROJECT_REQUIRED_MESSAGE);
  }

  const rejectManaged = (resolved: Loose) => {
    if (isManagedAssistantWorkspace(resolved, managedWorkspaceRoot)) {
      throw new AssignError(
        ASSIGN_CODES.WORKSPACE_FORBIDDEN,
        'Assign cannot use assistant-workspaces. Choose a registered project path.',
      );
    }
  };

  const underRoots = (resolved: Loose) => roots.some((root: Loose) => contained(resolved, root));

  const resolveExisting = (candidate: Loose) => {
    const raw = trim(candidate, 4096);
    if (!raw) return null;
    let resolved = path.resolve(raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new AssignError(ASSIGN_CODES.VALIDATION, 'The project directory does not exist.');
    }
    try {
      resolved = fs.realpathSync(resolved);
    } catch {
      throw new AssignError(ASSIGN_CODES.VALIDATION, 'The project directory does not exist.');
    }
    // Compare realpaths so a prior authoritative resolve cannot fail against non-real roots.
    rejectManaged(resolved);
    if (!underRoots(resolved)) {
      throw new AssignError(
        ASSIGN_CODES.WORKSPACE_FORBIDDEN,
        'That path is not a registered project. Add it in Settings, then assign again.',
      );
    }
    return resolved;
  };

  let target = resolveExisting(directory) || resolveExisting(projectPath) || resolveExisting(defaultProjectPath);

  if (!target && roots.length === 1) {
    rejectManaged(roots[0]);
    if (fs.existsSync(roots[0]) && fs.statSync(roots[0]).isDirectory()) {
      target = fs.realpathSync(roots[0]);
    }
  }

  if (!target) {
    throw new AssignError(
      ASSIGN_CODES.PROJECT_REQUIRED,
      'Choose a registered project path. Several projects are configured; assign cannot guess.',
    );
  }

  const branchName = trim(branch, 256);
  if (!branchName) return target;

  const match = (Array.isArray(worktrees) ? worktrees : []).find((entry: Loose) => {
    const entryBranch = trim(entry?.branch, 256);
    if (!entryBranch) return false;
    return entryBranch === branchName || entryBranch === `refs/heads/${branchName}`;
  });
  if (!match?.path) {
    throw new AssignError(
      ASSIGN_CODES.WORKTREE_NOT_FOUND,
      `No existing worktree is checked out on ${branchName}. Create that worktree in Chat first, then assign again.`,
    );
  }
  return resolveExisting(match.path);
}

/** Safe OpenCode file parts only — no base64 logging, no path inventing. */
export function sanitizeAssignFileParts(parts: Loose = []) {
  const out = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!part || typeof part !== 'object' || part.type !== 'file') continue;
    const mime = trim(part.mime, 256);
    const url = typeof part.url === 'string' && part.url.trim() ? part.url.trim() : '';
    if (!mime || !url) continue;
    const filename = trim(part.filename, 512);
    out.push(filename ? { type: 'file', mime, url, filename } : { type: 'file', mime, url });
  }
  return out;
}

/** Stable attachment fingerprint for same-turn assign dedup (no file bodies). */
export function attachmentScopeKey(parts: Loose = []) {
  return sanitizeAssignFileParts(parts).map((part: Loose) => (
    crypto.createHash('sha256').update(JSON.stringify(part)).digest('hex')
  ));
}

export function buildAssignParts({ prompt, fileParts = [] }: Loose) {
  const text = trim(prompt, 200_000);
  if (!text) {
    throw new AssignError(ASSIGN_CODES.VALIDATION, 'assign_session requires a coding prompt for the worker session.');
  }
  const files = sanitizeAssignFileParts(fileParts);
  return [{ type: 'text', text }, ...files];
}

export function hasAssignImageParts(parts: Loose = []) {
  return sanitizeAssignFileParts(parts).some((part: Loose) => String(part.mime).toLowerCase().startsWith('image/'));
}

/**
 * Directory from authoritative OpenCode session payload.
 * Prefer session.directory / path / project.worktree — never invent paths.
 */
export function extractSessionDirectory(session: Loose) {
  const payload = session?.data && typeof session.data === 'object' && !Array.isArray(session.data)
    ? session.data
    : session;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return trim(payload.location?.directory, 4096)
    || trim(payload.directory, 4096)
    || trim(payload.path, 4096)
    || trim(payload.project?.worktree, 4096)
    || trim(payload.project?.directory, 4096)
    || trim(payload.project?.path, 4096)
    || null;
}

/** Title from session payload or index row. */
export function extractSessionTitle(session: Loose) {
  const payload = session?.data && typeof session.data === 'object' && !Array.isArray(session.data)
    ? session.data
    : session;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return trim(payload.title, 256) || null;
}

/**
 * Map OpenCode session + messages into contact watch/card status.
 * Used as the baseline when watching an existing session so an already-terminal
 * idle is not treated as a fresh complete transition.
 * - busy/retry → busy (in-flight)
 * - session.error / last assistant error → error
 * - idle / time.completed / missing session → complete
 * - otherwise busy (keep watching; never invent complete from silence)
 */
export function mapSessionToWatchStatus({
  session = null,
  messages = null,
  missing = false,
}: Loose = {}) {
  if (missing) return 'complete';
  const payload = session?.data && typeof session.data === 'object' && !Array.isArray(session.data)
    ? session.data
    : session;
  if (payload?.error) return 'error';

  const statusType = typeof payload?.status?.type === 'string'
    ? payload.status.type
    : (typeof payload?.status === 'string'
      ? payload.status
      : (typeof payload?.type === 'string' ? payload.type : ''));
  if (statusType === 'busy' || statusType === 'retry') return 'busy';
  if (statusType === 'question') return 'question';

  const rows = Array.isArray(messages)
    ? messages
    : (Array.isArray(messages?.data) ? messages.data : []);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const info = rows[index]?.info ?? rows[index];
    if (info?.role !== 'assistant' && info?.type !== 'assistant') continue;
    if (info?.error) return 'error';
    if (info?.time?.completed) return 'complete';
    break;
  }

  if (statusType === 'idle' || payload?.time?.completed) return 'complete';
  // No terminal signal — keep in-flight so later idle can settle once.
  return 'busy';
}

/**
 * Normalize a session/message model object to { providerID, modelID }.
 * Accepts `{ providerID, id }` or `{ providerID, modelID }`. Lookup failures stay null.
 */
export function normalizeAssignSessionModel(model: Loose) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) return null;
  const providerID = trim(model.providerID, 256);
  const modelID = trim(model.modelID, 256) || trim(model.id, 256);
  if (!providerID || !modelID) return null;
  return { providerID, modelID };
}

/**
 * Extract the last worker model from a session.get payload and optional messages list.
 * Priority: session.model → newest user/assistant info.model. Never throws.
 */
export function extractAssignSessionModel({ session = null, messages = null }: Loose = {}) {
  const payload = session?.data && typeof session.data === 'object' && !Array.isArray(session.data)
    ? session.data
    : session;
  const fromSession = normalizeAssignSessionModel(payload?.model);
  if (fromSession) return fromSession;

  const rows = Array.isArray(messages)
    ? messages
    : (Array.isArray(messages?.data) ? messages.data : []);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    const info = row?.info && typeof row.info === 'object' ? row.info : row;
    const role = info?.role || info?.type || row?.role || row?.type;
    if (role !== 'user' && role !== 'assistant') continue;
    const hit = normalizeAssignSessionModel(info?.model || row?.model);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve worker model for assign.
 * - No explicit selection → reused session model (catalog match, source session) else assistant default.
 * - Explicit selection → must resolve uniquely against the connected catalog; never silent fallback.
 * - Provided but illegal/blank/overlong/conflicting fields fail closed (validation_error).
 * - Session model missing/not-in-catalog degrades to assistant default (never fails assign).
 */
export function resolveAssignWorkerModel({
  providerID,
  modelID,
  model,
  fallback = {},
  sessionModel = null,
  catalog = null,
}: Loose = {}) {
  const explicitProvider = requireProvidedString(providerID, { field: 'providerID', max: 256 });
  const explicitModel = requireProvidedString(modelID, { field: 'modelID', max: 256 });
  const combined = requireProvidedString(model, { field: 'model', max: 512 });
  const hasExplicit = Boolean(explicitProvider || explicitModel || combined);

  const fallbackProvider = trim(fallback.providerID, 256);
  const fallbackModel = trim(fallback.modelID, 256);

  if (!hasExplicit) {
    const session = normalizeAssignSessionModel(sessionModel);
    if (session && catalog && Array.isArray(catalog.models)) {
      const hit = catalog.models.find((item: Loose) => (
        item?.providerID === session.providerID && item?.modelID === session.modelID
      ));
      if (hit) {
        return {
          providerID: session.providerID,
          modelID: session.modelID,
          source: 'session',
          name: typeof hit.name === 'string' ? hit.name : null,
          acceptsImages: hit.acceptsImages === true ? true : hit.acceptsImages === false ? false : null,
        };
      }
    }
    if (!fallbackProvider || !fallbackModel) {
      throw new AssignError(ASSIGN_CODES.VALIDATION, 'Assistant is missing a connected provider/model.');
    }
    return {
      providerID: fallbackProvider,
      modelID: fallbackModel,
      source: 'assistant',
      name: null,
      acceptsImages: null,
    };
  }

  if (!catalog || !Array.isArray(catalog.models)) {
    throw new AssignError(
      ASSIGN_CODES.UPSTREAM,
      'Connected model catalog is unavailable. Cannot resolve an explicit worker model.',
    );
  }

  let wantedProvider = explicitProvider;
  let wantedModel = explicitModel;
  let fromCombinedProvider = null;
  let fromCombinedModel = null;

  if (combined) {
    if (combined.includes('/')) {
      const slash = combined.indexOf('/');
      fromCombinedProvider = combined.slice(0, slash).trim();
      fromCombinedModel = combined.slice(slash + 1).trim();
      if (!fromCombinedProvider || !fromCombinedModel) {
        throw new AssignError(
          ASSIGN_CODES.VALIDATION,
          'assign_session model must be provider/modelID when it contains a slash.',
        );
      }
    } else if (!wantedModel) {
      wantedModel = combined;
    } else {
      // model without slash while modelID already set — treat as conflicting alias only if different
      if (combined !== wantedModel && combined.toLowerCase() !== wantedModel.toLowerCase()) {
        throw new AssignError(
          ASSIGN_CODES.VALIDATION,
          'assign_session model conflicts with modelID.',
        );
      }
    }
  }

  if (fromCombinedProvider && fromCombinedModel) {
    if (wantedProvider && wantedProvider !== fromCombinedProvider) {
      throw new AssignError(
        ASSIGN_CODES.VALIDATION,
        'assign_session providerID conflicts with model provider/modelID.',
      );
    }
    if (wantedModel && wantedModel !== fromCombinedModel) {
      throw new AssignError(
        ASSIGN_CODES.VALIDATION,
        'assign_session modelID conflicts with model provider/modelID.',
      );
    }
    wantedProvider = wantedProvider || fromCombinedProvider;
    wantedModel = wantedModel || fromCombinedModel;
  }

  if (wantedProvider && !wantedModel && !fromCombinedModel && !combined) {
    // provider only — may be ambiguous across that provider's models
  }

  const models = catalog.models.filter((entry: Loose) => entry && typeof entry === 'object');
  let matches = models.filter((entry: Loose) => {
    const entryProvider = trim(entry.providerID, 256);
    const entryModel = trim(entry.modelID, 256);
    const entryName = trim(entry.name, 512);
    if (!entryProvider || !entryModel) return false;
    if (wantedProvider && wantedModel) {
      return entryProvider === wantedProvider && entryModel === wantedModel;
    }
    if (wantedProvider && !wantedModel) {
      return entryProvider === wantedProvider;
    }
    if (!wantedProvider && wantedModel) {
      if (explicitModel) return entryModel === wantedModel;
      const needle = wantedModel.toLowerCase();
      return entryModel.toLowerCase() === needle
        || (entryName && entryName.toLowerCase() === needle)
        || `${entryProvider}/${entryModel}`.toLowerCase() === needle;
    }
    return false;
  });

  // Only the informal `model` alias gets fuzzy matching. Explicit IDs remain exact.
  if (matches.length === 0 && combined && !combined.includes('/') && !explicitModel) {
    const normalize = (value: Loose) => trim(value, 512)!.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const needle = normalize(combined);
    const eligible = models.filter((entry: Loose) => !wantedProvider || entry.providerID === wantedProvider);
    if (needle.length >= 2) {
      const exact = eligible.filter((entry: Loose) => normalize(entry.modelID) === needle || normalize(entry.name) === needle);
      matches = exact.length > 0 ? exact : eligible.filter((entry: Loose) => (
        normalize(entry.modelID).includes(needle) || normalize(entry.name).includes(needle)
      ));
    }
  }

  if (matches.length === 0) {
    const label = wantedProvider && wantedModel
      ? `${wantedProvider}/${wantedModel}`
      : (wantedModel || wantedProvider || combined || 'model');
    throw new AssignError(
      ASSIGN_CODES.MODEL_NOT_FOUND,
      `No connected OpenCode model matches ${label}. Use a model from the connected catalog.`,
    );
  }
  if (matches.length > 1) {
    const options = matches
      .slice(0, 8)
      .map((entry: Loose) => `${entry.providerID}/${entry.modelID}`)
      .join(', ');
    throw new AssignError(
      ASSIGN_CODES.MODEL_AMBIGUOUS,
      `Several connected models match that selection (${options}). Pass providerID and modelID.`,
    );
  }

  const chosen = matches[0];
  return {
    providerID: chosen.providerID,
    modelID: chosen.modelID,
    source: 'explicit',
    name: typeof chosen.name === 'string' ? chosen.name : null,
    acceptsImages: chosen.acceptsImages === true,
  };
}

/**
 * Variant strategy for the worker prompt:
 * - Explicit tool variant wins (fail-closed if illegal).
 * - Default/same-as-assistant model may reuse the contact assistant variant.
 * - Cross-model explicit worker never reuses the contact variant (unsupported elsewhere).
 */
export function resolveAssignWorkerVariant({
  source,
  workerProviderID,
  workerModelID,
  assistant = {},
  variant,
}: Loose = {}) {
  if (variant !== undefined) {
    if (variant === null) return null;
    return requireProvidedString(variant, { field: 'variant', max: 256 });
  }
  const assistantVariant = trim(assistant.variant, 256);
  if (!assistantVariant) return null;
  const sameModel = trim(assistant.providerID, 256) === trim(workerProviderID, 256)
    && trim(assistant.modelID, 256) === trim(workerModelID, 256);
  if (source === 'assistant' || sameModel) return assistantVariant;
  // Cross-model: do not forward a contact-only variant onto a different worker model.
  return null;
}

function assertAssignFileCapability({ fileParts = [], acceptsImages = null }: Loose = {}) {
  if (!hasAssignImageParts(fileParts)) return;
  if (acceptsImages === true) return;
  throw new AssignError(
    ASSIGN_CODES.IMAGE_NOT_SUPPORTED,
    'The worker model does not accept images. Choose a vision-capable connected model, or assign without image attachments.',
  );
}

async function bestEffortDeleteSession(deleteSession: Loose, { sessionID, directory }: Loose) {
  if (typeof deleteSession !== 'function' || !sessionID) return;
  try {
    await raceDeadline(
      deleteSession({ sessionID, directory }),
      ASSIGN_DELETE_TIMEOUT_MS,
      'assign session.delete',
    );
  } catch {
    // Cleanup is best-effort; surface the original prompt failure.
  }
}

async function lookupAdmittedMessage(lookupMessage: Loose, { sessionID, messageID, directory }: Loose) {
  if (typeof lookupMessage !== 'function' || !sessionID || !messageID) return null;
  try {
    const found = await raceDeadline(
      lookupMessage({ sessionID, messageID, directory }),
      ASSIGN_LOOKUP_TIMEOUT_MS,
      'assign message lookup',
    );
    if (found === true) return true;
    if (found && typeof found === 'object' && (found.admitted === true || found.found === true || found.id || found.messageID)) {
      return true;
    }
    return false;
  } catch {
    return null;
  }
}

export async function assignSession(input: Loose = {}) {
  if (input.prompt === undefined || input.prompt === null) {
    throw new AssignError(ASSIGN_CODES.VALIDATION, 'assign_session requires a coding prompt for the worker session.');
  }
  const codingPrompt = requireProvidedString(input.prompt, { field: 'prompt', max: 200_000 });

  const resolveDirectory = input.resolveDirectory || resolveAssignDirectory;
  const projectDirectory = await resolveDirectory({
    projectPath: input.projectPath,
    directory: input.directory,
    branch: null,
    allowedRoots: input.allowedRoots,
    managedWorkspaceRoot: input.managedWorkspaceRoot,
    defaultProjectPath: input.defaultProjectPath,
    worktrees: [],
  });

  let directory = projectDirectory;
  const branchName = trim(input.branch, 256);
  if (branchName && !trim(input.directory, 4096)) {
    const worktrees = typeof input.listWorktrees === 'function'
      ? await input.listWorktrees(projectDirectory)
      : (input.worktrees || []);
    directory = await resolveDirectory({
      projectPath: projectDirectory,
      directory: projectDirectory,
      branch: branchName,
      allowedRoots: input.allowedRoots,
      managedWorkspaceRoot: input.managedWorkspaceRoot,
      worktrees,
    });
  }

  const assistant = input.assistant && typeof input.assistant === 'object' ? input.assistant : {};
  const selectedModel = typeof input.resolveModel === 'function' ? await input.resolveModel(directory) : input.model;
  let resolvedModel;
  if (input.useTargetDefaults === true) {
    resolvedModel = { source: 'target-default', acceptsImages: null };
  } else if (selectedModel && typeof selectedModel === 'object' && !Array.isArray(selectedModel)) {
    const objectProvider = trim(selectedModel.providerID, 256);
    const objectModel = trim(selectedModel.modelID, 256);
    if (!objectProvider || !objectModel) {
      throw new AssignError(
        ASSIGN_CODES.VALIDATION,
        'assign_session model object requires providerID and modelID.',
      );
    }
    resolvedModel = {
      providerID: objectProvider,
      modelID: objectModel,
      source: selectedModel.source || 'explicit',
      acceptsImages: selectedModel.acceptsImages === true ? true : selectedModel.acceptsImages === false ? false : null,
    };
  } else {
    if (selectedModel !== undefined && selectedModel !== null && typeof selectedModel !== 'string') {
      throw new AssignError(
        ASSIGN_CODES.VALIDATION,
        'assign_session model must be a string or resolved {providerID,modelID} object.',
      );
    }
    resolvedModel = resolveAssignWorkerModel({
      providerID: input.providerID,
      modelID: input.modelID,
      model: selectedModel,
      fallback: {
        providerID: assistant.providerID,
        modelID: assistant.modelID,
      },
      sessionModel: input.sessionModel,
      catalog: input.catalog,
    });
  }

  const fileParts = sanitizeAssignFileParts(input.fileParts || input.parts || []);
  if (!input.useTargetDefaults) assertAssignFileCapability({
    fileParts,
    acceptsImages: input.acceptsImages == null ? resolvedModel.acceptsImages : input.acceptsImages,
  });

  const sessionID = trim(input.sessionID, 256);
  const title = trim(input.title, 256) || codingPrompt!.slice(0, 80);
  const messageID = trim(input.messageID, 256) || `msg_assign_${crypto.randomUUID()}`;
  const model = input.useTargetDefaults ? null : { providerID: resolvedModel.providerID, modelID: resolvedModel.modelID };
  const parts = buildAssignParts({ prompt: codingPrompt, fileParts });
  const workerVariant = resolveAssignWorkerVariant({
    source: resolvedModel.source,
    workerProviderID: model?.providerID,
    workerModelID: model?.modelID,
    assistant,
    variant: input.variant,
  });
  // Subscriber identity lives on `assigned`, not `assistant`.
  // `yuri.assistant.assistantID` marks a hidden system binding.
  // A caller-supplied `metadata` (script runtime provenance) replaces the assistant default verbatim.
  const metadata = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? input.metadata
    : {
        yuri: {
          assigned: {
            from: 'contact',
            assistantID: assistant.id || assistant.assistantID || null,
            name: assistant.name || null,
          },
        },
      };
  const promptInput = {
    directory,
    messageID,
    model,
    parts,
    ...(trim(assistant.agent, 256) ? { agent: trim(assistant.agent, 256) } : {}),
    ...(workerVariant ? { variant: workerVariant } : {}),
  };

  const createTimeoutMs = Number.isFinite(input.createTimeoutMs) ? input.createTimeoutMs : ASSIGN_CREATE_TIMEOUT_MS;
  const promptTimeoutMs = Number.isFinite(input.promptTimeoutMs) ? input.promptTimeoutMs : ASSIGN_PROMPT_TIMEOUT_MS;

  if (typeof input.promptExisting !== 'function' || (!sessionID && typeof input.createSession !== 'function')) {
    throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Worker session APIs are unavailable.');
  }

  input.signal?.throwIfAborted();
  let targetSessionID = sessionID;
  if (!targetSessionID) {
    let created;
    try {
      created = await raceDeadline(
        input.createSession({ directory, title, metadata }),
        createTimeoutMs,
        'assign session.create',
      );
    } catch (error: Loose) {
      throw error instanceof AssignError
        ? error
        : new AssignError(ASSIGN_CODES.UPSTREAM, error?.timedOut ? error.message : 'Failed to create a coding session.');
    }
    targetSessionID = created?.data?.id || created?.id;
    if (created?.error || !targetSessionID) {
      throw new AssignError(ASSIGN_CODES.UPSTREAM, 'Failed to create a coding session.');
    }
  }

  // A cancelled contact must not submit work after a late create response.
  // Retain that session: creation succeeded, and cancellation is not deletion.
  input.signal?.throwIfAborted();
  let prompted;
  let promptError;
  try {
    prompted = await raceDeadline(
      input.promptExisting({ ...promptInput, sessionID: targetSessionID }),
      promptTimeoutMs,
      'assign promptAsync',
    );
  } catch (error: Loose) {
    promptError = error;
  }

  let promptStatus = 'admitted';
  if (promptError || !promptAdmitted(prompted)) {
    if (!isAmbiguousPromptFailure(promptError, prompted)) {
      if (!sessionID) await bestEffortDeleteSession(input.deleteSession, { sessionID: targetSessionID, directory });
      throw promptError instanceof AssignError
        ? promptError
        : new AssignError(ASSIGN_CODES.UPSTREAM, 'Failed to submit the prompt to the worker session.');
    }
    const found = await lookupAdmittedMessage(input.lookupMessage, { sessionID: targetSessionID, messageID, directory });
    // Keep the worker while admission is unknown; retry uses the same identities.
    if (found !== true) {
      throw new AssignError(
        ASSIGN_CODES.PROMPT_AMBIGUOUS,
        'Worker prompt admission is unknown. Resume with the same sessionID and messageID.',
        { ambiguous: true, sessionID: targetSessionID, messageID },
      );
    }
    promptStatus = 'confirmed';
  }

  return {
    sessionID: targetSessionID,
    directory,
    title,
    status: 'busy',
    reused: Boolean(sessionID),
    messageID,
    branch: branchName,
    model,
    attachmentCount: fileParts.length,
    promptStatus,
  };
}
