export type AgentHostAccess = 'off' | 'read-only' | 'delegate' | 'full';
export type MachineKind =
  | 'macbook'
  | 'mac-desktop'
  | 'linux-server'
  | 'linux-desktop'
  | 'windows'
  | 'container'
  | 'unknown';

export type GpuInfo = {
  readonly name: string;
  readonly memoryGB?: number;
};

export type MachineProfile = {
  readonly os: string;
  readonly osVersion: string;
  readonly arch: string;
  readonly hostname: string;
  readonly kind: MachineKind;
  readonly cpuCores: number;
  readonly memoryGB: number;
  readonly gpus?: ReadonlyArray<GpuInfo>;
  readonly tools?: ReadonlyArray<string>;
  readonly selfTags?: ReadonlyArray<string>;
  readonly selfDescription?: string;
  readonly probedAt: number;
};

export type HostFleetCapabilities = {
  readonly hostExec?: boolean;
  readonly sessionWait?: boolean;
};

export type HostAnnotations = {
  readonly alias?: string;
  readonly tags: ReadonlyArray<string>;
  readonly description: string;
  readonly agentAccess: AgentHostAccess;
  readonly defaultWorkdir?: string;
  readonly defaultModel?: string;
  readonly updatedAt: number;
};

export type HostAnnotationsPatch = {
  readonly alias?: string | null;
  readonly tags?: ReadonlyArray<string>;
  readonly description?: string;
  readonly agentAccess?: AgentHostAccess;
  readonly defaultWorkdir?: string | null;
  readonly defaultModel?: string | null;
};

export type FleetHostSource = 'local' | 'ssh' | 'relay' | 'direct';

export type FleetHostNode = {
  readonly id: string;
  readonly role: 'hub' | 'remote';
  readonly name: string;
  readonly source: FleetHostSource;
  readonly state: 'connected' | 'idle' | 'offline' | 'unauthorized' | 'incompatible' | 'connecting' | 'degraded';
  readonly available: boolean;
  readonly instanceId?: string;
  readonly version?: string;
  readonly machine?: MachineProfile;
  readonly fleetCapabilities?: HostFleetCapabilities;
  readonly annotations: HostAnnotations;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly path: string; readonly label?: string }>;
  readonly lastConnectedAt?: number;
  readonly lastError?: { readonly code: string; readonly message: string };
};

export type FleetSnapshot = {
  readonly supported: boolean;
  readonly hubId: string;
  readonly self: FleetHostNode;
  readonly hosts: ReadonlyArray<FleetHostNode>;
};

export type FleetRequest = (path: string, method?: string, body?: unknown) => Promise<unknown>;

export const SELF_HOST_ID = 'self';
export const AGENT_HOST_ACCESS_LEVELS: ReadonlyArray<AgentHostAccess> = ['off', 'read-only', 'delegate', 'full'];
export const ALIAS_MAX_LENGTH = 64;
export const TAGS_MAX_COUNT = 24;
export const TAG_MAX_LENGTH = 48;
export const DESCRIPTION_MAX_LENGTH = 1000;
export const WORKDIR_MAX_LENGTH = 4096;

const ALIAS_PATTERN = /^[a-zA-Z0-9._-]+$/;
const KINDS: readonly unknown[] = [
  'macbook', 'mac-desktop', 'linux-server', 'linux-desktop', 'windows', 'container', 'unknown',
];
const SOURCES: readonly unknown[] = ['local', 'ssh', 'relay', 'direct'];
const NODE_STATES: readonly unknown[] = [
  'connected', 'idle', 'offline', 'unauthorized', 'incompatible', 'connecting', 'degraded',
];

function hasControlChars(value: string, allow: readonly string[] = []): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if ((code < 32 || code === 127) && !allow.includes(ch)) return true;
  }
  return false;
}

export function isAgentHostAccess(value: unknown): value is AgentHostAccess {
  return typeof value === 'string' && (AGENT_HOST_ACCESS_LEVELS as readonly string[]).includes(value);
}

