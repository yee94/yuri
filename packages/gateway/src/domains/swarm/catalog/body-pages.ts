import { createHash } from 'node:crypto';
import { isRecord as record } from '../../../core/values.ts';
import { isSettled } from '../../sessions/message-projection.ts';
import type { Network, Offer, Replica } from '../contracts.ts';
import { filterOffers } from './policy.ts';
import type { CatalogStore } from './store.ts';
import type { CatalogReplicaSync, CatalogSessionRow, InstanceRef, LocalSessionSource } from './types.ts';

type Message = { id: string; role: 'assistant' | 'user'; text: string };
type Page = { sid: string; writerEpoch: number; seal: string; before: string; next: string | null; page: Message[] };
type Gap = { epoch: number; seal: string; before: string; tried: Map<string, string>; sources: Set<string> };
const BASE_PREFIX = 'body-base:';
const NON_FINAL_FINISHES = new Set(['tool-calls', 'error', 'content-filter', 'unknown']);
const RUNNING_TOOL_STATES = new Set(['pending', 'running', 'queued', 'in_progress']);
const anchor = (message: Message) => createHash('sha256').update(JSON.stringify(message)).digest('base64url');

function hasPendingTool(item: Record<string, unknown>): boolean {
  const parts = Array.isArray(item.parts) ? item.parts : Array.isArray(item.content) ? item.content : null;
  if (!parts) return false;
  for (const part of parts) {
    if (!record(part) || part.type !== 'tool') continue;
    const state = record(part.state) ? part.state : null;
    const status = typeof state?.status === 'string' ? state.status.trim().toLowerCase() : '';
    if (status && RUNNING_TOOL_STATES.has(status)) return true;
  }
  return false;
}

function isCompletedTurnAssistant(item: unknown): string | null {
  if (!record(item)) return null;
  const info = record(item.info) ? item.info : item;
  if (info.role !== 'assistant' || info.clientRole === 'system' || info.clientRole === 'compaction') return null;
  if (typeof info.id !== 'string' || !info.id || !isSettled(info) || info.error) return null;
  const finish = typeof info.finish === 'string'
    ? info.finish.trim()
    : typeof info.rawFinish === 'string'
      ? info.rawFinish.trim()
      : '';
  if (finish && NON_FINAL_FINISHES.has(finish)) return null;
  if (hasPendingTool(item)) return null;
  return info.id;
}

// This projection is also the wire allowlist. No tool results, files, reasoning or runtime metadata.
function messages(raw: unknown, fromWriter: boolean, requireAssistantTail = true): Message[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const result: Message[] = [];
  for (const item of raw) {
    if (!record(item)) return null;
    const info = record(item.info) ? item.info : item;
    const { id, role } = info;
    if (role !== 'user' && role !== 'assistant' || info.clientRole === 'system') continue;
    if (typeof id !== 'string' || !id || (fromWriter && !isSettled(info))) return null;
    const text = Array.isArray(item.parts) ? item.parts.filter(record)
      .filter(p => p.type === 'text' && !p.synthetic && typeof p.text === 'string').map(p => p.text).join('') : item.text;
    if (typeof text !== 'string') return null;
    result.push({ id, role, text });
  }
  return result.length > 0 && (!requireAssistantTail || result.at(-1)?.role === 'assistant') ? result : null;
}

function findLatestSettledSeal(raw: readonly unknown[], currentSeal?: string): string | null {
  const prevIdx = currentSeal
    ? raw.findIndex(item => record(item) && (record(item.info) ? item.info.id : item.id) === currentSeal)
    : -1;
  for (let i = raw.length - 1; i >= 0; i--) {
    if (prevIdx >= 0 && i <= prevIdx) return null;
    const id = isCompletedTurnAssistant(raw[i]);
    if (!id) continue;
    if (messages(raw.slice(0, i + 1), true, true)) return id;
  }
  return null;
}

function digest(page: Page) {
  return createHash('sha256').update(JSON.stringify([page.sid, page.writerEpoch, page.seal, page.before, page.next, page.page])).digest('hex');
}

