import { list, messagesFrom, record, text, type Row } from './model';
import { getAssistantMessagePreview } from '../ui/src/components/assistants/assistantMessagePreview';

export type AssistantWire = (path: string, method?: string, body?: unknown) => Promise<unknown>;
export type AssistantFence = { current: () => boolean; request: AssistantWire };
const base = '/api/yuri/assistants';
export const assistantURL = (id: string, suffix = '') => `${base}/${encodeURIComponent(id)}${suffix}`;
export const assertAssistantScope = (fence: AssistantFence) => { if (!fence.current()) throw new Error('runtime_stale'); };
export const snapshotBots = (snapshot: Row) => list(snapshot.assistants);

export async function assistantRequest(fence: AssistantFence, path: string, method = 'GET', body?: unknown): Promise<Row> {
  assertAssistantScope(fence);
  const value = record(await fence.request(path, method, body));
  assertAssistantScope(fence);
  if (value.ok === false || value.failed === true || value.partial === true) throw new Error(text(value.message) || text(value.error) || 'invalid_response');
  return value;
}

/** Admission is checked in the operation, not merely by disabling a control. Host permissions remain authoritative. */
export async function admitAssistantMutation(fence: AssistantFence) {
  const cap = await assistantRequest(fence, `${base}/capability`);
  if (cap.supported !== true || cap.enabled !== true) throw new Error('assistant_disabled');
  return cap;
}

export async function readAssistantSnapshot(fence: AssistantFence) {
  const snap = await assistantRequest(fence, `${base}/snapshot`);
  if (!Array.isArray(snap.assistants) || !Number.isSafeInteger(snap.revision) || typeof snap.enabled !== 'boolean'
    || snap.assistants.some(v => !text(record(v).id) || !Number.isSafeInteger(record(v).revision))
    || new Set(snap.assistants.map(v => text(record(v).id))).size !== snap.assistants.length) throw new Error('invalid_response');
  return snap;
}

export async function mutateAssistant(fence: AssistantFence, bot: Row, patch: Row | null) {
  if (!text(bot.id) || !Number.isSafeInteger(bot.revision)) throw new Error('revision_conflict');
  await admitAssistantMutation(fence);
  const res = await assistantRequest(fence, assistantURL(text(bot.id)), patch ? 'PATCH' : 'DELETE', { ...patch, expectedRevision: bot.revision });
  if (patch ? res.id !== bot.id || !Number.isSafeInteger(res.revision) : res.assistantID !== bot.id || typeof res.tombstoneAt !== 'number') throw new Error('invalid_response');
  return res;
}

/** Explicit transcript wipe, not a new OpenCode session and not a memory reset. */
export async function clearAssistantHistory(fence: AssistantFence, bot: Row) {
  if (!text(bot.id)) throw new Error('invalid_response');
  await admitAssistantMutation(fence);
  const res = await assistantRequest(fence, assistantURL(text(bot.id), '/contact/reset'), 'POST');
  if (res.assistantID !== bot.id || res.reset !== true || res.historyCleared !== true || !Number.isSafeInteger(res.generation) || Number(res.generation) < 0) throw new Error('invalid_response');
  return res;
}

const fallbackKinds = new Set(['image', 'file', 'session', 'assistant', 'schedule']);
export function assistantPreview(bot: Row, label: Parameters<typeof getAssistantMessagePreview>[1]) {
  const preview = record(bot.latestMessagePreview), kind = preview.fallbackKind;
  return getAssistantMessagePreview({ text: text(preview.text), fallbackKind: typeof kind === 'string' && fallbackKinds.has(kind) ? kind as 'image' | 'file' | 'session' | 'assistant' | 'schedule' : null }, label);
}

export function assistantContacts(bots: Row[]) {
  let pinned: Row | undefined;
  for (const bot of bots) if (typeof bot.pinnedAt === 'number' && (!pinned || bot.pinnedAt > Number(pinned.pinnedAt))) pinned = bot;
  const time = (bot: Row) => typeof record(bot.latestMessagePreview).createdAt === 'number' ? Number(record(bot.latestMessagePreview).createdAt) : -Infinity;
  return { pinned, others: bots.filter(b => b !== pinned).sort((a, b) => time(b) - time(a)) };
}

