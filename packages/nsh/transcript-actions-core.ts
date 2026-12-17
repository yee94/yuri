import { inlineDataURI } from './attachments';
import type { NativeReference } from './composer-references';
import { composerSourceFromMessage, restoreNativeComposer } from './composer-restoration';
import { messageFrom, record, text, type Attachment, type ChatTarget, type Message, type Row } from './model';
import { query, type request, sessionPath } from './runtime';
import { resolveNativeForkBoundary } from '../ui/src/sync/session-fork-boundary';
import { resolveRevertUndoTarget, resolveRevertRedoTarget } from '../ui/src/sync/conversation-order';

export type NativeSessionHistorySnapshot = { messages: readonly Message[]; revert: NativeRevert | null; more: boolean; ready: boolean; /** Changes even for marker A → B → A. Pagination does not change it. */ revision: number; cursor: string | null };
export type NativeSessionHistoryReceipt = { action: 'undo' | 'redo' | 'fork'; status: 'pending' | 'unknown' };
export type NativeSessionHistoryAdapter = { refresh: () => Promise<void>; waitReceiptReady?: () => Promise<void>; snapshot: () => NativeSessionHistorySnapshot; loadOlder: () => Promise<void>; receipt: () => NativeSessionHistoryReceipt | null; setReceipt: (receipt: NativeSessionHistoryReceipt | null) => void | Promise<void> };
export type NativeEditDraft = { target: ChatTarget; messageID: string; text: string; files: Attachment[]; references?: NativeReference[] };
export type NativeRevert = { messageID: string; files?: Row[] };
export type TranscriptScope = { /** Include Host generation + target identity; all rows of a chat share this key. */ key: string; current: () => boolean; busy: () => boolean; message: () => Message | undefined };
export type TranscriptActionOptions = {
  send: typeof request; target: ChatTarget; scope: TranscriptScope; onEditDraft?: (draft: NativeEditDraft) => void | Promise<void>; onRevertDraft?: (draft: NativeEditDraft) => void | Promise<void>;
  canEditDraft?: () => boolean; /** Local catalog used only to name durable session references. */ sessions?: () => readonly { id: string; title?: string }[]; onPending?: (pending: boolean) => void; onUncertain?: () => void; onOpenChat?: (target: ChatTarget) => void;
  /** Fork progress before the new session exists; `null` once the fork failed. The loading step belongs to the opened page. */ onForkStage?: (stage: 'preparing' | 'copying' | 'opening' | null) => void;
  onRevert?: (revert: NativeRevert | null) => void; /** Refresh authority, never optimistically remove history on a failed request. */ onChanged?: () => void | Promise<void>; sessionHistory?: NativeSessionHistoryAdapter;
};
const mutations = new Set<string>();
function ensure(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const isAuthoredUserMessage = (raw: Row) => { const t = text(raw.type); return t ? t === 'user' : text(raw.role) === 'user' && text(raw.clientRole) !== 'system'; };

/** Partial history never proves that a turn is absent. IDs carry no rank. */
export function nativeSessionHistoryStep(action: 'undo' | 'redo', snapshot: NativeSessionHistorySnapshot): { kind: 'older' | 'none' | 'clear' } | { kind: 'stage'; messageID: string } {
  ensure(snapshot.ready, 'Session history authority is unknown');
  const marker = snapshot.revert?.messageID;
  if (action === 'redo' && !marker) return { kind: 'none' };
  if (marker && !snapshot.messages.some(m => m.id === marker)) { if (snapshot.more) return { kind: 'older' }; throw new Error('Session revert boundary is unavailable'); }
  // Native display gives shell/synthetic rows a user-like bubble; they are not authored user turns.
  const conversation = snapshot.messages.map(m => ({ id: m.id, role: text(m.projectionInfo?.nativeType) ? (m.projectionInfo?.nativeType === 'user' ? 'user' : 'assistant') : m.role }));
  const message = action === 'undo' ? resolveRevertUndoTarget(conversation, marker) : resolveRevertRedoTarget(conversation, marker!);
  return message ? { kind: 'stage', messageID: message.id } : action === 'undo' && snapshot.more ? { kind: 'older' } : { kind: action === 'redo' ? 'clear' : 'none' };
}
/** Restore durable Host references and projected inline data URLs into the native composer. */
export const nativeEditFiles = (files: Row[]): Attachment[] => files.map(file => {
  const mime = text(file.mime) || 'application/octet-stream', source = record(file.source);
  const uri = text(file.uri) || (source.type === 'uri' ? text(source.uri) : '') || text(file.url) || (typeof file.data === 'string' && file.data ? `data:${mime};base64,${file.data}` : '');
  ensure(file.slim !== true && uri && !/^local-attachment:/i.test(uri) && (!/^data:/i.test(uri) || inlineDataURI(uri)), '此附件缺少可恢复的文件引用，不能安全编辑消息');
  return { uri, name: text(file.name) || text(file.filename), mime };
});
export function nativeRevertFrom(payload: unknown): NativeRevert {
  const root = record(payload), value = record(root.data ?? root);
  ensure(text(value.messageID), 'Invalid revert acknowledgement');
  ensure(value.files === undefined || (Array.isArray(value.files) && !value.files.some(file => { const r = record(file); return !(text(r.file) || text(r.path)) || !['added', 'deleted', 'modified'].includes(text(r.status)) || typeof r.additions !== 'number' || typeof r.deletions !== 'number' || typeof r.patch !== 'string'; })), 'Invalid revert file diff');
  return { messageID: text(value.messageID), ...(Array.isArray(value.files) ? { files: value.files.map(record) } : {}) };
}

/** Native SDK gap: wire comes from session-revert-api and the installed official client. */
export function createTranscriptActions(options: TranscriptActionOptions) {
  const request = options.send, target = { ...options.target }, scope = options.scope, identity = `${target.kind}:${target.directory}:${target.id}`, lock = `${scope.key}:${identity}`;
  const current = () => scope.current() && identity === `${options.target.kind}:${options.target.directory}:${options.target.id}`;
  const assertCurrent = () => { ensure(current(), 'Transcript source changed'); ensure(target.kind === 'session' && target.id && target.directory, 'Session action unavailable'); };
  const path = (suffix: string) => `${sessionPath(target.id, suffix)}?${query(target.directory)}`;
  async function selected() {
    assertCurrent(); const message = scope.message(); ensure(message?.id, 'Selected message is unavailable');
    const res = record(await request(path(`message/${encodeURIComponent(message!.id)}`))); assertCurrent();
    const body = record(res.data ?? res), raw = body.info && typeof body.info === 'object' && !Array.isArray(body.info) ? { ...record(body.info), ...(Array.isArray(body.parts) ? { parts: body.parts } : {}) } : body;
    ensure(raw.id === message!.id && scope.message()?.id === message!.id, 'Selected message is unavailable');
    return { message: message!, raw };
  }
  const isInputRow = (row: { type: string }) => row.type === 'user' || row.type === 'shell';
  async function checkRunning(requireIdle = false): Promise<boolean> {
    if (scope.busy()) { ensure(!requireIdle, 'Session is running'); return true; }
    const res = await request('/api/session/active'), active = record(res).data ?? res; assertCurrent();
    ensure(active && typeof active === 'object' && !Array.isArray(active) && !Object.values(active).some(i => record(i).type !== 'running'), 'Invalid active membership');
    const running = Object.hasOwn(active, target.id) || scope.busy();
    if (requireIdle) ensure(!running, 'Session is running');
    return running;
  }
  const idle = () => checkRunning(true);
  async function loadForkBoundary(selected: string | undefined, live: boolean, guard: () => void): Promise<string | undefined> {
    if (!selected && !live) return undefined;
    let rows: Array<{ id: string; type: string; finish?: string; status?: string }> = [], cursor = '';
    const seen = new Set<string>();
    for (let page = 0; page < 1000; page++) {
      const res = record(await request(`${path('message')}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : '&order=desc'}`));
      guard(); ensure(Array.isArray(res.data), 'Invalid fork history');
      const batch = (res.data as unknown[]).map(record).map(r => ({ id: text(r.id), type: text(r.type), finish: text(r.finish), status: text(r.status) }));
      ensure(!batch.some(r => !r.id || !r.type), 'Invalid fork history'); rows = [...batch.reverse(), ...rows];
      const found = selected ? rows.some(r => r.id === selected) : rows.some(r => isInputRow(r) || r.type === 'idle');
      if (found) {
        if (selected) ensure(scope.message()?.id === selected, 'Fork target is unavailable');
        return resolveNativeForkBoundary(rows, selected, live);
      }
      const next = text(record(res.cursor).next);
      if (!next || batch.length < 100) {
        if (!selected && rows.length) return resolveNativeForkBoundary(rows, selected, live);
        break;
      }
      ensure(!seen.has(next), 'Fork history cursor did not advance'); seen.add(next); cursor = next;
    }
    throw new Error(selected ? 'Fork target is unavailable' : 'Fork boundary is not available in authoritative history');
  }
  async function mutation(work: () => Promise<void>) {
    assertCurrent(); ensure(!mutations.has(lock), 'Session history action is pending'); mutations.add(lock); let acquired = false;
    try { options.onPending?.(true); acquired = true; await work(); } finally { mutations.delete(lock); if (acquired) options.onPending?.(false); }
  }
  // Unknown write results must reload authority, never masquerade as rollback.
  const reconcileFailure = async () => { if (!current()) return; options.onUncertain?.(); try { await options.onChanged?.(); } catch { /* Keep the original failure and last valid indicator. */ } };
  async function stage(messageID: string, files: boolean) {
    try { const value = nativeRevertFrom(await request(path('revert/stage'), 'POST', { messageID, files })); assertCurrent(); ensure(value.messageID === messageID, 'Invalid revert acknowledgement'); return value; }
    catch (failure) { await reconcileFailure(); throw failure; }
  }
  const forkStage = (s: 'preparing' | 'copying' | 'opening' | null) => { if (s === null || current()) options.onForkStage?.(s); };
  const forking = async (work: () => Promise<void>) => { forkStage('preparing'); try { await work(); } catch (f) { forkStage(null); throw f; } };
  const dispatchFork = async (before: string | undefined, guard: () => void, onAck?: () => Promise<void>) => {
    forkStage('copying'); const value = record(await request(path('fork'), 'POST', before ? { before } : {})); guard();
    const forked = record(value.data ?? value); ensure(text(forked.id), 'Invalid fork acknowledgement');
    await onAck?.(); forkStage('opening');
    options.onOpenChat?.({ kind: 'session', id: text(forked.id), directory: text(forked.directory) || text(record(forked.location).directory) || target.directory, title: text(forked.title) || target.title });
  };
  const buildDraft = (raw: Row, messageID: string, strict: boolean): NativeEditDraft | undefined => {
    const auth = messageFrom(raw);
    if (!auth) { ensure(!strict, 'Selected message is unavailable'); return undefined; }
    if (auth.content?.some(p => !['text', 'file', 'agent', 'skill'].includes(text(p.type)))) { ensure(!strict, '此消息包含尚不支持编辑的结构化内容，不能安全编辑'); return undefined; }
    const restored = restoreNativeComposer({ ...composerSourceFromMessage(raw, auth), files: nativeEditFiles(auth.files), directory: target.directory, sessions: options.sessions?.() });
    return { target, messageID, text: restored.text, files: restored.files, ...(restored.references.length ? { references: restored.references } : {}) };
  };
  async function sessionAction(action: 'undo' | 'redo' | 'fork') {
    const history = options.sessionHistory; ensure(history, 'Session history adapter unavailable');
    const run = () => mutation(async () => {
      ensure(!history!.receipt(), 'Session history result is pending or unknown; do not replay');
      let live = false, before: string | undefined;
      if (action === 'fork') {
        if (history!.waitReceiptReady) { await history!.waitReceiptReady(); assertCurrent(); }
        ensure(!history!.receipt(), 'Session history result is pending or unknown; do not replay');
        live = await checkRunning();
        if (!live) { await history!.refresh(); assertCurrent(); ensure(!history!.receipt(), 'Session history result is pending or unknown; do not replay'); }
      } else {
        await idle(); await history!.refresh(); assertCurrent();
        ensure(!history!.receipt(), 'Session history result is pending or unknown; do not replay');
      }
      let snapshot = history!.snapshot(), step: ReturnType<typeof nativeSessionHistoryStep> = { kind: 'none' };
      const revision = snapshot.revision, stable = () => { assertCurrent(); ensure(history!.snapshot().revision === revision, 'Session history changed'); };
      if (action !== 'fork') {
        const visited = new Set<string | null>();
        for (;;) {
          stable(); step = nativeSessionHistoryStep(action, snapshot); if (step.kind !== 'older') break;
          ensure(snapshot.cursor && !visited.has(snapshot.cursor), 'Session history cursor did not advance');
          visited.add(snapshot.cursor); await history!.loadOlder(); stable(); snapshot = history!.snapshot();
        }
        if (step.kind === 'none') return;
        await idle();
      } else {
        if (!live) {
          ensure(snapshot.ready, 'Session history authority is unknown');
          live = await checkRunning();
          stable();
        }
        before = live ? await loadForkBoundary(undefined, true, stable) : undefined;
      }
      stable(); await history!.setReceipt({ action, status: 'pending' }); stable();
      let acknowledged = false; const clearReceipt = async () => { acknowledged = true; await history!.setReceipt(null); stable(); };
      try {
        // No boundary means the entire current session, including its real tail.
        if (action === 'fork') await dispatchFork(before, stable, clearReceipt);
        else {
          const value = step.kind === 'stage' ? nativeRevertFrom(await request(path('revert/stage'), 'POST', { messageID: step.messageID, files: true })) : (await request(path('revert'), 'DELETE'), null);
          stable(); ensure(step.kind !== 'stage' || value?.messageID === step.messageID, 'Invalid revert acknowledgement');
          await clearReceipt(); options.onRevert?.(value); await options.onChanged?.();
        }
      } catch (failure) { if (!acknowledged) await history!.setReceipt({ action, status: 'unknown' }); if (current()) options.onUncertain?.(); throw failure; }
    });
    await (action === 'fork' ? forking(run) : run());
  }
  return {
    current, pending: () => mutations.has(lock), undoTurn: () => sessionAction('undo'), redoTurn: () => sessionAction('redo'), forkSession: () => sessionAction('fork'),
    /** Stage locally into the composer without mutating server history; sending commits the revert. */
    edit: () => mutation(async () => {
      ensure(options.onEditDraft && options.canEditDraft?.() !== false, '当前草稿尚未就绪或有待恢复操作，不能编辑历史消息');
      const { message, raw } = await selected(); ensure(isAuthoredUserMessage(raw) && message.role === 'user', 'Only user messages can be edited');
      const draft = buildDraft(raw, message.id, true)!;
      ensure(options.canEditDraft?.() !== false, '当前草稿有待恢复操作，不能编辑历史消息');
      ensure(scope.message()?.id === message.id, 'Selected message is unavailable');
      await options.onEditDraft!(draft);
    }),
    revert: (files = true) => mutation(async () => {
      await idle(); const { message, raw } = await selected(); ensure(isAuthoredUserMessage(raw), 'Revert requires a user message');
      let draft: NativeEditDraft | undefined;
      if (options.onRevertDraft) try { draft = buildDraft(raw, message.id, false); } catch { /* Never block revert if a legacy attachment cannot restore into the composer. */ }
      await idle(); ensure(scope.message()?.id === message.id, 'Selected message is unavailable');
      const reverted = await stage(message.id, files); options.onRevert?.(reverted);
      if (draft) try { await options.onRevertDraft?.(draft); } catch { /* Server revert already succeeded; keep revert authority. */ }
      await options.onChanged?.();
    }),
    revertTo: (messageID: string, files = true) => mutation(async () => { await idle(); const reverted = await stage(messageID, files); options.onRevert?.(reverted); await options.onChanged?.(); }),
    redo: () => mutation(async () => {
      await idle();
      // Redo is session-scoped: its original row may already have disappeared.
      try { await request(path('revert'), 'DELETE'); } catch (f) { await reconcileFailure(); throw f; }
      assertCurrent(); options.onRevert?.(null); await options.onChanged?.();
    }),
    async fork() {
      assertCurrent(); const message = scope.message(); ensure(message?.id, 'Selected message is unavailable');
      await forking(() => mutation(async () => {
        const before = await loadForkBoundary(message!.id, scope.busy(), assertCurrent);
        assertCurrent(); await dispatchFork(before, assertCurrent);
      }));
    },
  };
}
