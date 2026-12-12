import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { SkillSessionClient } from './skill-caller.ts';

export const importSessionOperations = ['import-session'] as const;

const MAX_ITEMS = 50_000;
const ALLOWED_KEYS = new Set([
  'directory',
  'title',
  'source',
  'sourceId',
  'parentID',
  'registerProject',
  'messages',
  'events',
]);
const MESSAGE_ROLES = new Set(['user', 'assistant', 'system']);
const EVENT_KINDS = new Set(['user', 'assistant-text', 'thinking', 'tool', 'marker']);

const METADATA_TAG_NAMES = [
  'system-reminder', 'system_reminder', 'timestamp', 'ide_opened_file', 'ide_selection',
  'local-command-caveat', 'local-command-stdout', 'command-name', 'command-message', 'command-args',
  'manually_attached_skills', 'image_files', 'uploaded_documents', 'cursor_commands',
  'attached_files', 'open_and_recently_viewed_files', 'git_status', 'recommended_plugins',
  'codex_internal_context', 'external_codex_apps_open_page', 'in-app-browser-context',
  'environment_context', 'additional_context', 'user_instructions', 'skill', 'collaboration_mode',
  'turn_aborted', 'subagent_notification', 'internal_model_context', 'user_shell_command',
  'app-context', 'codex_apps_client_time_context', 'user_info',
];
const METADATA_BLOCK_PATTERN = new RegExp(
  `<(?:${METADATA_TAG_NAMES.join('|')})(?:\\s[^>]*)?>[\\s\\S]*?(?:<\\/(?:${METADATA_TAG_NAMES.join('|')})>|$)`,
  'gi',
);

const digest = (value: unknown): string =>
  createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

const timestamp = (value: unknown, fallback = 0): number => {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(num) && num >= 0 ? num : fallback;
};

const textOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (part && typeof part === 'object') {
          const rec = part as Record<string, unknown>;
          return textOf(rec.text ?? rec.content ?? '');
        }
        return textOf(part);
      })
      .filter(Boolean)
      .join('\n');
  }
  return value == null ? '' : JSON.stringify(value);
};

