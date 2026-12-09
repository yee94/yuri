import { list, record, text, type Attachment, type Row } from './model';
import { restoreNativeComposer, type ComposerRestorationSource, type RestoredComposer } from './composer-restoration';

export type RequeuePromptBody = {
  text: string;
  delivery: 'queue';
  files?: Array<{ uri: string; name?: string; description?: string; mention?: { start: number; end: number; text: string } }>;
  agents?: Array<{ name: string; mention?: { start: number; end: number; text: string } }>;
  skills?: Array<{ id: string; mention?: { start: number; end: number; text: string } }>;
  metadata?: Record<string, unknown>;
};

export type InboxReorderPlan = {
  targetQueue: Row[];
  reorderedAll: Row[];
  toMove: Row[];
};

function validMention(value: unknown): { start: number; end: number; text: string } | undefined {
  const m = record(value);
  if (typeof m.start === 'number' && Number.isFinite(m.start) && typeof m.end === 'number' && Number.isFinite(m.end) && typeof m.text === 'string') {
    return { start: m.start, end: m.end, text: m.text };
  }
  return undefined;
}

/**
 * Plans a queue-only reorder and computes the minimal suffix of items that must
 * be re-enqueued so OpenCode's monotonic `enqueued_seq` matches the target order.
 * Non-`queue` rows (e.g. `steer`) stay anchored in their existing slots.
 */
export function planInboxReorder(items: readonly Row[], activeID: string, overID: string): InboxReorderPlan | null {
  if (!activeID || !overID || activeID === overID) return null;
  const queueRows = items.filter(i => i.delivery === 'queue' && text(i.id));
  if (queueRows.length < 2) return null;
  const from = queueRows.findIndex(i => text(i.id) === activeID);
  const to = queueRows.findIndex(i => text(i.id) === overID);
  if (from < 0 || to < 0 || from === to) return null;

  const targetQueue = [...queueRows];
  const [moved] = targetQueue.splice(from, 1);
  targetQueue.splice(to, 0, moved!);

  const originalIndex = new Map(queueRows.map((item, idx) => [text(item.id), idx]));
  let keepCount = 0;
  let lastOrigIdx = -1;
  for (const item of targetQueue) {
    const origIdx = originalIndex.get(text(item.id)) ?? -1;
    if (origIdx > lastOrigIdx) {
      keepCount++;
      lastOrigIdx = origIdx;
    } else {
      break;
    }
  }
  const toMove = targetQueue.slice(keepCount);
  if (toMove.length === 0) return null;

  let cursor = 0;
  const reorderedAll = items.map(item => (item.delivery === 'queue' && text(item.id) ? targetQueue[cursor++]! : item));
  return { targetQueue, reorderedAll, toMove };
}

/** Losslessly converts an authoritative queued inbox item into a POST /prompt requeue payload. */
export function inboxRequeueBody(item: Row): RequeuePromptBody {
  const payload = record(item.payload);
  if (typeof payload.text !== 'string') throw new Error('Invalid queued input');
  if (payload.files !== undefined && !Array.isArray(payload.files)) throw new Error('Invalid queued attachment list');
  const files = list(payload.files).map(file => {
    const src = record(file.source);
    const directUri = text(file.uri) || (src.type === 'uri' ? text(src.uri) : '');
    const inlineData = typeof file.data === 'string' && file.data.length > 0 ? file.data : '';
    const mime = text(file.mime);
    const uri = directUri || (inlineData && mime ? `data:${mime};base64,${inlineData}` : '');
    if (!uri) throw new Error('此附件缺少可恢复的数据源，无法安全调整队列顺序');
    const name = text(file.name);
    const description = text(file.description);
    const mention = validMention(file.mention);
    return {
      uri,
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      ...(mention ? { mention } : {}),
    };
  });
  const agents = list(payload.agents).map(agent => {
    const name = text(agent.name);
    if (!name) throw new Error('Invalid queued agent reference');
    const mention = validMention(agent.mention);
    return { name, ...(mention ? { mention } : {}) };
  });
  const skills = list(payload.skills).map(skill => {
    const id = text(skill.id);
    if (!id) throw new Error('Invalid queued skill reference');
    const mention = validMention(skill.mention);
    return { id, ...(mention ? { mention } : {}) };
  });
  const metadata = payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
    ? (payload.metadata as Record<string, unknown>)
    : undefined;
  return {
    text: payload.text,
    delivery: 'queue',
    ...(files.length ? { files } : {}),
    ...(agents.length ? { agents } : {}),
    ...(skills.length ? { skills } : {}),
    ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
  };
}

/** Editing is a durable draft transfer + DELETE, never a fictional PATCH text. */
export function inboxDraft(item: Row, context: Pick<ComposerRestorationSource, 'directory' | 'sessions'>): RestoredComposer {
  const payload = record(item.payload);
  if (typeof payload.text !== 'string') throw new Error('Invalid queued input');
  // Web stamps the send selection on every prompt; the next send chooses its own. Anything else would be lost.
  if (Object.keys(record(payload.metadata)).some(key => !['agent', 'variant', 'model'].includes(key))
    || list(payload.skills).some(skill => !payload.text!.toString().includes(`[skill:${text(skill.id)}]`))) throw new Error('此队列包含尚不支持编辑的结构化附件；可取消或立即发送');
  if (payload.files !== undefined && !Array.isArray(payload.files)) throw new Error('Invalid queued attachment list');
  const files = list(payload.files).map(file => {
    const src = record(file.source), uri = text(file.uri) || (src.type === 'uri' ? text(src.uri) : '');
    if (!uri || /^data:/i.test(uri)) throw new Error('此附件缺少可恢复的文件引用，不能安全编辑队列');
    return { uri, name: text(file.name), mime: text(file.mime) || 'application/octet-stream' };
  });
  return restoreNativeComposer({ ...context, text: payload.text, files, agents: list(payload.agents) });
}