/** Split on commas (ASCII / full-width / ideographic) and whitespace; dedupe case-insensitively, keep order. */
export function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of String(raw ?? '').split(/[,\uff0c\u3001;\s]+/)) {
    const tag = Array.from(part).filter(ch => !hasControlChars(ch)).join('').trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

export function formatTagsInput(tags: readonly string[]): string {
  return tags.map(tag => tag.trim()).filter(Boolean).join(', ');
}

export function formatOsName(os: string): string {
  const key = os.trim().toLowerCase();
  if (key === 'darwin' || key === 'macos') return 'macOS';
  if (key === 'linux') return 'Linux';
  if (key === 'win32' || key === 'windows') return 'Windows';
  return os.trim();
}

function formatGigabytes(value: number): string {
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
  return `${rounded}GB`;
}

export function formatGpuSummary(gpus?: ReadonlyArray<GpuInfo>): string {
  if (!gpus || gpus.length === 0) return '';
  const counts = new Map<string, number>();
  for (const gpu of gpus) {
    const name = gpu.name.trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return Array.from(counts, ([name, count]) => (count > 1 ? `${count}x ${name}` : name)).join(', ');
}

/** `macOS · arm64 · 10c · 32GB` or `Linux · x64 · 16c · 64GB · 2x RTX 4090`; empty when unprobed. */
export function formatHardwareSummary(machine?: MachineProfile): string {
  if (!machine) return '';
  const parts: string[] = [];
  const os = formatOsName(machine.os);
  if (os) parts.push(os);
  if (machine.arch.trim()) parts.push(machine.arch.trim());
  if (machine.cpuCores > 0) parts.push(`${machine.cpuCores}c`);
  if (machine.memoryGB > 0) parts.push(formatGigabytes(machine.memoryGB));
  const gpu = formatGpuSummary(machine.gpus);
  if (gpu) parts.push(gpu);
  return parts.join(' · ');
}

/** Compact chip label, e.g. `macOS arm64`. */
export function formatHardwareBadge(machine?: MachineProfile): string {
  if (!machine) return '';
  return [formatOsName(machine.os), machine.arch.trim()].filter(Boolean).join(' ');
}

export type HostProfileDraft = {
  readonly alias: string;
  readonly tags: readonly string[];
  readonly description: string;
  readonly agentAccess: AgentHostAccess;
  readonly defaultWorkdir: string;
  readonly defaultModel: string;
};

export type HostProfileValidationCode =
  | 'alias_invalid'
  | 'alias_too_long'
  | 'tags_too_many'
  | 'tag_too_long'
  | 'description_too_long'
  | 'description_invalid'
  | 'workdir_invalid'
  | 'model_invalid'
  | 'workdir_too_long'
  | 'access_invalid';

export type HostProfileValidation =
  | { readonly ok: true; readonly patch: HostAnnotationsPatch }
  | { readonly ok: false; readonly code: HostProfileValidationCode; readonly field: keyof HostProfileDraft };

export function isAbsoluteHostPath(value: string): boolean {
  return /^\//.test(value) || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

function validModel(model: string): boolean {
  const slash = model.indexOf('/');
  return slash > 0 && slash <= 256 && slash < model.length - 1 && model.length - slash - 1 <= 256 && !/[\s\x00-\x1f\x7f-\x9f]/.test(model);
}

export function validateHostProfileDraft(draft: HostProfileDraft, initial?: HostAnnotations): HostProfileValidation {
  if (!isAgentHostAccess(draft.agentAccess)) return { ok: false, code: 'access_invalid', field: 'agentAccess' };

  const alias = draft.alias.trim();
  if (alias.length > ALIAS_MAX_LENGTH) return { ok: false, code: 'alias_too_long', field: 'alias' };
  if (alias && !ALIAS_PATTERN.test(alias)) return { ok: false, code: 'alias_invalid', field: 'alias' };

  const tags = parseTagsInput(formatTagsInput(draft.tags));
  if (tags.length > TAGS_MAX_COUNT) return { ok: false, code: 'tags_too_many', field: 'tags' };
  if (tags.some(tag => tag.length > TAG_MAX_LENGTH)) return { ok: false, code: 'tag_too_long', field: 'tags' };

  if (draft.description.length > DESCRIPTION_MAX_LENGTH) {
    return { ok: false, code: 'description_too_long', field: 'description' };
  }
  if (hasControlChars(draft.description, ['\n', '\t'])) {
    return { ok: false, code: 'description_invalid', field: 'description' };
  }

  const workdir = draft.defaultWorkdir.trim();
  const model = draft.defaultModel.trim();
  if (model && !validModel(model)) return { ok: false, code: 'model_invalid', field: 'defaultModel' };
  if (workdir.length > WORKDIR_MAX_LENGTH) return { ok: false, code: 'workdir_too_long', field: 'defaultWorkdir' };
  if (workdir && (hasControlChars(workdir) || !isAbsoluteHostPath(workdir))) {
    return { ok: false, code: 'workdir_invalid', field: 'defaultWorkdir' };
  }

  return {
    ok: true,
    patch: {
      alias: alias || null,
      tags,
      description: draft.description.trim(),
      agentAccess: draft.agentAccess,
      defaultWorkdir: workdir || null,
      ...(model === (initial?.defaultModel ?? '') ? {} : { defaultModel: model || null }),
    },
  };
}

export class HostProfileRequestError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, status?: number, message?: string) {
    super(message || code);
    this.name = 'HostProfileRequestError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function toRequestError(err: unknown): HostProfileRequestError {
  if (err instanceof HostProfileRequestError) return err;
  const source = (err && typeof err === 'object' ? err : {}) as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof source.status === 'number' ? source.status : undefined;
  const explicit = typeof source.code === 'string' && source.code.trim() ? source.code.trim() : '';
  const message = typeof source.message === 'string' ? source.message : err === undefined ? '' : String(err);
  let code = explicit;
  if (!code) {
    if (status === 401 || status === 403) code = 'unauthorized';
    else if (status === 404) code = 'host_not_found';
    else if (status === 409) code = 'alias_conflict';
    else code = 'request_failed';
  }
  return new HostProfileRequestError(code, status, message);
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

export function parseMachineProfile(input: unknown): MachineProfile | undefined {
  const value = object(input);
  const os = str(value.os);
  if (!os) return undefined;
  const gpus = Array.isArray(value.gpus)
    ? value.gpus.flatMap((entry): GpuInfo[] => {
        const gpu = object(entry);
        const name = str(gpu.name);
        if (!name) return [];
        const memoryGB = finite(gpu.memoryGB);
        return [memoryGB === undefined ? { name } : { name, memoryGB }];
      })
    : [];
  const tools = strings(value.tools);
  const selfTags = strings(value.selfTags);
  const selfDescription = str(value.selfDescription);
  return {
    os,
    osVersion: str(value.osVersion) ?? '',
    arch: str(value.arch) ?? '',
    hostname: str(value.hostname) ?? '',
    kind: KINDS.includes(value.kind) ? (value.kind as MachineKind) : 'unknown',
    cpuCores: finite(value.cpuCores) ?? 0,
    memoryGB: finite(value.memoryGB) ?? 0,
    ...(gpus.length ? { gpus } : {}),
    ...(tools.length ? { tools } : {}),
    ...(selfTags.length ? { selfTags } : {}),
    ...(selfDescription ? { selfDescription } : {}),
    probedAt: finite(value.probedAt) ?? 0,
  };
}

export function parseHostAnnotations(input: unknown, fallbackAccess: AgentHostAccess = 'delegate'): HostAnnotations {
  const value = object(input);
  const alias = str(value.alias);
  const defaultWorkdir = str(value.defaultWorkdir);
  const defaultModel = str(value.defaultModel)?.trim();
  return {
    ...(alias ? { alias } : {}),
    tags: strings(value.tags),
    description: str(value.description) ?? '',
    agentAccess: isAgentHostAccess(value.agentAccess) ? value.agentAccess : fallbackAccess,
    ...(defaultWorkdir ? { defaultWorkdir } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    updatedAt: finite(value.updatedAt) ?? 0,
  };
}

function parseFleetCapabilities(input: unknown): HostFleetCapabilities | undefined {
  const value = object(input);
  const hostExec = typeof value.hostExec === 'boolean' ? value.hostExec : undefined;
  const sessionWait = typeof value.sessionWait === 'boolean' ? value.sessionWait : undefined;
  if (hostExec === undefined && sessionWait === undefined) return undefined;
  return {
    ...(hostExec === undefined ? {} : { hostExec }),
    ...(sessionWait === undefined ? {} : { sessionWait }),
  };
}

export function parseFleetHostNode(input: unknown): FleetHostNode {
  const value = object(input);
  const id = str(value.id);
  if (!id) throw new HostProfileRequestError('invalid_response');
  const machine = parseMachineProfile(value.machine);
  const fleetCapabilities = parseFleetCapabilities(value.fleetCapabilities);
  const lastError = object(value.lastError);
  const lastErrorCode = str(lastError.code);
  const lastErrorMessage = str(lastError.message);
  const instanceId = str(value.instanceId);
  const version = str(value.version);
  const lastConnectedAt = finite(value.lastConnectedAt);
  const projects = Array.isArray(value.projects)
    ? value.projects.flatMap(entry => {
        const project = object(entry);
        const projectId = str(project.id);
        const path = str(project.path);
        if (!projectId || !path) return [];
        const label = str(project.label);
        return [label ? { id: projectId, path, label } : { id: projectId, path }];
      })
    : [];
  return {
    id,
    role: value.role === 'hub' || id === SELF_HOST_ID ? 'hub' : 'remote',
    name: str(value.name) ?? id,
    source: SOURCES.includes(value.source) ? (value.source as FleetHostSource) : id === SELF_HOST_ID ? 'local' : 'direct',
    state: NODE_STATES.includes(value.state) ? (value.state as FleetHostNode['state']) : 'idle',
    available: value.available !== false,
    ...(instanceId ? { instanceId } : {}),
    ...(version ? { version } : {}),
    ...(machine ? { machine } : {}),
    ...(fleetCapabilities ? { fleetCapabilities } : {}),
    annotations: parseHostAnnotations(value.annotations, id === SELF_HOST_ID ? 'full' : 'delegate'),
    projects,
    ...(lastConnectedAt === undefined ? {} : { lastConnectedAt }),
    ...(lastErrorCode && lastErrorMessage ? { lastError: { code: lastErrorCode, message: lastErrorMessage } } : {}),
  };
}

export function parseFleetSnapshot(input: unknown): FleetSnapshot {
  const value = object(input);
  if (typeof value.supported !== 'boolean' || !Array.isArray(value.hosts)) {
    throw new HostProfileRequestError('invalid_response');
  }
  return {
    supported: value.supported,
    hubId: str(value.hubId) ?? '',
    self: parseFleetHostNode({ role: 'hub', id: SELF_HOST_ID, source: 'local', ...object(value.self) }),
    hosts: value.hosts.map(parseFleetHostNode),
  };
}

const hostPath = (hostId: string, suffix: string) => `/api/hosts/${encodeURIComponent(hostId)}/${suffix}`;

export async function fetchFleetSnapshot(request: FleetRequest): Promise<FleetSnapshot> {
  let raw: unknown;
  try {
    raw = await request('/api/hosts/fleet', 'GET');
  } catch (err) {
    throw toRequestError(err);
  }
  return parseFleetSnapshot(raw);
}

export async function fetchHostModels(request: FleetRequest, hostId: string): Promise<string[]> {
  const { models } = object(await request(hostPath(hostId, 'models'), 'GET'));
  if (!Array.isArray(models)) throw new HostProfileRequestError('invalid_response');
  const choices = strings(models).filter(validModel);
  if (models.length && !choices.length) throw new HostProfileRequestError('invalid_response');
  return [...new Set(choices)];
}

export async function saveHostMetadata(
  request: FleetRequest,
  hostId: string,
  patch: HostAnnotationsPatch,
): Promise<{ hostId: string; annotations: HostAnnotations }> {
  let raw: unknown;
  try {
    raw = await request(hostPath(hostId, 'metadata'), 'PATCH', patch);
  } catch (err) {
    throw toRequestError(err);
  }
  const value = object(raw);
  if (!value.annotations || typeof value.annotations !== 'object') {
    throw new HostProfileRequestError('invalid_response');
  }
  return {
    hostId: str(value.hostId) ?? hostId,
    annotations: parseHostAnnotations(value.annotations, hostId === SELF_HOST_ID ? 'full' : 'delegate'),
  };
}

export async function probeHostProfile(
  request: FleetRequest,
  hostId: string,
): Promise<{ hostId: string; machine?: MachineProfile; fleetCapabilities?: HostFleetCapabilities }> {
  let raw: unknown;
  try {
    raw = await request(hostPath(hostId, 'probe'), 'POST', {});
  } catch (err) {
    throw toRequestError(err);
  }
  const value = object(raw);
  const machine = parseMachineProfile(value.machine);
  const fleetCapabilities = parseFleetCapabilities(value.fleetCapabilities);
  return {
    hostId: str(value.hostId) ?? hostId,
    ...(machine ? { machine } : {}),
    ...(fleetCapabilities ? { fleetCapabilities } : {}),
  };
}

/** Match a desktop connection row to its Hub fleet node: `local` is the Hub itself, others by host id then name. */
export function fleetNodeForConnection(
  snapshot: FleetSnapshot | null,
  conn: { id: string; label: string },
): FleetHostNode | undefined {
  if (!snapshot) return undefined;
  if (conn.id === 'local') return snapshot.self;
  return snapshot.hosts.find(host => host.id === conn.id) ?? snapshot.hosts.find(host => host.name === conn.label);
}

export function fleetIndexByHostId(snapshot: FleetSnapshot | null): Record<string, FleetHostNode> {
  const index: Record<string, FleetHostNode> = {};
  if (!snapshot) return index;
  for (const host of snapshot.hosts) index[host.id] = host;
  return index;
}

/** Compact chip labels for a host row subtitle: hardware, alias, tags, and non-default access. */
export function summarizeFleetNodeChips(
  node: FleetHostNode | undefined,
  labels: { access: (access: AgentHostAccess) => string },
  maxTags = 3,
): string[] {
  if (!node) return [];
  const chips: string[] = [];
  const badge = formatHardwareBadge(node.machine);
  if (badge) chips.push(badge);
  const { annotations } = node;
  if (annotations.alias) chips.push(`@${annotations.alias}`);
  const tags = annotations.tags.length ? annotations.tags : (node.machine?.selfTags ?? []);
  chips.push(...tags.slice(0, maxTags));
  const defaultAccess: AgentHostAccess = node.id === SELF_HOST_ID ? 'full' : 'delegate';
  if (annotations.agentAccess !== defaultAccess) chips.push(labels.access(annotations.agentAccess));
  return chips;
}