// Compare the previous sealed message including its text. A changed message with the same ID cannot splice a chain.
export function trimSealedPage<T extends Page>(data: T, after?: string) {
  const index = after ? data.page.findIndex(m => m.role === 'assistant' && anchor(m) === after) : -1;
  const result = index < 0 ? data : { ...data, page: data.page.slice(index + 1), next: BASE_PREFIX + after };
  return { ...result, digest: digest(result) };
}

export function sealedWriterPage(session: CatalogSessionRow, before: string, raw: readonly unknown[], next: string | null, after?: string) {
  if (!session.lastSettledTurn || next === before) return null;
  const boundary = before ? raw.length - 1 : raw.findIndex(item => record(item) &&
    (record(item.info) ? item.info.id : item.id) === session.lastSettledTurn);
  // An exact turn boundary can leave a final cursor whose authoritative page is empty.
  const emptyEnd = before && !raw.length && next === null;
  if (boundary < 0 && !emptyEnd) return null;
  const page = emptyEnd ? [] : messages(raw.slice(0, boundary + 1), true, !before);
  if (!page || (!before && page.at(-1)?.id !== session.lastSettledTurn)) return null;
  const data = { sid: session.sid, writerEpoch: session.writer.epoch, seal: session.lastSettledTurn, before, next, page };
  return trimSealedPage(data, after);
}

