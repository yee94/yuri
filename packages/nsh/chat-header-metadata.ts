import { scanContextTokenBaseline } from '../ui/src/sync/context-token-baseline';
import { record, text, unwrap, type ChatTarget, type Row } from './model';

export type ChatHeaderMetadata = { loading: boolean; errors: string[]; title?: string; branch?: string; repository?: boolean; dirty?: boolean; changedFiles?: number; model?: string; tokens?: number; limit?: number; pending?: boolean; contextStale?: boolean };
export const chatHeaderContextRatio = ({ tokens, limit, pending, contextStale }: ChatHeaderMetadata) => tokens !== undefined && limit !== undefined && !pending && !contextStale ? tokens / limit : undefined;

/** A bounded newest-first projection page, never session.tokens (which is cumulative). */
export function headerContextBaseline(payload: unknown) {
  const body = record(payload);
  if (!Array.isArray(body.data)) throw new Error('Invalid session projection');
  const rows = body.data.map(record).reverse(), parts = new Map<string, Row[]>();
  const messages = rows.map(r => { const id = text(r.id); parts.set(id, Array.isArray(r.content) ? r.content.map(record) : []); return { id, role: text(r.role) || text(r.type), type: text(r.type), clientRole: text(r.clientRole), status: text(r.status), ...(r.tokens && typeof r.tokens === 'object' ? { tokens: record(r.tokens) } : {}) }; });
  return { baseline: scanContextTokenBaseline(messages, id => parts.get(id)), rows };
}

/** One parse per Host/page catalog fetch, at most 8192 numeric entries; renders only do exact lookups. */
export function headerCatalogLimits(payload: unknown): Map<string, number> {
  const root = record(payload);
  if (root.schemaVersion !== 1 || root.ok === false || !Array.isArray(root.providers)) throw new Error('Invalid model catalog');
  const limits = new Map<string, number>();
  for (const raw of root.providers.slice(0, 200)) {
    const p = record(raw), pid = text(p.id); if (!pid) continue;
    for (const [key, rawModel] of Object.entries(record(p.models)).slice(0, 500)) {
      const m = record(rawModel), mid = text(m.id) || key, v = record(m.limit).context;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) limits.set(JSON.stringify([pid, mid]), v);
      if (limits.size >= 8192) return limits;
    }
  }
  return limits;
}

function latestUserModel(rows: Row[], session: Row): Row {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]; if (r.type !== 'user') continue;
    const m = record(r.model ?? record(r.metadata).model), providerID = text(m.providerID) || text(r.providerID), id = text(m.id) || text(m.modelID) || text(r.modelID);
    if (id && providerID) return { id, providerID };
  }
  return record(session.model);
}

export function createChatHeaderMetadata(options: { target: ChatTarget; current: () => boolean; read: (path: string) => Promise<unknown>; messagePage?: () => { data: Row[] } | undefined; changed: (value: ChatHeaderMetadata) => void; now?: () => number }) {
  const target = { ...options.target };
  let alive = true, revision = 0, snapshot: ChatHeaderMetadata = { loading: false, errors: [] }, flight: Promise<void> | undefined, catalog: { limits: Map<string, number>; expires: number } | undefined;
  const current = (s: number) => alive && s === revision && options.current(), publish = (v: ChatHeaderMetadata) => { snapshot = v; options.changed(v); };
  const readCatalog = async (serial: number) => {
    const now = options.now?.() ?? Date.now();
    if (catalog && catalog.expires > now) return catalog.limits;
    const limits = headerCatalogLimits(await options.read(`/api/config/catalog/providers?directory=${encodeURIComponent(target.directory)}`));
    if (current(serial)) catalog = { limits, expires: now + 60_000 };
    return limits;
  };
  async function refresh(force = false) {
    if (flight || !alive || !options.current() || target.kind !== 'session') return flight;
    if (force) catalog = undefined;
    const serial = ++revision, dir = encodeURIComponent(target.directory), path = `/api/session/${encodeURIComponent(target.id)}`;
    publish({ ...snapshot, loading: true, errors: [] });
    const work = (async () => {
      const results = await Promise.allSettled([options.read(`${path}?directory=${dir}`), options.messagePage ? Promise.resolve(undefined) : options.read(`${path}/message?directory=${dir}&limit=20&order=desc`), readCatalog(serial), options.read(`/api/git/status?directory=${dir}&mode=light`)]);
      if (!current(serial)) return;
      const next: ChatHeaderMetadata = { ...snapshot, loading: false, errors: [] };
      const pick = (i: number) => { const r = results[i]; if (r.status === 'rejected') { next.errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason)); return undefined; } return r.value; };
      const sessionVal = pick(0), pageVal = options.messagePage ? options.messagePage() : pick(1), modelVal = pick(2), gitVal = pick(3);
      const session = sessionVal === undefined ? undefined : record(unwrap(sessionVal));
      next.contextStale = sessionVal === undefined || pageVal === undefined || modelVal === undefined;
      if (session && session.id !== target.id) { next.contextStale = true; next.errors.push('Invalid session metadata'); publish(next); return; }
      if (session) next.title = text(session.title) || target.title;
      if (gitVal !== undefined) { const git = record(gitVal), files = Array.isArray(git.files) ? git.files : undefined; next.branch = text(git.current) || undefined; next.repository = git.isGitRepository !== false; next.dirty = !!files?.length; next.changedFiles = files?.length; }
      if (pageVal !== undefined && session) {
        try {
          const { baseline, rows } = headerContextBaseline(pageVal), ref = latestUserModel(rows, session);
          next.model = text(ref.id) || text(ref.modelID) || undefined;
          next.limit = modelVal instanceof Map ? modelVal.get(JSON.stringify([ref.providerID, ref.id ?? ref.modelID])) : undefined;
          next.pending = baseline !== null && 'compacted' in baseline;
          next.tokens = baseline && !('compacted' in baseline) ? baseline.totalTokens : undefined;
        } catch (c) { next.contextStale = true; next.errors.push(c instanceof Error ? c.message : String(c)); }
      }
      publish(next);
    })();
    flight = work;
    try { await work; } finally { if (flight === work) flight = undefined; }
  }
  return { refresh, cancel: () => { revision++; flight = undefined; }, dispose: () => { alive = false; revision++; flight = undefined; catalog = undefined; snapshot = { loading: false, errors: [] }; } };
}
