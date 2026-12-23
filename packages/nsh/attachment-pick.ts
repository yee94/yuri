import { discardLocalAttachments, extractPickedAttachmentBatch, MAX_DRAFT_ATTACHMENTS, pickedAttachmentsFrom } from './attachments';
import { record, type Attachment, type ChatTarget } from './model';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';

type Operation = Readonly<{ scope: RuntimeScope | null; current: () => boolean }>;
type Call = (name: string, body: Record<string, unknown>, options?: { timeout: number }) => Promise<unknown>;
type Adoption = Readonly<{ adopt: (raw: unknown) => boolean; retire: () => void; current?: () => boolean; truncated?: () => boolean; prepare?: () => Promise<Record<string, unknown>>; recover?: (raw: unknown, revision: number) => boolean; commit?: () => Promise<void> }>;
type PickOptions = Readonly<{ maxCount?: number }>;
type Cleanup = { requestId: string; expectedHost: RuntimeScope; assistantID?: string; call: Call; flight?: Promise<boolean>; adopted?: boolean; raw?: unknown; commit?: () => Promise<void>; failure?: unknown };
type AttachmentRetirementFailure = Readonly<{ scope: RuntimeScope; current: () => boolean; retry: () => Promise<void> }>;

const pendingCleanup = new Map<string, Cleanup>(), requestPrefix = `attachment_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
const terminalFailure = /attachment_upload_retired|attachment_contact_generation_conflict/, nonNegInt = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
let sequence = 0;

async function cancelExact(c: Cleanup): Promise<boolean> {
  if (c.flight) return c.flight;
  const flight = (async () => {
    try {
      const ack = c.adopted && !!c.assistantID; if (ack) await c.commit?.();
      await c.call(ack ? 'runtime.acknowledgeAttachment' : 'runtime.cancelAttachment', { requestId: c.requestId, expectedHost: c.expectedHost, ...(c.assistantID ? { assistantID: c.assistantID } : {}), ...(ack ? { descriptor: c.raw } : {}) });
      if (pendingCleanup.get(c.requestId) === c) pendingCleanup.delete(c.requestId); return true;
    } catch (failure) { c.failure = failure; return false; }
  })();
  c.flight = flight; try { return await flight; } finally { if (c.flight === flight) c.flight = undefined; }
}
/** Own only native selection/cancellation; descriptor validation belongs to attachments.ts. */
export function createAttachmentPick(input: { target: Pick<ChatTarget, 'kind' | 'id'>; current: () => boolean; call: Call; busy: (value: boolean) => void; receive?: (attachment: Attachment) => void; truncated?: () => void; failed: (phase: 'pick' | 'cancel', failure?: unknown, retirement?: AttachmentRetirementFailure) => void }) {
  type Pick = Cleanup & { operation: Operation; started: boolean; retired: boolean; adoption?: Adoption; unknown?: boolean; restoringRevision?: number };
  let active: Pick | undefined, disposed = false;
  const target = Object.freeze({ ...input.target }), current = (p: Pick) => !disposed && active === p && !p.retired && input.current() && p.operation.current() && (p.adopted || (p.adoption?.current?.() ?? true));
  const cancelFailed = (c: Cleanup) => { let done = false; input.failed('cancel', c.failure, Object.freeze({ scope: Object.freeze({ ...c.expectedHost }), current: () => done || pendingCleanup.get(c.requestId) === c, retry: async () => { if (pendingCleanup.get(c.requestId) !== c) throw new Error('attachment_retirement_stale'); if (!await cancelExact(c)) throw c.failure; done = true; } })); };
  const discardRejected = (p: Pick, raw: unknown) => {
    if (target.kind !== 'session') return;
    const files = extractPickedAttachmentBatch(raw).items;
    try { discardLocalAttachments(pickedAttachmentsFrom(files, { hostID: p.expectedHost.hostID, target }), uri => input.call('runtime.discardStagedAttachment', { uri, expectedHost: p.expectedHost })); } catch { /* ignore */ }
  };
  async function cancel() {
    const p = active; if (!p) return true;
    p.retired = true; p.adoption?.retire(); active = undefined; input.busy(false);
    if (!p.started) return true;
    pendingCleanup.set(p.requestId, p); const ok = await cancelExact(p); if (!ok) cancelFailed(p); return ok;
  }
  async function finish(token: Pick, raw: unknown): Promise<boolean> {
    if (!current(token)) { discardRejected(token, raw); if (active === token) await cancel(); return false; }
    if (raw === null) { input.failed('pick', new Error('attachment_upload_unknown')); return false; }
    if (!token.adopted) {
      const list = token.adoption ? [] : pickedAttachmentsFrom(raw, { hostID: token.expectedHost.hostID, target }); if (!current(token)) return false;
      const accepted = token.adoption ? (token.restoringRevision === undefined ? token.adoption.adopt(raw) : token.adoption.recover?.(raw, token.restoringRevision)) : !!input.receive;
      if (!accepted) { discardRejected(token, raw); await cancel(); return false; }
      if (!token.adoption) for (const item of list) input.receive!(item);
      token.adopted = true; token.raw = raw;
    }
    await token.commit?.(); if (target.kind === 'assistant') await input.call('runtime.acknowledgeAttachment', { requestId: token.requestId, expectedHost: token.expectedHost, descriptor: token.raw });
    token.adoption?.retire(); if (active === token) { active = undefined; input.busy(false); } return true;
  }
  async function reconcile() {
    const token = active; if (!token?.unknown) return false;
    if (!current(token)) { if (active === token) await cancel(); return false; }
    input.busy(true);
    try { return await finish(token, token.adopted ? token.raw : await input.call('runtime.reconcileAttachment', { requestId: token.requestId, expectedHost: token.expectedHost })); }
    catch (failure) { if (current(token)) input.failed('pick', failure); if (active === token && (!current(token) || terminalFailure.test(String(failure)))) await cancel(); return false; }
    finally { if (active === token) input.busy(false); }
  }
  async function pick(operation: Operation, choose: 'files' | 'images' | (() => Promise<'files' | 'images' | null>), selection?: Adoption, options?: PickOptions) {
    let retired = false;
    const adoption = selection && Object.freeze({ adopt: selection.adopt.bind(selection), current: selection.current?.bind(selection), truncated: selection.truncated?.bind(selection), prepare: selection.prepare?.bind(selection), recover: selection.recover?.bind(selection), commit: selection.commit?.bind(selection), retire: () => { if (!retired) { retired = true; selection.retire(); } } });
    if (active?.unknown) { adoption?.retire(); return reconcile(); }
    if (disposed || active || !input.current() || !operation.current()) { adoption?.retire(); return false; }
    const expectedHost = runtimeScopeFrom(operation.scope);
    if (!expectedHost || (target.kind === 'assistant' && !target.id) || sequence === Number.MAX_SAFE_INTEGER) { adoption?.retire(); input.failed('pick'); return false; }
    const maxCount = options?.maxCount !== undefined && Number.isFinite(options.maxCount)
      ? Math.max(1, Math.min(MAX_DRAFT_ATTACHMENTS, Math.floor(options.maxCount)))
      : undefined;
    const wireMaxCount = maxCount !== undefined && maxCount < MAX_DRAFT_ATTACHMENTS ? maxCount : undefined;
    const token: Pick = { requestId: `${requestPrefix}_${++sequence}`, expectedHost, operation, call: input.call, started: false, retired: false, adoption, commit: adoption?.commit, ...(target.kind === 'assistant' ? { assistantID: target.id } : {}) };
    active = token; input.busy(true);
    try {
      for (const c of [...pendingCleanup.values()]) { if (!await cancelExact(c)) { cancelFailed(c); if (c.expectedHost.hostID === expectedHost.hostID && c.assistantID === token.assistantID) return false; } if (!current(token)) return false; }
      const context = target.kind === 'assistant' && adoption?.prepare ? await adoption.prepare() : {};
      if (!current(token)) { if (input.current() && operation.current()) input.failed('pick', new Error('attachment_capture_stale')); return false; }
      if (target.kind === 'assistant' && adoption?.prepare) {
        const pending = await input.call('runtime.pendingAttachments', { expectedHost, assistantID: target.id, ...context });
        if (!Array.isArray(pending) || pending.length > 64) throw new Error('attachment_receipt_storage_failed');
        if (!current(token)) return false;
        if (pending.length) {
          const s = record(pending[0]);
          if (typeof s.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(s.requestId) || s.assistantID !== target.id || !nonNegInt(s.generation) || !nonNegInt(s.draftRevision) || !['prepared', 'unknown', 'retiring', 'retired'].includes(String(s.phase))) throw new Error('attachment_receipt_storage_failed');
          token.requestId = s.requestId; token.started = token.unknown = true; token.restoringRevision = Number(s.draftRevision);
          if (s.cleanupHost !== undefined) { const ch = runtimeScopeFrom(s.cleanupHost); if (!ch || ch.hostID !== expectedHost.hostID || s.phase !== 'retiring') throw new Error('attachment_receipt_storage_failed'); token.expectedHost = ch; }
          if (s.generation !== context.contactGeneration || s.phase === 'retiring' || s.phase === 'retired') { await cancel(); return false; }
          return await finish(token, await input.call('runtime.reconcileAttachment', { requestId: token.requestId, expectedHost }));
        }
      }
      if (pendingCleanup.size >= 64) throw new Error('attachment_upload_pending_capacity');
      const kind = typeof choose === 'function' ? await choose() : choose; if (!kind || !current(token)) return false;
      token.started = true;
      const raw = await input.call('runtime.pickAttachment', { kind, requestId: token.requestId, expectedHost, ...(wireMaxCount !== undefined ? { maxCount: wireMaxCount } : {}), ...(target.kind === 'assistant' ? { assistantID: target.id, ...context } : {}) }, { timeout: 0 });
      if (!current(token)) { discardRejected(token, raw); pendingCleanup.set(token.requestId, token); if (!await cancelExact(token)) cancelFailed(token); return false; }
      if (raw === null) return false;
      const batch = (kind === 'images' || kind === 'files') && target.kind === 'session' ? extractPickedAttachmentBatch(raw) : { items: raw, truncated: false, incomplete: false };
      const adopted = await finish(token, batch.items);
      if (adopted && input.current() && operation.current()) {
        if (batch.incomplete) input.failed('pick');
        else if (batch.truncated || adoption?.truncated?.()) input.truncated?.();
      } else if (!adopted && (batch.truncated || adoption?.truncated?.()) && input.current() && operation.current()) {
        input.truncated?.();
      }
      return adopted;
    } catch (failure) {
      if (current(token)) {
        const msg = String(failure); token.unknown = target.kind === 'assistant' && token.started; input.failed('pick', failure);
        if (msg.includes('attachment_capture_not_dispatched')) token.started = token.unknown = false;
        if (terminalFailure.test(msg) || msg.includes('attachment_upload_not_dispatched')) { token.unknown = false; if (active === token) await cancel(); }
      } else if (active === token && token.started) await cancel();
      return false;
    } finally { if (active === token) input.busy(false); if (!token.unknown) { adoption?.retire(); if (active === token) active = undefined; } }
  }
  return { pick, cancel, sync() { if (active && !current(active)) void cancel(); }, dispose() { disposed = true; void cancel(); }, reconcile, pending: () => !!active?.unknown };
}
