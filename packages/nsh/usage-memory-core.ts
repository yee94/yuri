import type { SettingsRequest } from './settings-protocol';

export type MemoryKind = 'all' | 'matter' | 'memory' | 'summary';
export type MemoryFilter = { projectId?: string; sid?: string; q?: string; status?: string; agentKey?: string; start?: number; end?: number; offset?: number };
export type Source = { sid: string; catalogSid?: string; catalogProjectId?: string; invalidated?: boolean; messageId?: string };
type Evidence = { links?: Source[]; sources?: Source[]; evidenceRefs?: Source[]; sid?: string };
export type Entry = Evidence & {
  entityType: Exclude<MemoryKind, 'all'>; id: string; revision: number; updatedAt?: number;
  title?: string; preview?: string; projectId?: string; scope?: string; status?: string; agentKey?: string;
  lockedFields?: string[]; progress?: string; body?: string; remaining?: string[]; conclusions?: string[];
  historyRefs?: { at: number; status?: string }[]; hasConflicts?: boolean;
};
export type MemoryPage = { items: Entry[]; total: number; projects: string[]; agents: string[]; partial: boolean };
const base = '/api/yuri/swarm/automation/knowledge';
export const policyPath = `${base}/policy`;
export const statuses = ['open', 'in_progress', 'blocked', 'done', 'archived'] as const;
export const ranges = ['day', 'week', 'month', 'quarter'] as const;
export type Period = typeof ranges[number];
export function period(unit: Period, date = new Date(), shift = 0) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  if (unit === 'quarter') {
    const startMonth = Math.floor(d.getMonth() / 3) * 3 + shift * 3;
    d.setFullYear(d.getFullYear(), startMonth, 1);
  } else if (unit === 'month') {
    d.setMonth(d.getMonth() + shift, 1);
  } else {
    d.setDate(d.getDate() + (unit === 'week' ? shift * 7 - (d.getDay() + 6) % 7 : shift));
  }
  const start = d.getTime();
  if (unit === 'quarter') d.setMonth(d.getMonth() + 3);
  else if (unit === 'month') d.setMonth(d.getMonth() + 1);
  else d.setDate(d.getDate() + (unit === 'week' ? 7 : 1));
  return { start, end: d.getTime() };
}

export function formatMemoryDate(time: number) {
  const d = new Date(time);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}

export function formatPeriodLabel(unit: Period, range: { start: number; end: number }) {
  const startDate = new Date(range.start);
  const endDate = new Date(range.end - 1);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (unit === 'day') return formatMemoryDate(range.start);
  if (unit === 'month') return `${startDate.getFullYear()}.${pad(startDate.getMonth() + 1)}`;
  if (unit === 'quarter') {
    const q = Math.floor(startDate.getMonth() / 3) + 1;
    return `${startDate.getFullYear()} Q${q} · ${pad(startDate.getMonth() + 1)}.${pad(startDate.getDate())} – ${pad(endDate.getMonth() + 1)}.${pad(endDate.getDate())}`;
  }
  return `${formatMemoryDate(range.start)} – ${formatMemoryDate(range.end - 1)}`;
}

export function memoryPath(tab: MemoryKind, f: MemoryFilter) {
  const { sid, projectId, q, status, agentKey, start, end, offset } = f;
  const query = { type: tab, sid, projectId, q, status, agentKey, start, end, offset, limit: 12 };
  return `${base}/timeline?` + Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== '').map(([k,v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
}

export function sourceLinks(entry: Evidence): Source[] {
  const refs = entry.links ?? entry.sources ?? entry.evidenceRefs ?? [];
  const result = new Map<string, Source>();
  for (const ref of refs) if (!ref.invalidated && ref.sid) result.set(ref.catalogSid || ref.sid, ref);
  if (!result.size && entry.sid) result.set(entry.sid, { sid: entry.sid });
  return [...result.values()];
}

export function detailPath(entry: Entry) { return `${base}/${entry.entityType}/${encodeURIComponent(entry.id)}`; }
export function operationId() { return `timeline-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
export async function updateEntry(send: SettingsRequest, entry: Entry, patch: Record<string, unknown>, action?: 'forget' | 'restore') {
  const operation = operationId();
  const result = await send(action ? `${detailPath(entry)}/${action}` : `${base}/mutate`, 'POST', action
    ? { operationId: operation, ...(action === 'restore' ? { expectedForgottenRevision: entry.revision, body: patch.body } : { expectedRevision: entry.revision }) }
    : { entityType: entry.entityType, id: entry.id, operationId: operation, expectedRevision: entry.revision, origin: 'human', patch }) as Record<string, unknown>;
  if (action === 'restore' ? !result.ok : action === 'forget' ? !result.localPurged : !result.applied || result.conflicted || result.rejectedReason) throw new Error('not_applied');
}

type DigestPage = { items: Pick<Entry, 'id' | 'preview' | 'remaining'>[]; total: number; partial: boolean };
export async function reportText(send: SettingsRequest, filter: MemoryFilter, first: DigestPage, title: string, next: string) {
  const seen = new Set<string>(), done = new Set<string>(), todo = new Set<string>();
  let page = first;
  for (;;) {
    if (page.partial || !page.items.length || page.total !== first.total) throw new Error('incomplete');
    for (const item of page.items) {
      if (seen.has(item.id)) throw new Error('changed');
      seen.add(item.id);
      for (const line of item.preview?.split('\n') ?? []) if (line.trim()) done.add(line.trim());
      for (const line of item.remaining ?? []) if (line.trim()) todo.add(line.trim());
    }
    if (seen.size >= first.total) break;
    page = await send(memoryPath('summary', { ...filter, offset: seen.size })) as DigestPage;
  }
  const bullets = (lines: Set<string>) => [...lines].map(s => `- ${s}`).join('\n');
  return [title, bullets(done), todo.size ? `${next}\n${bullets(todo)}` : ''].filter(Boolean).join('\n\n');
}