/** Catalog order as rendered; positional shortcuts must index into this, not the raw snapshot. */
export function orderedAssistants(bots: Row[]) {
  const { pinned, others } = assistantContacts(bots);
  return pinned ? [pinned, ...others] : others;
}

export async function markAssistantCatalogRead(fence: AssistantFence, bots: Row[]) {
  await admitAssistantMutation(fence);
  const targets = bots.filter(b => Number(b.unreadCount) > 0 && typeof record(b.readTip).generation === 'number');
  let failed = 0;
  for (let i = 0; i < targets.length; i += 4) {
    assertAssistantScope(fence);
    const results = await Promise.allSettled(targets.slice(i, i + 4).map(b => assistantRequest(fence, assistantURL(text(b.id), '/contact/read'), 'POST', { ...record(b.readTip) })));
    assertAssistantScope(fence);
    failed += results.filter(r => r.status === 'rejected').length;
  }
  return failed;
}

const pairKey = (projectId: unknown, taskId: unknown) => JSON.stringify([projectId, taskId]);

/** Unresolved mapped tasks are not authoritative empty success. Keep prior valid rows visible. */
export function assistantScheduledTasks(page: Row, previous: Row[] = []) {
  if (!Array.isArray(page.tasks)) throw new Error('invalid_response');
  const rows: Row[] = list(page.tasks).map(e => ({ ...e, projectId: typeof e.projectID === 'string' ? e.projectID : e.projectId }));
  const valid = rows.filter(e => {
    const task = record(e.task), exec = record(task.execution);
    // projectId '' identifies a global script task.
    return typeof e.projectId === 'string' && !!text(task.id) && typeof task.name === 'string' && typeof task.enabled === 'boolean' && ['daily', 'weekly', 'once', 'cron'].includes(text(record(task.schedule).kind)) && (exec.kind === 'script' ? typeof exec.source === 'string' : ['prompt', 'providerID', 'modelID'].every(k => typeof exec[k] === 'string'));
  });
  const incomplete = valid.length !== rows.length, idOf = (e: Row) => pairKey(e.projectId, record(e.task).id), known = new Set(valid.map(idOf));
  const tasks = [...valid, ...(incomplete ? previous.filter(e => !known.has(idOf(e))) : [])].sort((l, r) => {
    const a = record(l.task), b = record(r.task);
    return a.enabled !== b.enabled ? (a.enabled ? -1 : 1) : text(a.name).localeCompare(text(b.name));
  });
  return { tasks, incomplete };
}

/** Same old-Host recovery as Web: contact schedule cards identify actual global tasks. */
export function assistantScheduledFallback(contact: Row, global: Row, previous: Row[] = []) {
  if (!Array.isArray(global.tasks) || global.tasks.some(e => typeof record(e).projectId !== 'string' || !text(record(record(e).task).id)) || global.failedProjectIds !== undefined && (!Array.isArray(global.failedProjectIds) || global.failedProjectIds.some(id => typeof id !== 'string'))) throw new Error('invalid_response');
  const refs = messagesFrom(contact, true).messages.flatMap(m => m.cards).filter(c => c.cardType === 'schedule' && typeof c.projectID === 'string' && text(c.taskID));
  const ids = new Set(refs.map(c => pairKey(c.projectID, c.taskID))), failedIDs = Array.isArray(global.failedProjectIds) ? global.failedProjectIds.filter((id): id is string => typeof id === 'string') : [];
  const tasks = list(global.tasks).filter(e => ids.has(pairKey(e.projectId, record(e.task).id)) && !failedIDs.includes(text(e.projectId)));
  return assistantScheduledTasks({ tasks: [...tasks, ...refs.filter(c => failedIDs.includes(text(c.projectID))).map(c => ({ projectID: c.projectID, taskID: c.taskID, task: null }))] }, previous);
}
