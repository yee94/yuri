import { GatewayHttpError } from '../../core/errors.ts';

export type AgentHostAccess = 'off' | 'read-only' | 'delegate' | 'full';
export type MachineKind =
  | 'macbook'
  | 'mac-desktop'
  | 'linux-server'
  | 'linux-desktop'
  | 'windows'
  | 'container'
  | 'unknown';

export interface GpuInfo {
  readonly name: string;
  readonly memoryGB?: number;
}

export interface MachineProfile {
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
}

export interface HostFleetCapabilities {
  readonly hostExec?: boolean;
  readonly hostFiles?: boolean;
  readonly sessionWait?: boolean;
}

export interface HostAnnotations {
  readonly alias?: string;
  readonly tags: ReadonlyArray<string>;
  readonly description: string;
  readonly agentAccess: AgentHostAccess;
  readonly defaultWorkdir?: string;
  /** Only an explicit host override is stored. Absence inherits the parent session model. */
  readonly defaultModel?: string;
  readonly updatedAt: number;
}

export interface HostAnnotationsPatch {
  readonly alias?: string | null;
  readonly tags?: ReadonlyArray<string>;
  readonly description?: string;
  readonly agentAccess?: AgentHostAccess;
  readonly defaultWorkdir?: string | null;
  readonly defaultModel?: string | null;
}

export interface FleetHostNode {
  readonly id: string;
  readonly role: 'hub' | 'remote';
  readonly name: string;
  readonly source: 'local' | 'ssh' | 'relay' | 'direct';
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
}

export interface FleetSnapshot {
  readonly supported: boolean;
  readonly hubId: string;
  readonly self: FleetHostNode;
  readonly hosts: ReadonlyArray<FleetHostNode>;
}

export const AGENT_HOST_ACCESS_VALUES: ReadonlyArray<AgentHostAccess> = ['off', 'read-only', 'delegate', 'full'];
export const MACHINE_KIND_VALUES: ReadonlyArray<MachineKind> = [
  'macbook',
  'mac-desktop',
  'linux-server',
  'linux-desktop',
  'windows',
  'container',
  'unknown',
];

export const ANNOTATION_LIMITS = {
  aliasMax: 64,
  tagsMax: 24,
  tagMax: 48,
  descriptionMax: 1000,
  workdirMax: 4096,
} as const;

const ALIAS_RE = /^[a-zA-Z0-9._-]+$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const DESCRIPTION_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/;
const ABSOLUTE_PATH_RE = /^(\/|[a-zA-Z]:[\\/]|\\\\)/;

const invalid = (message: string) => new GatewayHttpError({ status: 400, code: 'validation_error', message });

