import { text } from './model';
import type { NativeBodyRow, nativeBodyPlan } from './transcript-body-model';
import type { NativeAutoReadReply } from './native-auto-read-core';
import { getSortedBodyPartIndex } from '../ui/src/components/chat/lib/turns/assistantMessageLifecycle';

/** Feed the very plan rendered by this body; never reconstruct a reply from message.text. */
export function nativeAutoReadBody(input: { scope: string; sessionID: string; row: NativeBodyRow; plan: ReturnType<typeof nativeBodyPlan>; streaming: boolean; mode: string }): { reply: NativeAutoReadReply; streaming: boolean; completed: boolean } {
  const message = input.row.tail;
  const parts = [...input.plan.activity, ...input.plan.inline].flatMap(n => n.kind === 'part' ? [n.part] : n.parts).filter(p => p.messageID === message.id);
  const excluded = message.role !== 'assistant' || !!message.error || input.plan.compaction || message.cards.some(c => c.type === 'compaction') || (message.content ?? []).some(p => p.type === 'compaction');
  let source = '';
  if (!excluded) {
    if (input.mode === 'final') {
      const idx = getSortedBodyPartIndex(parts.map(p => p.projection)), body = idx < 0 ? undefined : parts[idx];
      if (body && input.plan.inline.some(n => n.kind === 'part' && n.part.key === body.key)) source = text(body.source.text);
    } else source = parts.filter(p => p.source.type === 'text').map(p => text(p.source.text)).join('\n\n');
  }
  return { reply: { scope: input.scope, sessionID: input.sessionID, messageID: message.id, created: message.time?.created ?? 0, text: source }, streaming: !excluded && input.streaming, completed: !excluded && !input.streaming && message.time?.completed != null };
}
