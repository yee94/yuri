const MAX_BLOCKS = 256;
const MAX_OUTPUT_UNITS = 192 * 1024;
const MAX_TOOL_CONTENT = 32;
const MAX_TOOL_TEXT = 24 * 1024;
const TRUNCATED = '\n[Antigravity output truncated]';
const TOOL_STATUSES = new Set(['pending', 'in_progress', 'completed', 'failed']);
const PERMISSION_KINDS = new Set(['allow_once', 'reject_once']);
const TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);

export function projectModels(value) {
  if (!Array.isArray(value?.availableModels)) return null;
  const models = new Map();
  for (const item of value.availableModels.slice(0, 256)) {
    if (typeof item?.modelId !== 'string' || !/^[a-z0-9][a-z0-9_.:/-]{0,159}$/i.test(item.modelId)) continue;
    models.set(item.modelId, { id: item.modelId, name: normalizeTitle(item.name) || item.modelId });
  }
  return models.size ? { models: [...models.values()], currentModelId: models.has(value.currentModelId) ? value.currentModelId : null } : null;
}

export function normalizeTitle(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
}

export function projectCommands(value) {
  if (!Array.isArray(value)) return null;
  const commands = new Map();
  for (const item of value.slice(0, 256)) {
    if (typeof item?.name !== 'string' || !/^[a-z0-9][a-z0-9:_-]{0,95}$/i.test(item.name)) continue;
    commands.set(item.name, {
      name: item.name,
      description: typeof item.description === 'string' ? item.description.slice(0, 320) : '',
    });
  }
  return [...commands.values()];
}

function clip(value, limit) {
  return value.length <= limit ? value : value.slice(0, limit - TRUNCATED.length) + TRUNCATED;
}

function projectToolContent(content) {
  const projected = [];
  for (const entry of content.slice(0, MAX_TOOL_CONTENT)) {
    if (entry?.type === 'content' && entry.content?.type === 'text' && typeof entry.content.text === 'string') {
      projected.push({ type: 'text', text: clip(entry.content.text, MAX_TOOL_TEXT) });
    } else if (entry?.type === 'diff' && typeof entry.path === 'string' && entry.path && typeof entry.newText === 'string') {
      projected.push({
        type: 'diff', path: entry.path.slice(0, 4096), newText: clip(entry.newText, MAX_TOOL_TEXT),
        ...(typeof entry.oldText === 'string' ? { oldText: clip(entry.oldText, MAX_TOOL_TEXT) } : {}),
      });
    }
  }
  if (content.length > MAX_TOOL_CONTENT) projected.push({ type: 'text', text: TRUNCATED.trimStart() });
  return projected;
}

export function projectPermission(params) {
  if (!Array.isArray(params?.options) || params.options.length > 32) return null;
  const options = [];
  const ids = new Set();
  for (const option of params.options) {
    if (typeof option?.optionId !== 'string' || !option.optionId || option.optionId.length > 256 || ids.has(option.optionId)) return null;
    ids.add(option.optionId);
    if (!PERMISSION_KINDS.has(option.kind) || typeof option.name !== 'string' || !option.name.trim()) continue;
    options.push({ id: option.optionId, label: option.name.slice(0, 160), kind: option.kind });
  }
  const toolCall = params.toolCall ?? params.subject?.toolCall;
  return options.length ? { options, toolCall, title: normalizeTitle(params.title ?? toolCall?.title) || 'Antigravity' } : null;
}

export function createTurnProjection() {
  const blocks = [];
  const tools = new Map();
  let units = 0;
  let truncated = false;

  function showTruncation() {
    if (truncated) return false;
    truncated = true;
    blocks.push({ id: 'output-limit', kind: 'text', text: TRUNCATED.trimStart() });
    return true;
  }

  function append(kind, text) {
    if (truncated || !text) return false;
    const available = MAX_OUTPUT_UNITS - units;
    if (available === 0) return showTruncation();
    const tail = blocks.at(-1);
    const part = text.slice(0, available);
    if (tail?.kind === kind) {
      tail.text += part;
    } else {
      if (blocks.length >= MAX_BLOCKS) return showTruncation();
      blocks.push({ id: `block-${blocks.length + 1}`, kind, text: part });
    }
    units += part.length;
    if (part.length < text.length) showTruncation();
    return true;
  }

  function updateTool(update) {
    const toolId = update?.toolCallId;
    if (typeof toolId !== 'string' || !toolId || toolId.length > 256) return false;
    let entry = tools.get(toolId);
    const isNew = !entry;
    if (isNew) {
      if (truncated || blocks.length >= MAX_BLOCKS || units >= MAX_OUTPUT_UNITS) return showTruncation();
      const block = { id: `block-${blocks.length + 1}`, kind: 'tool' };
      entry = { block, contentKey: '', contentUnits: 0 };
      tools.set(toolId, entry);
      blocks.push(block);
    }
    const { block } = entry;
    const title = normalizeTitle(update.title) || undefined;
    const status = TOOL_STATUSES.has(update.status) ? update.status : undefined;
    let changed = isNew;
    if (TOOL_KINDS.has(update.kind) && update.kind !== block.toolKind) {
      block.toolKind = update.kind;
      changed = true;
    }
    if (title !== undefined && title !== block.title) {
      block.title = title;
      changed = true;
    }
    if (status !== undefined && status !== block.status) {
      block.status = status;
      changed = true;
    }
    if (Array.isArray(update.content)) {
      const next = projectToolContent(update.content);
      let key = JSON.stringify(next);
      const available = MAX_OUTPUT_UNITS - units + entry.contentUnits;
      let safeContent = next;
      if (key.length > available) {
        safeContent = [{ type: 'text', text: TRUNCATED.trimStart() }];
        key = JSON.stringify(safeContent);
        if (key.length > available) return showTruncation() || changed;
      }
      if (key !== entry.contentKey) {
        block.content = safeContent;
        units += key.length - entry.contentUnits;
        entry.contentKey = key;
        entry.contentUnits = key.length;
        changed = true;
      }
    }
    return changed;
  }

  return {
    blocks,
    updateTool,
    update(update) {
      const type = update?.sessionUpdate;
      if (type === 'tool_call') return updateTool(update);
      if (type === 'tool_call_update') return tools.has(update.toolCallId) && updateTool(update);
      const content = update?.content;
      if (content?.type !== 'text' || typeof content.text !== 'string') return false;
      if (type === 'agent_message_chunk') return append('text', content.text);
      if (type === 'agent_thought_chunk') return append('thought', content.text);
      return false;
    },
  };
}