function cleanTitleText(text: unknown): string {
  if (typeof text !== 'string' || !text) return '';
  const query = text.match(/<user_query(?:\s[^>]*)?>([\s\S]*?)<\/user_query>/i);
  const candidate = query?.[1] ?? text;
  const cleaned = candidate
    .replace(METADATA_BLOCK_PATTERN, ' ')
    .replace(/^\s*\[Image\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 100);
}

interface NormalizedImportEvent {
  readonly kind: 'user' | 'assistant-text' | 'thinking' | 'tool' | 'marker';
  readonly text?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly output?: string;
  readonly incomplete?: boolean;
  readonly isError?: boolean;
  readonly time: number;
}

function deriveFallbackTitle(events: ReadonlyArray<NormalizedImportEvent>, fallbackID: string): string {
  for (const event of events) {
    if (event.kind !== 'user') continue;
    const candidate = cleanTitleText(event.text);
    if (candidate) return candidate;
  }
  return String(fallbackID);
}

function toNativeTransfer(
  session: {
    readonly id: string;
    readonly title: string;
    readonly directory: string;
    readonly parentID?: string;
    readonly events: ReadonlyArray<NormalizedImportEvent>;
  },
  directory: string,
  sessionID: string,
  provenance: Record<string, unknown>,
  parentID?: string,
) {
  const model = { providerID: 'imported', id: 'historical' };
  const messages = session.events.map((event, index) => {
    const id = `msg_${digest(`${sessionID}:${index}`).slice(0, 32)}`;
    const time = { created: event.time };
    if (event.kind === 'user') {
      return { type: 'user', id, time, text: event.text ?? '' };
    }
    const text =
      event.kind === 'tool'
        ? `[Historical tool: ${event.name ?? 'unknown'}${event.incomplete ? ' — unfinished' : ''}]\nInput: ${textOf(event.input)}\nOutput: ${event.output ?? ''}`
        : event.text ?? '';
    return {
      type: 'assistant',
      id,
      time: { ...time, completed: event.time },
      agent: 'build',
      model,
      content: [{ type: event.kind === 'thinking' ? 'reasoning' : 'text', text }],
      finish: 'stop',
    };
  });
  const created = session.events[0]?.time ?? 0;
  const updated = session.events.reduce((latest, event) => Math.max(latest, event.time), created);
  return {
    location: { directory },
    info: {
      id: sessionID,
      projectID: 'imported',
      location: { directory },
      title: session.title,
      ...(parentID ? { parentID } : {}),
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created, updated },
      metadata: { historyImport: provenance },
    },
    messages,
  };
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const isSessionNotFound = (error: unknown): boolean => {
  const e = error as { status?: number; response?: { status?: number }; _tag?: string } | null;
  return (
    e?.status === 404
    || e?.response?.status === 404
    || e?._tag === 'SessionNotFoundError'
    || e?._tag === 'Session.NotFoundError'
  );
};
const hasControlChars = (value: string) => /[\x00-\x1f]/.test(value);
const failWith = (code: string, message?: string) => Object.assign(new Error(message || code), { code });

export function validImportSessionInput(input: unknown, remote = false): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => !ALLOWED_KEYS.has(key))) return false;
  if (
    typeof record.directory !== 'string'
    || !record.directory.trim()
    || record.directory.length > 4096
    || hasControlChars(record.directory)
    || !(remote ? path.posix.isAbsolute(record.directory.trim()) || path.win32.isAbsolute(record.directory.trim()) : path.isAbsolute(record.directory.trim()))
  ) {
    return false;
  }
  if (record.title !== undefined && (typeof record.title !== 'string' || record.title.length > 500 || /\x00/.test(record.title))) {
    return false;
  }
  if (record.source !== undefined && (typeof record.source !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(record.source.trim()))) {
    return false;
  }
  if (
    record.sourceId !== undefined
    && (typeof record.sourceId !== 'string' || !record.sourceId.trim() || record.sourceId.length > 256 || hasControlChars(record.sourceId))
  ) {
    return false;
  }
  if (
    record.parentID !== undefined
    && (typeof record.parentID !== 'string' || !record.parentID.trim() || record.parentID.length > 256 || hasControlChars(record.parentID))
  ) {
    return false;
  }
  if (record.registerProject !== undefined && typeof record.registerProject !== 'boolean') return false;

  const hasMessages = record.messages !== undefined;
  const hasEvents = record.events !== undefined;
  if (hasMessages === hasEvents) return false;
  const items = hasMessages ? record.messages : record.events;
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) return false;

  if (hasMessages) {
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const msg = item as Record<string, unknown>;
      if (typeof msg.role !== 'string' || !MESSAGE_ROLES.has(msg.role)) return false;
      if (msg.text !== undefined && typeof msg.text !== 'string') return false;
      if (msg.thinking !== undefined && typeof msg.thinking !== 'string') return false;
      if (msg.time !== undefined && typeof msg.time !== 'number' && typeof msg.time !== 'string') return false;
      if (msg.tools !== undefined) {
        if (!Array.isArray(msg.tools) || msg.tools.length > 200) return false;
        for (const tool of msg.tools) {
          if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return false;
          const t = tool as Record<string, unknown>;
          if (typeof t.name !== 'string' || !t.name.trim() || t.name.length > 256) return false;
          if (t.output !== undefined && typeof t.output !== 'string') return false;
          if (t.incomplete !== undefined && typeof t.incomplete !== 'boolean') return false;
          if (t.isError !== undefined && typeof t.isError !== 'boolean') return false;
        }
      }
    }
    return true;
  }

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const ev = item as Record<string, unknown>;
    if (typeof ev.kind !== 'string' || !EVENT_KINDS.has(ev.kind)) return false;
    if (ev.text !== undefined && typeof ev.text !== 'string') return false;
    if (ev.time !== undefined && typeof ev.time !== 'number' && typeof ev.time !== 'string') return false;
    if (ev.kind === 'tool') {
      if (typeof ev.name !== 'string' || !ev.name.trim() || ev.name.length > 256) return false;
      if (ev.output !== undefined && typeof ev.output !== 'string') return false;
      if (ev.incomplete !== undefined && typeof ev.incomplete !== 'boolean') return false;
      if (ev.isError !== undefined && typeof ev.isError !== 'boolean') return false;
    }
  }
  return true;
}

