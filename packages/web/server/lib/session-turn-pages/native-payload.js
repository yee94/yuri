/** HTTP-only projection of provider replay data. Business input/output is opaque. */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const withoutNative = (value) => {
  if (!isRecord(value) || !Object.hasOwn(value, 'native')) return value;
  const next = { ...value };
  delete next.native;
  return next;
};

const deferredOutputTools = new Set(['read', 'grep', 'glob', 'list', 'webfetch']);
const largeToolOutput = 16 * 1024;

const deferToolOutput = (part) => {
  if (!isRecord(part) || part.type !== 'tool' || !deferredOutputTools.has(part.name ?? part.tool)
    || !isRecord(part.state) || part.state.status !== 'completed') return part;
  const { output, content, ...state } = part.state;
  const outputLength = typeof output === 'string' ? output.length : 0;
  const contentLength = Array.isArray(content) ? content.reduce((size, item) => size + (typeof item?.text === 'string' ? item.text.length : 0), 0) : 0;
  if (outputLength + contentLength < largeToolOutput) return part;
  return { ...part, slim: true, state };
};

const projectMessage = (value, deferOutput) => {
  if (!isRecord(value)) return value;
  let next = withoutNative(value);
  const info = isRecord(value.info) ? value.info : value;
  const completed = info.time?.completed;
  const projectOutput = deferOutput && (info.type ?? info.role) === 'assistant'
    && typeof completed === 'number' && Number.isFinite(completed) && completed > 0;
  if (Array.isArray(value.content)) {
    const content = value.content.map(part => {
      const projected = withoutNative(part);
      return projectOutput ? deferToolOutput(projected) : projected;
    });
    if (content.some((item, index) => item !== value.content[index])) next = { ...next, content };
  }
  if (projectOutput && Array.isArray(value.parts)) {
    const parts = value.parts.map(deferToolOutput);
    if (parts.some((item, index) => item !== value.parts[index])) next = { ...next, parts };
  }
  // Exact responses may already wrap the message in { info, parts }.
  if (isRecord(value.info)) {
    const info = projectMessage(value.info, deferOutput);
    if (info !== value.info) next = { ...next, info };
  }
  return next;
};

/** Strip replay fields and optionally defer large tool output; preserve envelope/cursors. */
export const stripSessionMessageNativePayload = (payload, deferOutput = false) => {
  if (Array.isArray(payload)) {
    const next = payload.map(message => projectMessage(message, deferOutput));
    return next.some((item, index) => item !== payload[index]) ? next : payload;
  }
  if (!isRecord(payload)) return payload;
  if (Array.isArray(payload.data)) {
    const data = stripSessionMessageNativePayload(payload.data, deferOutput);
    return data === payload.data ? payload : { ...payload, data };
  }
  return projectMessage(payload, deferOutput);
};
