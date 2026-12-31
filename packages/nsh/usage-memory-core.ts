import type { SettingsRequest } from './settings-protocol';

export type MemoryKind = 'memory' | 'matter';
export type MemoryFilter = {
  projectId?: string;
  sid?: string;
  q?: string;
  status?: string;
  agentKey?: string;
  start?: number;
  end?: number;
  offset?: number;
};
export type Source = {
  sid: string;
  catalogSid?: string;
  catalogProjectId?: string;
  invalidated?: boolean;
  messageId?: string;
};
type Evidence = { links?: Source[]; sources?: Source[]; evidenceRefs?: Source[]; sid?: string };
export type Entry = Evidence & {
  entityType: MemoryKind;
  id: string;
  revision: number;
  updatedAt?: number;
  title?: string;
  preview?: string;
  projectId?: string;
  scope?: string;
  status?: string;
  agentKey?: string;
  lockedFields?: string[];
  progress?: string;
  body?: string;
  historyRefs?: { at: number; status?: string }[];
  hasConflicts?: boolean;
};
export type MemoryPage = { items: Entry[]; total: number; projects: string[]; agents: string[]; partial: boolean };
export type GraphEdge = { from: string; to: string; kind: 'session' | 'keyword'; terms: string[]; weight: number };
export type GraphTerm = { text: string; count: number; ids: string[] };
export type MemoryGraphPage = MemoryPage & { edges: GraphEdge[]; terms: GraphTerm[] };

export type ModelRef = { providerID: string; modelID: string };
export type ModelOption = ModelRef & { label: string };
export type ModelConfigResponse = { selected: ModelRef | null; models: ModelOption[] };
export type MemoryPolicy = { enabled: boolean; configured: boolean };

export function parseMemoryPolicy(raw: unknown): MemoryPolicy | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.enabled !== 'boolean') return null;
  return {
    enabled: record.enabled,
    configured: typeof record.configured === 'boolean' ? record.configured : true,
  };
}

export type RunConsumer = 'memory' | 'matter' | 'summary';
export type RunState =
  | 'pending'
  | 'leased'
  | 'committed'
  | 'retry_wait'
  | 'needs_review'
  | 'cancelled'
  | 'superseded';
export type RunStateGroup = 'all' | 'active' | 'done' | 'attention' | 'ended';
export type KnowledgeRun = {
  jobId: string;
  consumer: RunConsumer;
  state: RunState;
  createdAt: number;
  updatedAt: number;
  attempt: number;
  retryCount: number;
  projectId: string;
  sid: string;
  catalogSid?: string;
  stage?: string;
  providerID?: string;
  modelID?: string;
};
export type RunsPage = { items: KnowledgeRun[]; total: number };

const base = '/api/yuri/swarm/automation/knowledge';
export const policyPath = `${base}/policy`;
export async function readMemoryPanelPolicy(send: SettingsRequest) {
  const policy = parseMemoryPolicy(await send(policyPath));
  if (!policy) throw new Error('invalid_policy');
  if (policy.configured || policy.enabled) return { ...policy, showIntro: false };
  // Records can predate the automatic-memory switch. Reading them never opts the account in.
  const page = await send(`${base}/timeline?type=all&limit=1`) as Pick<MemoryPage, 'total' | 'partial'>;
  if (!Number.isInteger(page?.total) || page.total < 0) throw new Error('invalid_page');
  return { ...policy, showIntro: page.total === 0 && !page.partial };
}
export const modelPath = `${base}/model`;
export const statuses = ['open', 'in_progress', 'blocked', 'done', 'archived'] as const;

export function formatMemoryDate(time: number) {
  const d = new Date(time);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

export function formatRunTime(time: number, now = Date.now()) {
  if (!Number.isFinite(time) || time <= 0) return '--:--:--';
  const d = new Date(time);
  const ref = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const sameDay =
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate();
  return sameDay ? clock : `${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${clock}`;
}

export function formatRunDuration(createdAt: number, updatedAt: number): string {
  const ms = Math.max(0, updatedAt - createdAt);
  if (!Number.isFinite(ms) || ms < 50) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function sameModelRef(a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.providerID === b.providerID && a.modelID === b.modelID;
}

export function runStateGroup(state: RunState): Exclude<RunStateGroup, 'all'> {
  if (state === 'pending' || state === 'leased') return 'active';
  if (state === 'committed') return 'done';
  if (state === 'retry_wait' || state === 'needs_review') return 'attention';
  return 'ended';
}

export function filterRuns(
  items: readonly KnowledgeRun[],
  consumer: RunConsumer | 'all',
  stateGroup: RunStateGroup,
): KnowledgeRun[] {
  return items.filter(run => {
    if (consumer !== 'all' && run.consumer !== consumer) return false;
    if (stateGroup !== 'all' && runStateGroup(run.state) !== stateGroup) return false;
    return true;
  });
}

export function memoryPath(tab: MemoryKind, f: MemoryFilter) {
  const { sid, projectId, q, status, agentKey, start, end, offset } = f;
  const query = { type: tab, sid, projectId, q, status, agentKey, start, end, offset, limit: 12 };
  return (
    `${base}/timeline?` +
    Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&')
  );
}

export function graphPath(f: MemoryFilter, type: MemoryKind = 'memory', limit = 600) {
  const { sid, projectId, q, status, agentKey, start, end, offset } = f;
  const clampedLimit = Math.min(600, Math.max(1, Math.floor(limit)));
  const query = { type, sid, projectId, q, status, agentKey, start, end, offset, limit: clampedLimit };
  return (
    `${base}/graph?` +
    Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&')
  );
}

export function runsPath(limit = 50, offset = 0) {
  const clampedLimit = Math.min(100, Math.max(1, Math.floor(limit)));
  const clampedOffset = Math.max(0, Math.floor(offset));
  return `${base}/runs?limit=${clampedLimit}&offset=${clampedOffset}`;
}

export function sourceLinks(entry: Evidence): Source[] {
  const refs = entry.links ?? entry.sources ?? entry.evidenceRefs ?? [];
  const result = new Map<string, Source>();
  for (const ref of refs) if (!ref.invalidated && ref.sid) result.set(ref.catalogSid || ref.sid, ref);
  if (!result.size && entry.sid) result.set(entry.sid, { sid: entry.sid });
  return [...result.values()];
}

export function detailPath(entry: Entry) {
  return `${base}/${entry.entityType}/${encodeURIComponent(entry.id)}`;
}

export function operationId() {
  return `timeline-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function updateEntry(
  send: SettingsRequest,
  entry: Entry,
  patch: Record<string, unknown>,
  action?: 'forget' | 'restore',
) {
  const operation = operationId();
  const result = (await send(
    action ? `${detailPath(entry)}/${action}` : `${base}/mutate`,
    'POST',
    action
      ? {
          operationId: operation,
          ...(action === 'restore'
            ? { expectedForgottenRevision: entry.revision, body: patch.body }
            : { expectedRevision: entry.revision }),
        }
      : {
          entityType: entry.entityType,
          id: entry.id,
          operationId: operation,
          expectedRevision: entry.revision,
          origin: 'human',
          patch,
        },
  )) as Record<string, unknown>;
  if (
    action === 'restore'
      ? !result.ok
      : action === 'forget'
        ? !result.localPurged
        : !result.applied || result.conflicted || result.rejectedReason
  ) {
    throw new Error('not_applied');
  }
}
