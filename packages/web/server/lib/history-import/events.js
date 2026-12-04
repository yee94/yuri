// Reader/normalization adaptations from Agent Connect (MIT), commit
// 42287c14a8fd381bc7ef7a96076a5cba5b4d75f6. See AGENT_CONNECT_LICENSE.
import { createHash } from 'node:crypto';

export const digest = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export const timestamp = (value, fallback = 0) => {
  const number = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
};
export const textOf = (value) => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => textOf(part?.text ?? part?.content ?? '')).filter(Boolean).join('\n');
  return value == null ? '' : JSON.stringify(value);
};

const metadataTagNames = [
  'system-reminder', 'system_reminder', 'timestamp', 'ide_opened_file', 'ide_selection',
  'local-command-caveat', 'local-command-stdout', 'command-name', 'command-message', 'command-args',
  'manually_attached_skills', 'image_files', 'uploaded_documents', 'cursor_commands',
  'attached_files', 'open_and_recently_viewed_files', 'git_status', 'recommended_plugins',
  'codex_internal_context', 'external_codex_apps_open_page', 'in-app-browser-context',
  'environment_context', 'additional_context', 'user_instructions', 'skill', 'collaboration_mode',
  'turn_aborted', 'subagent_notification', 'internal_model_context', 'user_shell_command',
  'app-context', 'codex_apps_client_time_context', 'user_info',
];
const metadataBlockPattern = new RegExp(`<(?:${metadataTagNames.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?(?:<\\/(?:${metadataTagNames.join('|')})>|$)`, 'gi');

export function cleanTitleText(text) {
  if (typeof text !== 'string' || !text) return '';
  const query = text.match(/<user_query(?:\s[^>]*)?>([\s\S]*?)<\/user_query>/i);
  const candidate = query?.[1] ?? text;
  const cleaned = candidate
    .replace(metadataBlockPattern, ' ')
    .replace(/^\s*\[Image\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 100);
}

export function deriveFallbackTitle(events, fallbackID) {
  for (const event of events) {
    if (event.kind !== 'user') continue;
    const candidate = cleanTitleText(event.text);
    if (candidate) return candidate;
  }
  return String(fallbackID);
}

export function toNativeTransfer(session, directory, sessionID, provenance, parentID) {
  const model = { providerID: 'imported', id: 'historical' };
  const messages = session.events.map((event, index) => {
    const id = `msg_${digest(`${sessionID}:${index}`).slice(0, 32)}`;
    const time = { created: event.time };
    if (event.kind === 'user') return { type: 'user', id, time, text: event.text ?? '', ...(event.files?.length ? { files: event.files } : {}) };
    const text = event.kind === 'tool' ? `[Historical tool: ${event.name ?? 'unknown'}${event.incomplete ? ' — unfinished' : ''}]\nInput: ${textOf(event.input)}\nOutput: ${event.output ?? ''}` : event.text ?? '';
    return { type: 'assistant', id, time: { ...time, completed: event.time }, agent: 'build', model,
      content: [{ type: event.kind === 'thinking' ? 'reasoning' : 'text', text }], finish: 'stop' };
  });
  const created = session.events[0]?.time ?? 0;
  const updated = session.events.reduce((latest, event) => Math.max(latest, event.time), created);
  return {
    location: { directory },
    info: { id: sessionID, projectID: 'imported', location: { directory }, title: session.title,
      ...(parentID ? { parentID } : {}), cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created, updated }, metadata: { historyImport: provenance } },
    messages,
  };
}