function normalizeTags(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw invalid(`${field} must be an array of strings`);
  if (value.length > ANNOTATION_LIMITS.tagsMax) throw invalid(`${field} allows at most ${ANNOTATION_LIMITS.tagsMax} entries`);
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw invalid(`${field} must be an array of strings`);
    const tag = entry.trim();
    if (!tag || tag.length > ANNOTATION_LIMITS.tagMax) throw invalid(`${field} entries must be 1..${ANNOTATION_LIMITS.tagMax} characters`);
    if (CONTROL_RE.test(tag)) throw invalid(`${field} entries must not contain control characters`);
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

/** Validates a client-supplied annotations patch. Only keys present in the input appear in the result. */
export function normalizeHostAnnotationsPatch(input: unknown): HostAnnotationsPatch {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Request body must be a JSON object');
  const source = input as Record<string, unknown>;
  const patch: {
    alias?: string | null;
    tags?: ReadonlyArray<string>;
    description?: string;
    agentAccess?: AgentHostAccess;
    defaultWorkdir?: string | null;
    defaultModel?: string | null;
  } = {};

  if (source.alias !== undefined) {
    if (source.alias === null) patch.alias = null;
    else if (typeof source.alias !== 'string') throw invalid('alias must be a string or null');
    else {
      const alias = source.alias.trim();
      if (!alias) patch.alias = null;
      else {
        if (alias.length > ANNOTATION_LIMITS.aliasMax) throw invalid(`alias must be 1..${ANNOTATION_LIMITS.aliasMax} characters`);
        if (!ALIAS_RE.test(alias)) throw invalid('alias may only contain letters, digits, ".", "_" and "-"');
        patch.alias = alias;
      }
    }
  }

  if (source.tags !== undefined) patch.tags = normalizeTags(source.tags, 'tags');

  if (source.description !== undefined) {
    if (typeof source.description !== 'string') throw invalid('description must be a string');
    const description = source.description.replace(/\r\n?/g, '\n').trim();
    if (description.length > ANNOTATION_LIMITS.descriptionMax) {
      throw invalid(`description must be at most ${ANNOTATION_LIMITS.descriptionMax} characters`);
    }
    if (DESCRIPTION_CONTROL_RE.test(description)) throw invalid('description must not contain control characters');
    patch.description = description;
  }

  if (source.agentAccess !== undefined) {
    if (typeof source.agentAccess !== 'string' || !AGENT_HOST_ACCESS_VALUES.includes(source.agentAccess as AgentHostAccess)) {
      throw invalid(`agentAccess must be one of ${AGENT_HOST_ACCESS_VALUES.join(', ')}`);
    }
    patch.agentAccess = source.agentAccess as AgentHostAccess;
  }

  if (source.defaultWorkdir !== undefined) {
    if (source.defaultWorkdir === null) patch.defaultWorkdir = null;
    else if (typeof source.defaultWorkdir !== 'string') throw invalid('defaultWorkdir must be a string or null');
    else {
      const workdir = source.defaultWorkdir.trim();
      if (!workdir) patch.defaultWorkdir = null;
      else {
        if (workdir.length > ANNOTATION_LIMITS.workdirMax) throw invalid(`defaultWorkdir must be 1..${ANNOTATION_LIMITS.workdirMax} characters`);
        if (CONTROL_RE.test(workdir)) throw invalid('defaultWorkdir must not contain control characters');
        if (!ABSOLUTE_PATH_RE.test(workdir)) throw invalid('defaultWorkdir must be an absolute path');
        patch.defaultWorkdir = workdir;
      }
    }
  }

  if (source.defaultModel !== undefined) {
    if (source.defaultModel !== null && typeof source.defaultModel !== 'string') throw invalid('defaultModel must be a string or null');
    const model = source.defaultModel?.trim();
    const slash = model?.indexOf('/') ?? -1;
    if (model && (slash < 1 || slash > 256 || slash === model.length - 1 || model.length - slash - 1 > 256 || /[\s\p{Cc}]/u.test(model))) {
      throw invalid('defaultModel must use providerID/modelID');
    }
    patch.defaultModel = model || null;
  }

  return patch;
}

export function defaultHostAnnotations(hostId: string): HostAnnotations {
  return { tags: [], description: '', agentAccess: hostId === 'self' ? 'full' : 'delegate', updatedAt: 0 };
}

/** Hub-authored values win; the machine's own advertised tags/description only fill empty slots. */
export function mergeHostAnnotations(saved: HostAnnotations | null, machine?: MachineProfile, hostId = ''): HostAnnotations {
  const base = saved ?? defaultHostAnnotations(hostId);
  const tags = base.tags.length ? base.tags : (machine?.selfTags ?? []);
  const description = base.description || machine?.selfDescription || '';
  return { ...base, tags: [...tags], description };
}

const cleanText = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return cleaned ? cleaned.slice(0, max) : undefined;
};

const finiteNumber = (value: unknown, max: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;

/** Machine data from a remote host is untrusted and ends up in prompts, so every field is bounded and cleaned. */
export function sanitizeMachineProfile(value: unknown): MachineProfile | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const os = cleanText(raw.os, 32);
  const arch = cleanText(raw.arch, 32);
  if (!os || !arch) return undefined;
  const kind = MACHINE_KIND_VALUES.includes(raw.kind as MachineKind) ? (raw.kind as MachineKind) : 'unknown';
  const gpus = Array.isArray(raw.gpus)
    ? raw.gpus.slice(0, 16).flatMap((entry): GpuInfo[] => {
        if (!entry || typeof entry !== 'object') return [];
        const name = cleanText((entry as Record<string, unknown>).name, 128);
        if (!name) return [];
        const memoryGB = finiteNumber((entry as Record<string, unknown>).memoryGB, 1_000_000);
        return [{ name, ...(memoryGB !== undefined ? { memoryGB } : {}) }];
      })
    : [];
  const tools = Array.isArray(raw.tools)
    ? raw.tools.slice(0, 32).filter((tool): tool is string => typeof tool === 'string' && /^[\w.+-]{1,48}$/.test(tool))
    : [];
  const selfTags: string[] = [];
  if (Array.isArray(raw.selfTags)) {
    const seen = new Set<string>();
    for (const entry of raw.selfTags.slice(0, ANNOTATION_LIMITS.tagsMax)) {
      const tag = cleanText(entry, ANNOTATION_LIMITS.tagMax);
      if (!tag || seen.has(tag.toLowerCase())) continue;
      seen.add(tag.toLowerCase());
      selfTags.push(tag);
    }
  }
  const selfDescription =
    typeof raw.selfDescription === 'string'
      ? raw.selfDescription.replace(/\r\n?/g, '\n').replace(DESCRIPTION_CONTROL_RE, ' ').trim().slice(0, ANNOTATION_LIMITS.descriptionMax)
      : '';
  return {
    os,
    osVersion: cleanText(raw.osVersion, 128) ?? '',
    arch,
    hostname: cleanText(raw.hostname, 253) ?? '',
    kind,
    cpuCores: Math.round(finiteNumber(raw.cpuCores, 100_000) ?? 0),
    memoryGB: finiteNumber(raw.memoryGB, 1_000_000) ?? 0,
    ...(gpus.length ? { gpus } : {}),
    ...(tools.length ? { tools } : {}),
    ...(selfTags.length ? { selfTags } : {}),
    ...(selfDescription ? { selfDescription } : {}),
    probedAt: finiteNumber(raw.probedAt, Number.MAX_SAFE_INTEGER) ?? 0,
  };
}

