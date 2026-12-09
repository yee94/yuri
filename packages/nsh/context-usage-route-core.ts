import type { ChatTarget } from './model';
import { errMsg } from './model';
import type { createChat } from './state';
import { createContextUsageOwner, contextUsageScopeKey, type ContextUsageScope } from './context-usage-core';
import { createContextUsageSourceAdapter } from './context-usage-source';
import { readContextUsageMetadata } from './context-usage-authority';

type NativeChat = ReturnType<typeof createChat>;
export type ContextMessageCommit = Parameters<Parameters<NativeChat['observeMessageCommits']>[0]>[0];
export type ContextUsageChat = Pick<NativeChat, 'messageScope' | 'messages' | 'messagesResolved' | 'messageReadError' | 'load' | 'observeMessageCommits'>;

/** Read-only route owner. The existing Chat owns every message/network commit. */
export function createContextUsageRoute(options: {
  chat: ContextUsageChat; target: ChatTarget; scope: ContextUsageScope; current: () => boolean; read: (path: string) => Promise<unknown>; showAssistantTps: boolean; changed?: () => void;
}) {
  const scope = Object.freeze({ ...options.scope }), key = contextUsageScopeKey(scope), chat = options.chat;
  if (options.target.kind !== 'session' || options.target.id !== scope.sessionID || options.target.directory !== scope.directory || contextUsageScopeKey(chat.messageScope) !== key) throw new Error('Context overview route does not own the captured Chat');
  let alive = true, active = false, activation = 0, stop: (() => void) | undefined, metadata: Awaited<ReturnType<typeof readContextUsageMetadata>> | undefined, metadataError = '', flight: Promise<void> | undefined;
  const current = () => alive && options.current() && contextUsageScopeKey(chat.messageScope) === key, visible = () => active && current();
  const owner = createContextUsageOwner(scope, { current, showAssistantTps: options.showAssistantTps, changed: options.changed });
  const adapter = createContextUsageSourceAdapter({ scope, current: visible, read: () => { if (!metadata) throw new Error('Context overview metadata is unresolved'); return { messages: chat.messages(), messagesResolved: chat.messagesResolved(), session: metadata.session, providers: metadata.providers }; } });
  const restoreError = () => { const failure = metadataError || chat.messageReadError(); if (failure) owner.failed(failure); };

  const snapshot = () => {
    if (!visible()) return;
    if (!chat.messagesResolved()) { owner.loading(); restoreError(); return; }
    if (!metadata) return;
    try { const src = adapter.snapshot(); if (src) owner.reset(src.value); restoreError(); } catch (f) { owner.failed(f); }
  };
  const committed = (commit: ContextMessageCommit) => {
    if (!visible()) return;
    if (commit.kind === 'snapshot') { if (commit.error) owner.failed(commit.error); else snapshot(); return; }
    if (!metadata || !chat.messagesResolved()) return;
    try { const src = adapter.commit(commit.messages); if (src?.kind === 'snapshot') owner.reset(src.value); else if (src) owner.patch(src); restoreError(); } catch (f) { owner.failed(f); }
  };
  function refresh(retryMessages = false): Promise<void> {
    if (!visible()) return Promise.resolve();
    if (flight) return flight;
    const cap = activation; owner.loading();
    return (flight = (async () => {
      try {
        // Explicit retry reuses the existing Chat GET lane only after a message read failed.
        // Pending initial hydration is not duplicated, and the route never requests message URLs.
        if (retryMessages && chat.messageReadError()) await chat.load(false, ['messages']);
        if (!visible() || cap !== activation) return;
        const value = await readContextUsageMetadata({ scope, read: async path => { if (!visible() || cap !== activation) throw new Error('Context overview read retired'); return options.read(path); } });
        if (!visible() || cap !== activation) return;
        metadata = value; metadataError = ''; snapshot();
      } catch (f) { if (visible() && cap === activation) { metadataError = errMsg(f); owner.failed(metadataError); } }
      finally { if (cap === activation) flight = undefined; }
    })());
  }
  function setActive(next: boolean) {
    next = next && current();
    if (next === active) return;
    active = next; activation++; stop?.(); stop = flight = undefined;
    if (!active) return;
    stop = chat.observeMessageCommits(committed);
    if (metadata) snapshot(); else void refresh();
  }
  return { owner, setActive, refresh, retry: () => refresh(true), current, dispose() { active = alive = false; activation++; stop?.(); stop = flight = metadata = undefined; adapter.dispose(); owner.dispose(); } };
}
