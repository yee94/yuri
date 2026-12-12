import { cleanup, computed, effect, signal, untracked } from 'nsh';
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
  const predictionText = signal('');
  function reset() {
    timer.clear();
    active.set(null);
    predictionText.set('');
  }
  function sameTurn() {
    return chat.streamState() === 'live' && !chat.busy() && !chat.sending() && !chat.inbox().length && !chat.pendingInboxAdmission()
      && !chat.permissions().length && !chat.forms().length && !chat.pendingSend();
  }
  // Editing only masks the placeholder. The prediction belongs to the completed turn.
  function canShow() {
    return !chat.draft() && chat.draftStatus() === 'ready' && !chat.attachments().length && !chat.references().length
      && !chat.queueEdit() && !chat.stagedEdit() && available();
  }
  const text = computed(() => predictionText() && active()?.() && canShow() ? predictionText() : '');
  effect(() => {
    const current = active();
    if (current && !current()) untracked(reset);
  });
  cleanup(reset);
  cleanup(chat.observeLiveSuccess(id => {
    const op = chat.captureOperation();
    if (!op.scope || !op.current()) return;
    const key = JSON.stringify([op.scope.hostID, op.scope.lease, target.remote, target.directory, target.id, id]);
    if (requested.has(key)) return;
    reset();
    const current = () => op.current() && sameTurn();
    if (!current() || !canShow()) return;
    const generate = createBtwGenerate({ runtime: op.scope, sessionID: target.id, directory: target.directory }, op.request);
    active.set(current);
    timer.schedule(async () => {
      if (active() !== current) return;
      if (!current() || requested.has(key)) return reset();
      requested.add(key);
      if (requested.size > 256) {
        const oldest = requested.values().next();
        if (!oldest.done) requested.delete(oldest.value);
      }
      let result = '';
      try { result = cleanSuggestion(await generate(prediction)); } catch { /* Optional prediction. */ }
      if (active() !== current) return;
      if (!result || !current()) return reset();
      predictionText.set(result);
    }, 150);
  }));
  return { text };
}