export function sanitizeFleetCapabilities(value: unknown): HostFleetCapabilities | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const result: { hostExec?: boolean; hostFiles?: boolean; sessionWait?: boolean } = {};
  if (typeof raw.hostFiles === 'boolean') result.hostFiles = raw.hostFiles;
  if (typeof raw.hostExec === 'boolean') result.hostExec = raw.hostExec;
  if (typeof raw.sessionWait === 'boolean') result.sessionWait = raw.sessionWait;
  return result;
}

const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const escapeAttr = (value: string): string =>
  escapeText(value.replace(/[\x00-\x1f\x7f]/g, ' '))
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const formatGpus = (gpus: ReadonlyArray<GpuInfo>): string => {
  const groups = new Map<string, { count: number; label: string }>();
  for (const gpu of gpus) {
    const name = gpu.name.replace(/^NVIDIA\s+(GeForce\s+)?/i, '');
    const label = gpu.memoryGB ? `${name} (${Math.round(gpu.memoryGB)}GB)` : name;
    const entry = groups.get(label);
    if (entry) entry.count += 1;
    else groups.set(label, { count: 1, label });
  }
  return [...groups.values()].map((entry) => (entry.count > 1 ? `${entry.count}x ${entry.label}` : entry.label)).join(', ');
};

/**
 * Prompt-cache friendly fleet description: no timestamps, connection state or other volatile values.
 * Nodes with `agentAccess === 'off'` are omitted; returns an empty string when nothing is visible.
 */
export function formatFleetContext(snapshot: FleetSnapshot): string {
  const nodes = [snapshot.self, ...snapshot.hosts].filter((node) => node.annotations.agentAccess !== 'off');
  if (!nodes.length) return '';
  const lines = [`<yuri-fleet hub="${escapeAttr(snapshot.self.id)}">`];
  for (const node of nodes) {
    const { annotations, machine } = node;
    const attrs: Array<[string, string]> = [['id', node.id]];
    if (annotations.alias) attrs.push(['alias', annotations.alias]);
    if (node.role === 'hub') attrs.push(['role', 'hub']);
    else attrs.push(['via', node.source]);
    if (machine) {
      attrs.push(['os', `${machine.os}/${machine.arch}`]);
      attrs.push(['kind', machine.kind]);
      if (machine.cpuCores || machine.memoryGB) attrs.push(['hw', `${machine.cpuCores}c/${machine.memoryGB}GB`]);
      if (machine.gpus?.length) attrs.push(['gpus', formatGpus(machine.gpus)]);
    }
    if (annotations.tags.length) attrs.push(['tags', annotations.tags.join(',')]);
    attrs.push(['access', annotations.agentAccess]);
    if (annotations.defaultWorkdir) attrs.push(['default-workdir', annotations.defaultWorkdir]);
    if (annotations.defaultModel) attrs.push(['default-model', annotations.defaultModel]);
    attrs.push(['name', node.name]);
    const description = annotations.description.trim();
    const summary = node.role === 'hub' ? ['Current Hub machine.', description].filter(Boolean).join(' ') : description || node.name;
    lines.push(`  <node ${attrs.map(([key, val]) => `${key}="${escapeAttr(val)}"`).join(' ')}>`);
    lines.push(`    ${escapeText(summary).replace(/\n/g, '\n    ')}`);
    lines.push('  </node>');
  }
  lines.push('</yuri-fleet>');
  return lines.join('\n');
}
