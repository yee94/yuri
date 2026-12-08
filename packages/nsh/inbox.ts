import { list, record, text, type Attachment, type Row } from './model';
import { restoreNativeComposer, type ComposerRestorationSource, type RestoredComposer } from './composer-restoration';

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