function normalizeEvents(input: Record<string, unknown>): NormalizedImportEvent[] {
  const events: NormalizedImportEvent[] = [];
  const baseTime = Date.now();
  if (Array.isArray(input.messages)) {
    for (let index = 0; index < input.messages.length; index++) {
      const msg = input.messages[index] as Record<string, unknown>;
      const time = msg.time !== undefined ? timestamp(msg.time, baseTime + index) : baseTime + index;
      if (msg.role === 'user') {
        if (typeof msg.text === 'string' && msg.text.length > 0) events.push({ kind: 'user', text: msg.text, time });
      } else if (msg.role === 'system') {
        if (typeof msg.text === 'string' && msg.text.length > 0) events.push({ kind: 'marker', text: msg.text, time });
      } else {
        if (typeof msg.thinking === 'string' && msg.thinking.length > 0) events.push({ kind: 'thinking', text: msg.thinking, time });
        if (Array.isArray(msg.tools)) {
          for (const rawTool of msg.tools) {
            const tool = rawTool as Record<string, unknown>;
            events.push({
              kind: 'tool',
              name: (tool.name as string).trim(),
              input: tool.input ?? {},
              output: textOf(tool.output ?? ''),
              incomplete: tool.incomplete === true,
              ...(tool.isError === true ? { isError: true } : {}),
              time,
            });
          }
        }
        if (typeof msg.text === 'string' && msg.text.length > 0) events.push({ kind: 'assistant-text', text: msg.text, time });
      }
    }
  } else if (Array.isArray(input.events)) {
    for (let index = 0; index < input.events.length; index++) {
      const event = input.events[index] as Record<string, unknown>;
      const time = event.time !== undefined ? timestamp(event.time, baseTime + index) : baseTime + index;
      if (event.kind === 'tool') {
        events.push({
          kind: 'tool',
          name: (event.name as string).trim(),
          input: event.input ?? {},
          output: textOf(event.output ?? ''),
          incomplete: event.incomplete === true,
          ...(event.isError === true ? { isError: true } : {}),
          time,
        });
      } else if (typeof event.text === 'string' && event.text.length > 0) {
        events.push({ kind: event.kind as NormalizedImportEvent['kind'], text: event.text, time });
      }
    }
  }
  if (!events.length) throw failWith('validation_error', 'At least one non-empty message or event is required');
  return events;
}

const projectSummary = (project: Record<string, unknown>) => ({
  id: project.id,
  path: project.path,
  ...(project.label ? { label: project.label } : {}),
});

const sessionSummary = (
  record: Record<string, unknown>,
  fallback: { title: string; directory: string; created: number; updated: number },
) => {
  const location = record.location && typeof record.location === 'object' ? (record.location as Record<string, unknown>) : null;
  const time = record.time && typeof record.time === 'object' ? (record.time as Record<string, unknown>) : null;
  return {
    id: record.id,
    title: record.title ?? fallback.title,
    directory: location?.directory ?? fallback.directory,
    created: time?.created ?? fallback.created,
    updated: time?.updated ?? fallback.updated,
  };
};

export interface RunImportSessionDeps {
  readonly createClient: () => SkillSessionClient;
  readonly registerProject?: (input: Record<string, unknown>) => Promise<{ readonly project?: Record<string, unknown> }>;
  readonly onImported?: (session: Record<string, unknown>) => unknown | Promise<unknown>;
  readonly signal?: AbortSignal;
}

