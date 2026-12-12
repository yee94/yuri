import { cleanup, effect, signal, untracked } from 'nsh';
import { createBtwGenerate } from './chat-btw-model';
import { createTimeout } from './kit/primitives';
import type { ChatTarget } from './model';
import type { createChat } from './state';

const prediction = `Predict the single message the USER is most likely to type next, in their language and style. Prefer a concrete unfinished part of their stated goal. Return only one short line of plain text, at most 100 characters. Do not answer as the assistant, call tools, invent tasks, choose between unresolved alternatives, grant permission or suggest commands. If the task is done, the next step is unclear or the result would be generic, return <NONE>.`;

function cleanSuggestion(raw: string) {
  const value = raw.trim();
  if (!value || value.length > 100 || /[\r\n\u2028\u2029]|<none>/i.test(value)) return '';
  if (/^[!/@`#>{\["“]|^[-*•]\s|^\d+[.)、]\s*/.test(value)) return '';
  return /^(?:继续|好的?|谢谢|可以|ok|thanks|continue|yes)[.!。！]?$/i.test(value) ? '' : value;
}

// A second window or a remount can see the same durable success. Retain IDs only.
const requested = new Set<string>();

export function createNextPrompt(chat: ReturnType<typeof createChat>, target: ChatTarget, available: () => boolean) {
  const timer = createTimeout();
  const active = signal<null | (() => boolean)>(null);
  const text = signal('');
  function dismiss() {
    timer.clear();
    active.set(null);
    text.set('');
  }
  function eligible() {
    return chat.streamState() === 'live' && !chat.busy() && !chat.sending() && !chat.inbox().length && !chat.pendingInboxAdmission()
      && !chat.permissions().length && !chat.forms().length && !chat.pendingSend() && !chat.queueEdit() && !chat.stagedEdit()
      && chat.draftStatus() === 'ready' && !chat.draft() && !chat.attachments().length && !chat.references().length && available();
  }
  effect(() => {
    const current = active();
    if (current && !current()) untracked(dismiss);
  });
  cleanup(dismiss);
  cleanup(chat.observeLiveSuccess(id => {
    const op = chat.captureOperation();
    if (!op.scope || !op.current()) return;
    const key = JSON.stringify([op.scope.hostID, op.scope.lease, target.remote, target.directory, target.id, id]);
    if (requested.has(key)) return;
    dismiss();
    if (!eligible()) return;
    const revision = chat.draftRevision();
    const current = () => op.current() && chat.draftRevision() === revision && eligible();
    const generate = createBtwGenerate({ runtime: op.scope, sessionID: target.id, directory: target.directory }, op.request);
    active.set(current);
    timer.schedule(async () => {
      if (active() !== current) return;
      if (!current() || requested.has(key)) return dismiss();
      requested.add(key);
      if (requested.size > 256) {
        const oldest = requested.values().next();
        if (!oldest.done) requested.delete(oldest.value);
      }
      let result = '';
      try { result = cleanSuggestion(await generate(prediction)); } catch { /* Optional prediction. */ }
      if (active() !== current) return;
      if (!result || !current()) return dismiss();
      text.set(result);
    }, 150);
  }));
  function take() {
    const value = text() && active()?.() ? text() : '';
    dismiss();
    return value;
  }
  return { text, take, dismiss };
}
