import { decodeNativeGoal } from './chat-goal-model';
import { eventSessionID, record, type RuntimeEvent } from './model';
import { notificationEventIdentifier, notificationIdentifier } from './notification-core';

export type NotificationGlobalAuthority =
  | { domain: 'session'; kind: 'completion' | 'error' | 'question' | 'permission' | 'goal'; id: string; directory: string; eventID: string }
  | { domain: 'assistant'; signal: 'spoken' | 'complete' | 'error' | 'cancelled'; id: string; eventID: string };

/** Length-delimited, injective namespace; never truncate/hash distinct domain identities into one ID. */
function identity(namespace: string, ...parts: string[]): string | null {
  if (!parts.every(notificationIdentifier)) return null;
  const key = ['n', namespace, ...parts.map(p => `${p.length}_${p}`)].join('_');
  return notificationEventIdentifier(key) ? key : null;
}
function uniqueIdentifier(...values: unknown[]): string | null {
  const present = values.filter(v => v !== undefined);
  return present.length && present.every(notificationIdentifier) && present.every(v => v === present[0]) ? present[0] as string : null;
}
const sessionAuth = (kind: 'completion' | 'error' | 'question' | 'permission' | 'goal', id: string | null, reqID: string | null, directory: string): NotificationGlobalAuthority | null => {
  const eventID = id && reqID ? identity(kind, id, reqID) : null;
  return eventID && id ? { domain: 'session', kind, id, directory, eventID } : null;
};

/** Parsed live global contracts only. No GET/history/status projection, text retention or transport. */
export function notificationGlobalAuthority(event: RuntimeEvent): NotificationGlobalAuthority | null {
  if (event.key !== 'global') return null;
  const { body, type, directory } = event;
  if (type === 'session.execution.succeeded' || type === 'session.execution.failed') {
    return notificationIdentifier(event.id) ? sessionAuth(type === 'session.execution.succeeded' ? 'completion' : 'error', eventSessionID(event), event.id, directory) : null;
  }
  if (type === 'question.asked' || type === 'form.created' || type === 'permission.asked') {
    // Host runtime.js readNotificationEventFields accepts legacy questions and v2 data.form.
    const form = type === 'form.created' ? record(body.form ?? body) : {};
    if ((type === 'form.created' && (!Array.isArray(form.fields) || !form.fields.length)) || (type === 'question.asked' && (!Array.isArray(body.questions) || !body.questions.length))) return null;
    const reqFields = [body.id, body.requestID, body.requestId, form.id];
    const reqID = reqFields.some(v => v !== undefined) ? uniqueIdentifier(...reqFields) : uniqueIdentifier(event.id);
    return sessionAuth(type === 'permission.asked' ? 'permission' : 'question', uniqueIdentifier(body.sessionID, body.sessionId, form.sessionID), reqID, directory);
  }
  if (type === 'rpc.opencode.goal.changed') {
    // Reuse the production Goal.State decoder; updatedAt or an SSE replay is not a new Goal.
    try { const goal = decodeNativeGoal(body.goal); return goal?.status === 'complete' ? sessionAuth('goal', uniqueIdentifier(body.sessionID), goal.id, directory) : null; } catch { return null; }
  }
  if (type === 'yuri:contact-bubble-delta' || type === 'yuri:contact-turn-end') {
    if (type === 'yuri:contact-bubble-delta' && body.done !== true) return null;
    const id = uniqueIdentifier(body.assistantID), turnID = uniqueIdentifier(body.turnID), eventID = id && turnID ? identity('assistant', id, turnID) : null;
    if (!id || !eventID || typeof body.occurredAt !== 'number' || !Number.isFinite(body.occurredAt) || body.occurredAt < 0) return null;
    if (type === 'yuri:contact-bubble-delta') {
      // The current harness publishes a complete public bubble in delta with done:true.
      // Streaming tokens and empty markers cannot establish a spoken result.
      return body.done === true && typeof body.delta === 'string' && body.delta.trim() && Number.isSafeInteger(body.bubbleIndex) && (body.bubbleIndex as number) >= 0 ? { domain: 'assistant', signal: 'spoken', id, eventID } : null;
    }
    return body.status === 'complete' || body.status === 'error' || body.status === 'cancelled' ? { domain: 'assistant', signal: body.status, id, eventID } : null;
  }
  // scheduled-task-ran lacks runID, manual reason and the Assistant result-review decision.
  // yuri:notification also drops turn/run identity. Neither is a safe automatic adapter.
  return null;
}
