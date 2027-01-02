import { batch, signal, untracked } from 'nsh';
import { eventBusy, id, inboxFrom, record, text, type ChatTarget, type RuntimeEvent, type Row } from './model';
import { inboxDraft, planInboxReorder } from './inbox';
import type { openDraft } from './drafts';
import type { SwarmSessionCommandResult } from './swarm-catalog-client';
import { emptySessionWork, shellFrom } from './session-work';
import { encodeSwarmScopeGeneration, parseSwarmScopeGeneration, type SwarmSessionLiveState, type SwarmSessionOpenResult } from './swarm-catalog-client';

/** Tool metadata uses engine IDs. Navigation and writes use the writer's catalog SID and epoch. */
export function createSwarmSessionContext(target: ChatTarget) {
  const title = signal(target.title || target.id);
  let titleSeq = -1, promptSeq = -1, epoch = 0;
  function acceptWriter(writerEpoch: number) {
    if (writerEpoch === epoch) return;
    epoch = writerEpoch;
    titleSeq = promptSeq = -1;
    nextPrompt.set('');
  }
  function ready(cut: number, suggestion?: string) {
    if (suggestion === undefined || cut < promptSeq) return;
    promptSeq = cut;
    nextPrompt.set(suggestion);
  }
  const nextPrompt = signal('');
  const inbox = signal<Row[]>([]);
  const queueBusy = signal('');
  const queueError = signal('');
  function bindQueue(durable: ReturnType<typeof openDraft>, current: () => number | undefined,
    send: (input: { sid: string; writerEpoch: number; commandId: string; kind: 'cancel' | 'steer' | 'queue'; body: Row }) => Promise<SwarmSessionCommandResult>,
    refresh: () => void) {
    async function mutate(inboxId: string, action: 'delete' | 'update' | 'edit' | 'reorder', overId?: string) {
      const writerEpoch = current();
      if (!writerEpoch || !inboxId || untracked(queueBusy)) return false;
      const valid = () => current() === writerEpoch;
      queueBusy.set(inboxId);
      queueError.set('');
      try {
        await durable.whenReady();
        if (!valid()) return false;
        const rows = untracked(inbox);
        const existing = untracked(durable.queueEdit);
        if (existing && (existing.id !== inboxId || action !== 'edit')) return false;
        const body: Row = { inboxId, inboxAction: action === 'edit' ? 'delete' : action };
        if (action === 'update') body.delivery = 'steer';
        if (action === 'reorder') {
          const plan = planInboxReorder(rows, inboxId, overId ?? '');
          if (!plan) return false;
          body.expected = rows.filter(row => row.delivery === 'queue').map(row => row.id);
          body.move = plan.toMove.map(row => row.id);
        }
        if (action === 'edit') {
          if (!existing) {
            const item = rows.find(row => row.id === inboxId && row.delivery === 'queue');
            if (!item || untracked(durable.draft) || untracked(durable.attachments).length || untracked(durable.pendingSend)) return false;
            const restored = inboxDraft(item, { directory: target.directory });
            const references = restored.references.map(r => ({ ...r, scope: durable.scope }));
            batch(() => {
              durable.setDocument({ text: restored.text, references, scope: durable.scope });
              durable.attachments.set(restored.files);
              durable.queueEdit.set({ id: inboxId, text: restored.text, files: restored.files, references });
            });
          }
          await durable.checkpoint();
          if (!valid() || untracked(durable.queueEdit)?.id !== inboxId) return false;
        }
        const result = await send({ sid: target.id, writerEpoch, body,
          commandId: action === 'edit' ? `edit_${inboxId}` : id(),
          kind: action === 'update' ? 'steer' : action === 'reorder' ? 'queue' : 'cancel' });
        if (!valid()) return false;
        if (result.status !== 'admitted' && result.status !== 'duplicate') {
          queueError.set(result.errorMessage || result.errorCode || result.status);
          return false;
        }
        if (action === 'update') inbox.update(list => list.map(row => row.id === inboxId ? { ...row, delivery: 'steer' } : row));
        else if (action !== 'reorder') inbox.update(list => list.filter(row => row.id !== inboxId));
        if (action === 'edit') {
          durable.queueEdit.set(null);
          await durable.flush();
        }
        return true;
      } catch (error) {
        if (valid()) queueError.set(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        queueBusy.set('');
        if (valid() && (action === 'reorder' || untracked(queueError))) refresh();
      }
    }
    return {
      steerInbox: (item: string) => mutate(item, 'update'),
      cancelInbox: (item: string) => mutate(item, 'delete'),
      editInbox: (item: string) => mutate(item, 'edit'),
      reorderInbox: (item: string, over: string) => mutate(item, 'reorder', over),
      recoverQueueEdit: () => mutate(untracked(durable.queueEdit)?.id ?? '', 'edit'),
    };
  }
  const commands = signal<Row[]>([]);
  let commandFlight: Promise<void> | undefined;
  function loadCommands(read: () => Promise<SwarmSessionOpenResult>, currentEpoch: () => number | undefined) {
    const epoch = currentEpoch();
    if (!epoch) return Promise.resolve();
    if (commandFlight) return commandFlight;
    commandFlight = read().then(result => {
      if (currentEpoch() !== epoch) return;
      if (result.readOnly || result.sid !== target.id || result.writerEpoch !== epoch || !result.commands) throw new Error('command_catalog_unavailable');
      commands.set([...result.commands]);
    }).finally(() => { commandFlight = undefined; });
    return commandFlight;
  }
  const queueRows = (rows: readonly Row[]) => inboxFrom(rows.map(item => ({ ...item, sessionID: target.id })));
  const work = signal(emptySessionWork);
  const children = new Map<string, { sid: string; epoch: number; title: string; running: boolean }>();
  function update(rows: readonly Row[], replace: boolean) {
    if (replace) children.clear();
    for (const row of rows) {
      const id = text(row.nativeId), sid = text(row.sid), epoch = Number(row.epoch);
      if (!id || !sid || !Number.isSafeInteger(epoch) || epoch < 1) continue;
      children.set(id, { sid, epoch, title: text(row.title), running: row.running === true });
    }
    const running = new Set<string>();
    const identities = new Map<string, { id: string; parentID: string; directory: string; title: string }>();
    for (const [id, child] of children) {
      if (child.running) running.add(id);
      identities.set(id, { id, parentID: target.id, directory: target.directory, title: child.title });
    }
    work.set({ ...untracked(work), authoritative: true, identities, running, executing: running });
  }
  const shell = (row: Row) => shellFrom({ ...row, metadata: { ...record(row.metadata), sessionID: target.id } }, target.directory);
  function snapshot(state?: SwarmSessionLiveState, cut?: number | null) {
    if (state?.title && (cut == null || cut >= titleSeq)) {
      title.set(state.title);
      titleSeq = cut ?? titleSeq;
    }
    if (state?.shells || (!state && untracked(work).shells.length)) {
      const shells = (state?.shells ?? []).flatMap(row => shell(row) ?? []);
      if (shells.length || untracked(work).shells.length) work.set({ ...untracked(work), shells });
    }
    if (state?.inbox) inbox.set(queueRows(state.inbox));
    else if (state?.queueDepth === 0 && untracked(inbox).length) inbox.set([]);
    if (cut == null) nextPrompt.set(state?.nextPrompt ?? '');
    else ready(cut, state?.nextPrompt ?? '');
    if (state?.children) update(state.children, true);
    else if (children.size) {
      for (const child of children.values()) child.running = false;
      work.set({ ...untracked(work), authoritative: false, running: new Set(), executing: new Set() });
    }
  }
  function event(e: RuntimeEvent) {
    const seq = e.sequence ?? 0;
    if ((e.type === 'session.renamed' || e.type === 'session.updated') && seq > titleSeq) {
      const value = text(e.type === 'session.renamed' ? e.body.title : record(e.body.info).title).trim();
      if (value) { titleSeq = seq; title.set(value); }
    }
    if (e.type === 'shell.created') {
      const entry = shell(record(e.body.info));
      if (entry) work.update(prev => ({ ...prev, shells: [...prev.shells.filter(s => s.id !== entry.id), entry] }));
    } else if (e.type === 'shell.exited' || e.type === 'shell.deleted') {
      if (untracked(work).shells.some(s => s.id === e.body.id)) work.update(prev => ({ ...prev, shells: prev.shells.filter(s => s.id !== e.body.id) }));
    }
    if (e.type === 'session.inbox.cancelled' || e.type === 'session.inbox.delivered') {
      const id = text(e.body.inboxID);
      if (id && untracked(inbox).some(item => item.id === id)) inbox.update(rows => rows.filter(item => item.id !== id));
    } else if (e.type === 'session.inbox.enqueued' || e.type === 'session.inbox.updated') {
      const item = record(e.body.item);
      const row = text(item.id) && queueRows([item])[0];
      if (row) inbox.update(rows => rows.some(r => r.id === row.id) ? rows.map(r => r.id === row.id ? row : r) : [...rows, row]);
    }
    if (e.type === 'yuri:session-next-prompt-changed') ready(seq, text(e.body.nextPrompt));
    else if (e.type === 'yuri:session-child-changed') update([record(record(e.body).child)], false);
    else if (e.type === 'session.execution.started' || e.type === 'session.reverted' || e.type === 'session.deleted' ||
      e.type === 'session.execution.failed' || e.type === 'session.execution.interrupted' || e.type === 'session.error' ||
      e.type === 'session.archived' || e.type === 'session.inbox.delivered' || eventBusy(e)) ready(seq, '');
  }
  function scope(destination: ChatTarget): ChatTarget {
    if (destination.kind !== 'session' || !target.remote) return destination;
    const child = children.get(destination.id);
    const meta = parseSwarmScopeGeneration(target.remote.scopeGeneration);
    const remote = child ? { ...target.remote, scopeGeneration: encodeSwarmScopeGeneration(meta.runtimeId, child.epoch, meta.locationId, meta.accountScope) } : target.remote;
    return { ...destination, id: child?.sid ?? destination.id, remote,
      ...(target.remoteProject ? { remoteProject: { ...target.remoteProject, remote } } : {}) };
  }
  return { title, acceptWriter, ready, nextPrompt, inbox, commands, loadCommands, work, scope, snapshot, event, bindQueue, queueBusy, queueError };
}