export function createBodyPages(store: CatalogStore, network: Network, self: InstanceRef, now: () => number,
  replica: Replica, sync: CatalogReplicaSync | null, canCopy: (session: CatalogSessionRow) => Promise<boolean>,
  source: LocalSessionSource | undefined, publish: (session: CatalogSessionRow) => Promise<void>,
  onAvailable: (session: CatalogSessionRow) => void) {
  const { db, spaceId } = store;
  const controller = new AbortController();
  const { signal } = controller;
  const flights = new Map<string, Promise<void>>();
  const pending = new Set<string>();
  const active = new Set<string>();
  const busy = new Map<string, string>();
  const queues = new Map<string, Set<string>>();
  const hintScope = `catalog:${spaceId}:body`;
  const ref = (value: string) => createHash('sha256').update(value).digest('base64url');
  const hintKey = (sid: string, instance: string) => `${ref(instance)}/${sid}`;
  const waiting = new Map<string, Gap>();
  const bySource = new Map<string, Set<string>>();
  const online = new Map<string, string>();
  const ownRef = ref(network.self.instanceId);
  // Interest is local to this process. A durable page is not a permanent subscription.
  const recent = new Map<string, { epoch: number; until: number }>();
  const previews = new Map<string, { page: Page; until: number; policy: number }>();
  const watching = new Map<string, { epoch: number; count: number }>();
  function watch(session: CatalogSessionRow, request: AbortSignal) {
    if (request.aborted || signal.aborted) return;
    const { sid, writer: { epoch } } = session;
    const current = watching.get(sid);
    const entry = current?.epoch === epoch ? current : { epoch, count: 0 };
    entry.count++;
    watching.set(sid, entry);
    request.addEventListener('abort', () => {
      if (--entry.count || watching.get(sid) !== entry) return;
      watching.delete(sid);
      visit(session);
    }, { once: true });
    void promote(session, request).catch(() => {});
  }
  function visit(session: CatalogSessionRow) {
    recent.delete(session.sid);
    recent.set(session.sid, { epoch: session.writer.epoch, until: now() + 5 * 60_000 });
    if (recent.size > 24) {
      const oldest = recent.keys().next().value!;
      recent.delete(oldest);
      if (!watching.has(oldest)) forget(oldest);
    }
  }

  function following(session: CatalogSessionRow) {
    if (watching.get(session.sid)?.epoch === session.writer.epoch) return true;
    const entry = recent.get(session.sid);
    if (entry && entry.epoch === session.writer.epoch && entry.until > now()) return true;
    recent.delete(session.sid);
    forget(session.sid);
    return false;
  }

  function follow(work: Gap, sid: string, key: string) {
    work.sources.add(key);
    let ids = bySource.get(key);
    if (!ids) bySource.set(key, ids = new Set());
    ids.add(sid);
  }

  function forget(sid: string) {
    const work = waiting.get(sid);
    if (!work) return;
    for (const key of work.sources) {
      const ids = bySource.get(key);
      ids?.delete(sid);
      if (!ids?.size) bySource.delete(key);
    }
    waiting.delete(sid);
  }

  function sources() {
    const at = now();
    return network.list('session').filter(o => o.instanceId !== network.self.instanceId && o.metadata.spaceId === spaceId &&
      o.metadata.bodyReplica === 1 && o.expiresAt > at);
  }

  // One current hint per source and session. A hint never authorizes a read or advances durable coverage.
  function evidence(key: string, work: Gap) {
    for (const raw of replica.get(hintScope, key)) {
      if (!raw) continue;
      try {
        const value: unknown = JSON.parse(raw);
        if (record(value) && value.epoch === work.epoch && value.seal === work.seal &&
            (value.complete === true || !work.before || value.through === ref(work.before))) return raw;
      } catch { /* Ignore malformed peer hints. */ }
    }
    return undefined;
  }

  // Historical list responses and OpenCode execution.succeeded events may omit the last assistant ID.
  // Inspect only the bounded tail off the admission path, persisting check state so repaired sessions do not rescan.
  async function discoverSeal(session: CatalogSessionRow) {
    if (!source?.loadTranscriptPage) return;
    const check = store.getSealCheck(session.sid);
    const needsRepair = Boolean(source.listSessionsPage && (!check || check.writerEpoch !== session.writer.epoch));
    if (!check?.sealDirty && !needsRepair) return;
    const dirtySeq = check?.dirtySeq ?? 0;
    const map = store.getSourceMapBySid(session.sid);
    if (!map || !(await canCopy(session)) || signal.aborted) return;
    const result = await source.loadTranscriptPage({ nativeSessionId: map.nativeSessionId, runtimeId: map.runtimeId, limit: 2, signal });
    if (signal.aborted || sync?.paused || !(await canCopy(session)) || signal.aborted) return;
    const seal = findLatestSettledSeal(result.messages, session.lastSettledTurn);
    const outcome = store.adoptTurnSeal(session, seal, dirtySeq);
    if (outcome.session) await publish(outcome.session);
    if (outcome.retry && !signal.aborted) pending.add(session.sid);
  }

  function gap(session: CatalogSessionRow) {
    return db.prepare(`SELECT missing_before FROM catalog_body_page WHERE space_id=? AND sid=? AND writer_epoch=? AND seal=? AND before_key=''`)
      .get<{ missing_before: string | null }>(spaceId, session.sid, session.writer.epoch, session.lastSettledTurn!)?.missing_before;
  }

  function read(session: CatalogSessionRow, before: string, previous = false) {
    if (!session.hasReplica || store.getPolicyState().revokedDevices.has(session.writer.deviceId)) return null;
    const lookup = (cursor: string, base?: string) => db.prepare(`SELECT p.messages, p.seal, p.next_key, p.revision, p.digest, h.missing_before
      FROM catalog_body_page p JOIN catalog_body_page h USING (space_id, sid, writer_epoch, seal)
      WHERE p.space_id=? AND p.sid=? AND p.writer_epoch=? AND p.before_key=? AND h.before_key=''
      ${base ? 'AND p.seal=?' : previous ? 'AND p.seal<>?' : ''}
      ORDER BY p.revision DESC, p.rowid DESC LIMIT 1`)
      .get<{ messages: string; seal: string; next_key: string | null; revision: number; digest: string; missing_before: string | null }>(
        spaceId, session.sid, session.writer.epoch, cursor, ...(base ? [base] : previous ? [session.lastSettledTurn] : []));
    const link = before && db.prepare(`SELECT base_seal FROM catalog_body_link
      WHERE space_id=? AND sid=? AND writer_epoch=? AND cursor=? ORDER BY rowid DESC LIMIT 1`)
      .get<{ base_seal: string }>(spaceId, session.sid, session.writer.epoch, before);
    const storedBefore = link ? '' : before;
    const row = lookup(storedBefore, link ? link.base_seal : undefined);
    if (!row) return null;
    let page: Message[] | null;
    try {
      page = storedBefore && row.next_key === null && row.messages === '[]' ? [] : messages(JSON.parse(row.messages), false, !storedBefore);
    } catch { return null; }
    if (!page) return null;
    const stored = { sid: session.sid, writerEpoch: session.writer.epoch, seal: row.seal, before: storedBefore, next: row.next_key, page };
    if (digest(stored) !== row.digest) return null;
    const currentGap = before && session.lastSettledTurn ? gap(session) : undefined;
    const data = currentGap !== undefined ? { ...stored, before, seal: session.lastSettledTurn! } : { ...stored, before };
    const missingBefore = currentGap === undefined ? row.missing_before : currentGap;
    const complete = missingBefore === null && session.lastSettledTurn === data.seal;
    return { ...data, digest: digest(data), contentRevision: row.revision, eventCut: null, readOnly: true, executionAvailable: false,
      bodyCoverage: { writerEpoch: data.writerEpoch, coveredThroughTurn: data.seal, targetTurn: session.lastSettledTurn,
        complete, waiting: !complete, missingBefore } };
  }

  // Only the exact outstanding cursor can extend the durable chain. Advance its head in the same transaction.
  function commit(session: CatalogSessionRow, page: Page, source: string, base: ReturnType<typeof read>) {
    const first = db.transaction(() => {
      const missing = gap(session);
      if (missing === null || (missing ?? '') !== page.before) return false;
      if (page.next !== null && db.prepare(`SELECT 1 FROM catalog_body_page WHERE space_id=? AND sid=? AND writer_epoch=? AND seal=? AND before_key=?`)
        .get(spaceId, page.sid, page.writerEpoch, page.seal, page.next)) return false;
      // If the old seal is exactly on a page boundary, the cursor itself aliases the old head.
      if (base) db.prepare(`INSERT INTO catalog_body_link(space_id,sid,writer_epoch,seal,cursor,base_seal) VALUES (?,?,?,?,?,?)`)
        .run(spaceId, page.sid, page.writerEpoch, page.seal, page.page.length ? page.next : page.before, base.seal);
      if (page.page.length || !base) db.prepare(`INSERT INTO catalog_body_page(space_id,sid,writer_epoch,seal,before_key,next_key,revision,digest,messages,source_device)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(spaceId, page.sid, page.writerEpoch, page.seal, page.before, page.next,
          session.contentRevision, digest(page), JSON.stringify(page.page), source);
      db.prepare(`UPDATE catalog_body_page SET missing_before=? WHERE space_id=? AND sid=? AND writer_epoch=? AND seal=? AND before_key=''`)
        .run(base ? base.bodyCoverage.missingBefore : page.next, spaceId, page.sid, page.writerEpoch, page.seal);
      if (!page.next && !hasBase(session)) db.prepare(`DELETE FROM catalog_body_page WHERE space_id=? AND sid=? AND (writer_epoch<>? OR seal<>?)`)
        .run(spaceId, page.sid, page.writerEpoch, page.seal);
      if (!session.hasReplica) store.bumpCatalogRevision();
      return !session.hasReplica;
    });
    if (first) onAvailable(session);
  }

  function hasBase(session: CatalogSessionRow) {
    return db.prepare('SELECT 1 FROM catalog_body_link WHERE space_id=? AND sid=? AND writer_epoch=? AND seal=?')
      .get(spaceId, session.sid, session.writer.epoch, session.lastSettledTurn!);
  }

  async function save(session: CatalogSessionRow, page: Page, device: string, base: ReturnType<typeof read>) {
    commit(session, page, device, base);
    const remaining = base ? base.bodyCoverage.missingBefore : page.next;
    if (gap(session) !== remaining) return;
    forget(session.sid);
    const hint = { epoch: page.writerEpoch, seal: page.seal, through: ref(page.before), complete: remaining === null };
    await replica.write(hintScope, [{ key: hintKey(session.sid, network.self.instanceId), value: JSON.stringify(hint) }]);
  }

  async function promote(session: CatalogSessionRow, requestSignal: AbortSignal) {
    const preview = previews.get(session.sid);
    if (!preview) return;
    previews.delete(session.sid);
    if (preview.until <= now() || preview.policy !== store.getPolicyState().policyRevision ||
        preview.page.seal !== session.lastSettledTurn || preview.page.writerEpoch !== session.writer.epoch) return;
    await retainPage(session, preview.page, requestSignal);
  }

  async function retain(session: CatalogSessionRow, before: string, data: Record<string, unknown>, requestSignal: AbortSignal, prefetch = false) {
    if (!session.lastSettledTurn || data.replicaSeal !== session.lastSettledTurn || data.sid !== session.sid ||
        data.writerEpoch !== session.writer.epoch || data.readOnly !== false || !Array.isArray(data.page) ||
        (data.next !== null && typeof data.next !== 'string')) return;
    if (data.unchanged) return promote(session, requestSignal);
    const missing = gap(session);
    if (missing === null || (missing ?? '') !== before) return;
    const page = sealedWriterPage(session, before, data.page, data.next);
    if (!page) return;
    previews.delete(session.sid);
    if (prefetch) {
      if (page.page.reduce((size, m) => size + m.text.length + m.id.length + 64, 0) > 256 * 1024) return;
      if (previews.size >= 2) previews.delete(previews.keys().next().value!);
      previews.set(session.sid, { page, until: now() + 12_000, policy: store.getPolicyState().policyRevision });
      return;
    }
    await retainPage(session, page, requestSignal);
  }

  async function retainPage(session: CatalogSessionRow, page: Page, requestSignal: AbortSignal) {
    if (!(await canCopy(session)) || requestSignal.aborted || signal.aborted || sync?.paused) return;
    const current = store.getSession(session.sid);
    if (current?.writer.epoch !== page.writerEpoch || current.lastSettledTurn !== page.seal ||
        store.getPolicyState().revokedDevices.has(current.writer.deviceId)) return;
    // Commit the page synchronously. Publishing a discovery hint must not delay the foreground response.
    void save(current, page, session.writer.deviceId, null).catch(() => {});
  }

  async function copy(session: CatalogSessionRow, before: string, interactive: boolean) {
    const { sid, writer, lastSettledTurn: seal } = session;
    if (!seal || signal.aborted || sync?.paused || !(await canCopy(session)) || signal.aborted) return;
    const state = store.getPolicyState();
    if (state.revokedDevices.has(writer.deviceId)) return;
    const previous = waiting.get(sid);
    const work: Gap = previous?.epoch === writer.epoch && previous.seal === seal && previous.before === before ? previous
      : { epoch: writer.epoch, seal, before, tried: new Map(), sources: new Set() };
    if (work !== previous) {
      forget(sid);
      waiting.set(sid, work);
      follow(work, sid, ref(writer.gatewayId));
      // Restore only this gap's known replicas. Folio still owns their epoch and coverage evidence.
      for (const row of db.prepare('SELECT source_ref FROM catalog_body_source WHERE space_id=? AND sid=?')
        .all<{ source_ref: string }>(spaceId, sid)) follow(work, sid, row.source_ref);
    }
    const offers = filterOffers({ offers: sources(), spaceId, now: now(), excludeDeviceIds: state.revokedDevices });
    const owner = (o: Offer) => o.deviceId === writer.deviceId && o.metadata.gatewayId === writer.gatewayId;
    const candidates: { offer: Offer; version: string }[] = [];
    const fallback: typeof candidates = [];
    for (const offer of offers) {
      const proof = owner(offer) ? 'writer' : evidence(hintKey(sid, offer.instanceId), work);
      if (proof) follow(work, sid, ref(offer.instanceId));
      if (!interactive && !proof) continue;
      const version = `${offer.id}\0${proof ?? ''}`;
      if (!interactive && work.tried.get(offer.instanceId) === version) continue;
      (proof ? candidates : fallback).push({ offer, version });
    }
    if (!candidates.length && !fallback.length) return;
    const base = hasBase(session) ? null : read(session, '', true);
    const last = base?.page.at(-1);
    const after = last ? anchor(last) : undefined;
    if (candidates.length > 1) {
      const costs = new Map<string, number>();
      try {
        const estimates = network.estimate?.(candidates.map(c => c.offer), { goal: 'bulk', direction: 'receive' });
        for (const sample of estimates ?? []) {
          const { setupMs, rttMs, queueMs, goodputBps } = sample;
          const latency = [setupMs, rttMs, queueMs].filter((n): n is number => n !== undefined && Number.isFinite(n) && n >= 0);
          // Nominal transfer time of a 64 KiB page. Unknown metrics do not disqualify a peer.
          const transfer = goodputBps && goodputBps > 0 ? 65536 * 8000 / goodputBps : 0;
          if (latency.length || transfer) costs.set(sample.instanceId, latency.reduce((sum, n) => sum + n, transfer));
        }
      } catch { /* Older transports may not have estimates. */ }
      candidates.sort((a, b) => (costs.get(a.offer.instanceId) ?? Infinity) - (costs.get(b.offer.instanceId) ?? Infinity) ||
        Number(owner(b.offer)) - Number(owner(a.offer)));
    }
    let deferred: string | undefined;
    for (const { offer, version } of [...candidates, ...fallback]) {
      if (signal.aborted || sync?.paused || store.getPolicyState().policyRevision !== state.policyRevision) return;
      const blocked = busy.get(offer.instanceId);
      if (!interactive && blocked && blocked !== sid) { deferred ??= offer.instanceId; continue; }
      if (!interactive) busy.set(offer.instanceId, sid);
      work.tried.set(offer.instanceId, version);
      let raw: unknown;
      try {
        const response = await network.request([offer], new Request('http://yuri.internal/open', { method: 'POST', signal,
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid, before: before || undefined, seal,
            after: offer.metadata.bodyHints === 1 ? after : undefined, writerEpoch: writer.epoch, sealedOnly: true }) }));
        if (response.status === 401 || response.status === 403) return;
        if (!response.ok) continue;
        raw = await response.json();
      } catch { continue; } finally {
        if (!interactive) release(offer.instanceId);
      }
      if (!record(raw) || !record(raw.data)) continue;
      const data = raw.data;
      if (data.sid !== sid || data.writerEpoch !== writer.epoch || data.seal !== seal || data.before !== before ||
          (data.next !== null && (typeof data.next !== 'string' || !data.next || data.next === before))) continue;
      const linked = base && offer.metadata.bodyHints === 1 && data.next === BASE_PREFIX + after ? base : null;
      const page = (linked || data.next === null) && before && Array.isArray(data.page) && !data.page.length ? [] : messages(data.page, false, !before);
      if (!page || (!before && page.at(-1)?.id !== seal)) continue;
      const value = { sid, writerEpoch: writer.epoch, seal, before, next: data.next, page };
      if (digest(value) !== data.digest) continue;
      if (signal.aborted || !(await canCopy(session)) || signal.aborted || sync?.paused) return;
      const current = store.getSession(sid);
      if (store.getPolicyState().policyRevision !== state.policyRevision || current?.writer.epoch !== writer.epoch || current.lastSettledTurn !== seal) return;
      await save(current, value, offer.deviceId, linked);
      return;
    }
    if (deferred && !signal.aborted) {
      if (!busy.has(deferred)) pending.add(sid);
      else {
        let queue = queues.get(deferred);
        if (!queue) queues.set(deferred, queue = new Set());
        queue.add(sid);
      }
    }
  }

  function release(instance: string) {
    busy.delete(instance);
    const queue = queues.get(instance);
    const next = queue?.values().next().value;
    if (!queue || !next) return;
    queue.delete(next);
    if (!queue.size) queues.delete(instance);
    busy.set(instance, next);
    enqueue(next);
  }

  async function fill(session: CatalogSessionRow, before: string, interactive = true) {
    if (!session.lastSettledTurn || signal.aborted) return;
    const missing = gap(session);
    if (missing === null || (missing ?? '') !== before) return;
    const key = JSON.stringify([session.sid, session.writer.epoch, session.lastSettledTurn, before]);
    let task = flights.get(key);
    if (!task) {
      task = copy(session, before, interactive).finally(() => flights.delete(key));
      flights.set(key, task);
    }
    await task;
  }

  async function advance(sid: string) {
    const session = store.getSession(sid);
    if (!session) { forget(sid); return; }
    if (session.writer.deviceId === self.deviceId && session.writer.gatewayId === self.gatewayId) {
      return discoverSeal(session);
    }
    if (!session.lastSettledTurn || !following(session)) return;
    // A missing older cursor is expected. Only an explicitly requested gap may retry.
    const before = gap(session);
    if (before === undefined || (before && waiting.get(sid)?.before === before)) {
      await fill(session, before ?? '', false);
    }
  }

  function drain() {
    if (signal.aborted || sync?.paused) return;
    for (const sid of pending) {
      if (active.size >= 2) break;
      if (active.has(sid)) continue;
      pending.delete(sid);
      active.add(sid);
      void advance(sid).catch(() => {
        // The durable gap survives a failed read or transaction. Other sessions continue.
      }).finally(() => {
        // A reserved session may have been deleted or completed from a different source.
        for (const [instance, holder] of busy) if (holder === sid) release(instance);
        active.delete(sid);
        drain();
      });
    }
  }

  function enqueue(sid: string, remote = false) {
    if (signal.aborted || (remote && !recent.has(sid) && !watching.has(sid))) return;
    pending.add(sid);
    drain();
  }

  function resume() {
    if (signal.aborted) return;
    const rows = db.prepare(`SELECT s.sid FROM catalog_session_link s
      LEFT JOIN catalog_seal_state c
        ON c.space_id=s.space_id AND c.sid=s.sid
      WHERE s.space_id=? AND s.deleted_at IS NULL AND s.hidden=0
        AND s.writer_device_id=? AND s.writer_gateway_id=? AND ?=1 AND (
          c.seal_dirty=1 OR (?=1 AND (c.sid IS NULL OR c.writer_epoch<>s.writer_epoch))
        )
      ORDER BY COALESCE(c.seal_dirty, 0) DESC, s.activity_updated_at DESC, s.sid DESC`)
      .all<{ sid: string }>(
        spaceId,
        self.deviceId,
        self.gatewayId,
        source?.loadTranscriptPage ? 1 : 0,
        source?.listSessionsPage ? 1 : 0,
      );
    for (const row of rows) enqueue(row.sid);
  }

  const unsubscribeHints = replica.subscribe((scope, keys) => {
    if (scope !== hintScope || signal.aborted) return;
    for (const key of keys) {
      const i = key.indexOf('/');
      const peer = key.slice(0, i), sid = key.slice(i + 1);
      if (i !== 43 || !sid || peer === ownRef || sid.length > 512) continue;
      db.prepare('INSERT OR IGNORE INTO catalog_body_source(space_id,sid,source_ref) VALUES (?,?,?)').run(spaceId, sid, peer);
      const work = waiting.get(sid);
      if (work && evidence(key, work)) {
        follow(work, sid, peer);
        enqueue(sid);
      }
    }
  });

  // Only a returning writer or a source with evidence for this gap can wake it.
  const unsubscribe = sync?.onSync?.(() => {
    if (signal.aborted || sync.paused) return;
    if (waiting.size) {
      const current = new Map(sources().map(o => [o.instanceId, o]));
      for (const instance of online.keys()) {
        if (current.has(instance)) continue;
        online.delete(instance);
        for (const sid of bySource.get(ref(instance)) ?? []) waiting.get(sid)?.tried.delete(instance);
      }
      for (const [instance, offer] of current) {
        if (online.get(instance) === offer.id) continue;
        online.set(instance, offer.id);
        for (const sid of bySource.get(ref(instance)) ?? []) pending.add(sid);
        const gateway = offer.metadata.gatewayId;
        if (typeof gateway === 'string' && gateway !== instance) {
          for (const sid of bySource.get(ref(gateway)) ?? []) pending.add(sid);
        }
      }
    }
    if (pending.size) drain();
  });
  return { read, fill, enqueue, resume, visit, retain, watch, close() {
    watching.clear();
    previews.clear();
    recent.clear();
    unsubscribe?.(); unsubscribeHints(); controller.abort(); pending.clear(); waiting.clear(); bySource.clear(); online.clear(); busy.clear(); queues.clear();
  } };
}
