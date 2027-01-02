import { cleanup, computed, effect, signal, untracked } from 'nsh';
import { eventBusy, record, type ChatTarget } from './model';
import type { createChat } from './state';

export function createNextPrompt(chat: ReturnType<typeof createChat> & { swarmNextPrompt?: () => string }, target: ChatTarget, available: () => boolean) {
  if (target.kind !== 'session') return { text: () => '' };
  const path = `/api/yuri/session/${encodeURIComponent(target.id)}/next-prompt`;
  const prediction = signal('');
  let revision = 0;
  let tipSource: 'chat' | 'global' | undefined;
  function clear() {
    revision++;
    tipSource = undefined;
    prediction.set('');
  }
  function refresh(source?: 'chat' | 'global') {
    if (chat.swarmNextPrompt) return;
    if (chat.streamState() !== 'live') return;
    const op = chat.captureOperation();
    if (!op.scope || !op.current()) return;
    // One suggestion per turn. Either stream can arrive first, including during the GET.
    if (source && tipSource && source !== tipSource) return;
    tipSource = source;
    const ticket = ++revision;
    void op.request(path).then(result => {
      const value = record(result).text;
      if (ticket !== revision || !op.current()) return;
      if (!value) tipSource = undefined;
      if (typeof value === 'string') prediction.set(value);
    }).catch(() => {
      if (ticket === revision) tipSource = undefined;
    });
  }
  cleanup(chat.observeSessionEvents(['reconnected', 'yuri:session-next-prompt-changed'], event => {
    refresh(event.type === 'reconnected' ? undefined : event.key);
  }));
  cleanup(chat.observeSessionEvents([
    'session.execution.started', 'session.step.started', 'session.retry.scheduled', 'session.execution.failed',
    'session.execution.interrupted', 'session.error', 'session.inbox.delivered', 'session.reverted',
    'session.deleted', 'session.archived', 'session.status', 'yuri:session-status',
  ], event => {
    if (event.type === 'session.status' || event.type === 'yuri:session-status') {
      if (!eventBusy(event)) return;
    }
    clear();
  }));
  effect(() => {
    if (chat.active() && chat.streamState() === 'live') untracked(refresh);
    else clear();
  });
  cleanup(clear);
  const suggestion = chat.swarmNextPrompt ?? prediction;
  const text = computed(() => suggestion() && chat.active() && chat.streamState() === 'live'
    && !chat.busy() && !chat.sending() && !chat.inbox().length && !chat.pendingInboxAdmission()
    && !chat.permissions().length && !chat.forms().length && !chat.pendingSend()
    && !chat.draft() && chat.draftStatus() === 'ready' && !chat.attachments().length && !chat.references().length
    && !chat.queueEdit() && !chat.stagedEdit() && available() ? suggestion() : '');
  return { text };
}
