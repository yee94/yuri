import type { OpenCode } from '@opencode/client';
import { classifyUpstreamMessageTail } from '../automation/scheduled-tasks.ts';
import type { SessionWaitSnapshot } from './session-wait.ts';

export async function observeSessionForWait(
  api: ReturnType<typeof OpenCode.make>,
  extractMessageText: (entry: Record<string, unknown>) => string,
  sessionID: string,
  sinceMessageID?: string,
  signal?: AbortSignal,
): Promise<SessionWaitSnapshot> {
  const options = { signal };
  const [active, permissions, forms] = await Promise.all([
    api.session.active(options),
    api.permission.list({ sessionID }, options),
    api.session.form.list({ sessionID }, options),
  ]);
  if (
    !active || typeof active !== 'object' || Array.isArray(active) ||
    Object.values(active).some((state) => state?.type !== 'running') ||
    !Array.isArray(permissions) || !Array.isArray(forms) ||
    [...permissions, ...forms].some((item) => !item?.id || !item.sessionID)
  ) {
    throw new Error('Invalid OpenCode session state');
  }

  const permission = permissions.find((item) => item.sessionID === sessionID);
  if (permission) {
    return {
      status: 'waiting_input', settled: false,
      pendingRequest: { kind: 'permission', id: permission.id, summary: permission.message || permission.action || 'Permission requested' },
    };
  }
  // The built-in engine also exposes questions without metadata through this endpoint.
  const form = forms.find((item) => item.sessionID === sessionID &&
    (item.metadata?.kind === 'question' || item.metadata?.kind === undefined));
  if (form) {
    return {
      status: 'waiting_input', settled: false,
      pendingRequest: { kind: 'question', id: form.id, summary: form.title || 'Question pending' },
    };
  }
  if (Object.hasOwn(active, sessionID)) return { status: 'running', settled: false };

  const { data, cursor } = await api.message.list({ sessionID, order: 'desc', limit: 20 }, options);
  if (!Array.isArray(data)) throw new Error('Invalid OpenCode message page');
  // A cursor alone cannot prove that a queued prompt precedes the visible replies.
  let end = sinceMessageID ? data.findIndex((message) => message.id === sinceMessageID) : data.length;
  const idle = { status: 'idle', settled: false } as const;
  // Tool-heavy turns may span many pages. Keep only the newest output while verifying the boundary.
  const seen = new Set<string>();
  let next = cursor?.next;
  while (end < 0 && next && !seen.has(next) && seen.size < 50) {
    seen.add(next);
    const page = await api.message.list({ sessionID, cursor: next, limit: 100 }, options);
    if (!Array.isArray(page.data)) throw new Error('Invalid OpenCode message page');
    if (page.data.some(message => message.id === sinceMessageID)) end = data.length;
    next = page.cursor?.next;
  }
  if (end <= 0) return idle;
  const tail = data.slice(0, end);
  const state = classifyUpstreamMessageTail(tail);
  if (!state.settled) return idle;

  const reply = tail.find((message, index) =>
    (index > 0 && message.type === 'idle') || message.type === 'assistant' || message.type === 'user',
  );
  const assistant = reply?.type === 'assistant' ? reply : undefined;
  return {
    status: state.status === 'succeeded' ? 'completed' : 'failed',
    settled: true,
    messageID: assistant?.id,
    lastReply: assistant && extractMessageText(assistant),
    error: state.error,
  };
}