export async function runImportSession(
  input: Record<string, unknown>,
  { createClient, registerProject, onImported, signal }: RunImportSessionDeps,
): Promise<Record<string, unknown>> {
  const rawDirectory = (input.directory as string).trim();
  let canonicalDir: string;
  try {
    const stat = await fs.stat(rawDirectory);
    if (!stat.isDirectory()) throw failWith('validation_error', 'Destination directory must be an existing directory');
    canonicalDir = await fs.realpath(rawDirectory);
  } catch (error) {
    if ((error as { code?: string })?.code === 'validation_error') throw error;
    throw failWith('validation_error', 'Destination directory does not exist on this Host');
  }

  const events = normalizeEvents(input);
  const source = typeof input.source === 'string' && input.source.trim() ? input.source.trim() : 'external';
  const sourceId = typeof input.sourceId === 'string' && input.sourceId.trim() ? input.sourceId.trim() : '';
  const parentID = typeof input.parentID === 'string' && input.parentID.trim() ? input.parentID.trim() : undefined;
  const cleanedExplicit = typeof input.title === 'string' ? cleanTitleText(input.title) : '';
  const title = (cleanedExplicit || deriveFallbackTitle(events, sourceId || 'Imported conversation')).slice(0, 200);

  const hash = digest({ version: 1, title, events });
  const provenance = {
    version: 1,
    mode: 'agent',
    usage: 'unknown',
    sources: [{ source, namespace: 'agent', id: sourceId || hash.slice(0, 32), hash }],
  };
  const sessionID = sourceId
    ? `ses_${digest({ version: 1, mode: 'agent', parentID, source, sourceId, hash, directory: canonicalDir }).slice(0, 32)}`
    : `ses_${randomUUID().replace(/-/g, '').slice(0, 32)}`;

  const transfer = toNativeTransfer(
    { id: sourceId || sessionID, title, directory: canonicalDir, parentID, events },
    canonicalDir,
    sessionID,
    provenance,
    parentID,
  );
  const client = createClient();
  if (typeof client?.session?.import !== 'function') {
    throw failWith('unsupported', 'Session import is unavailable on this Host');
  }

  let registeredProject: Record<string, unknown> | undefined;
  if (input.registerProject !== false && typeof registerProject === 'function') {
    const result = await registerProject({ path: canonicalDir });
    if (result?.project) registeredProject = projectSummary(result.project);
  }

  const verify = (existing: Record<string, unknown> | null | undefined) => {
    const existingMeta = existing?.metadata as Record<string, unknown> | undefined;
    const existingLoc = existing?.location as Record<string, unknown> | undefined;
    if (
      !existing
      || existing.id !== transfer.info.id
      || !same(existingMeta?.historyImport, provenance)
      || existingLoc?.directory !== transfer.location.directory
    ) {
      throw failWith('session_conflict', 'Target session conflicts with an unrelated session');
    }
    return existing;
  };
  const fallbackInfo = {
    title: transfer.info.title,
    directory: canonicalDir,
    created: transfer.info.time.created,
    updated: transfer.info.time.updated,
  };

  if (sourceId && typeof client.session.get === 'function') {
    try {
      const existing = verify(await client.session.get({ sessionID }, { signal }));
      await onImported?.(existing);
      return {
        session: sessionSummary(existing, fallbackInfo),
        ...(registeredProject ? { project: registeredProject } : {}),
        imported: false,
        skipped: true,
      };
    } catch (error) {
      if (!isSessionNotFound(error)) throw error;
    }
  }

  try {
    const imported = await client.session.import(transfer, { signal });
    let confirmed: Record<string, unknown> | null | undefined = imported;
    if (typeof client.session.get === 'function') {
      try {
        confirmed = verify(await client.session.get({ sessionID }, { signal }));
      } catch (verifyError) {
        if ((verifyError as { code?: string })?.code === 'session_conflict') throw verifyError;
        if (!confirmed?.id) throw verifyError;
      }
    }
    const finalRecord = confirmed?.id ? confirmed : (transfer.info as Record<string, unknown>);
    await onImported?.(finalRecord);
    return {
      session: sessionSummary(finalRecord, fallbackInfo),
      ...(registeredProject ? { project: registeredProject } : {}),
      imported: true,
      skipped: false,
    };
  } catch (error) {
    if (typeof client.session.get === 'function') {
      try {
        const existing = verify(await client.session.get({ sessionID }, { signal }));
        await onImported?.(existing);
        return {
          session: sessionSummary(existing, fallbackInfo),
          ...(registeredProject ? { project: registeredProject } : {}),
          imported: false,
          skipped: true,
        };
      } catch (verifyError) {
        if ((verifyError as { code?: string })?.code === 'session_conflict') throw verifyError;
      }
    }
    const err = error as { code?: string } | null;
    throw err?.code ? error : failWith('import_failed', 'Session import was not confirmed');
  }
}
