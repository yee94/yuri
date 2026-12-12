import { cleanup, signal } from 'nsh';
import type { Icon } from './Icon';
import { t } from './i18n';
import { record, text, type ChatTarget, type Project, type Row } from './model';
import { isRun, type ScheduledTaskRun, type ScriptTraceEntry } from './schedules-state';

/**
 * Shared script-task logic for mobile and desktop schedule views: run DTO reading, history folding,
 * designed error copy, call-trace presentation, the new-task template and the editor dry run.
 * UI lives in schedules-script-ui.tsx; nothing here is platform specific.
 */

// ---------------------------------------------------------------- run DTO

const isTrace = (value: unknown): value is ScriptTraceEntry => {
  const entry = record(value);
  return typeof entry.name === 'string' && typeof entry.args === 'string' && typeof entry.ok === 'boolean'
    && Number.isInteger(entry.line) && Number.isInteger(entry.seq) && Number.isFinite(entry.durationMs);
};

/** Reads `{ run }` from the script routes; a malformed run is `null` (never partially trusted). */
export function readScriptRun(body: unknown): ScheduledTaskRun | null {
  const raw = record(record(body).run);
  if (!isRun(raw)) return null;
  const run = { ...raw } as ScheduledTaskRun;
  if (raw.trace !== undefined) run.trace = Array.isArray(raw.trace) ? raw.trace.filter(isTrace) : [];
  if (raw.logs !== undefined && typeof raw.logs !== 'string') delete run.logs;
  if (raw.sourceSnapshot !== undefined && raw.sourceSnapshot !== null && typeof raw.sourceSnapshot !== 'string') delete run.sourceSnapshot;
  return run;
}

export const runIsTerminal = (run: ScheduledTaskRun) => run.status !== 'running';
export const isOverlapSkip = (run: ScheduledTaskRun) => run.status === 'skipped' && run.skipReason === 'overlap';

export type RunGroup = { head: ScheduledTaskRun; runs: ScheduledTaskRun[] };
/** Newest-first runs: consecutive "condition not met" skips of the same task and reason fold into one row (head = newest). */
export function foldRuns(runs: readonly ScheduledTaskRun[]): RunGroup[] {
  const out: RunGroup[] = [];
  for (const run of runs) {
    const prev = out[out.length - 1];
    if (prev && run.status === 'skipped' && prev.head.status === 'skipped' && run.projectId === prev.head.projectId && run.taskId === prev.head.taskId && (run.skipReason ?? '') === (prev.head.skipReason ?? '')) prev.runs.push(run);
    else out.push({ head: run, runs: [run] });
  }
  return out;
}

export const skipReasonText = (run: ScheduledTaskRun) =>
  isOverlapSkip(run)
    ? t('sessions.scheduledTasks.script.skip.overlap')
    : run.skipReason === 'loop_guard'
      ? t('sessions.scheduledTasks.script.skip.loopGuard')
      : run.skipReason === 'queue_full'
        ? t('sessions.scheduledTasks.script.skip.queueFull')
        : text(run.skipReason);
export const runStatusLabel = (run: ScheduledTaskRun) => isOverlapSkip(run) ? t('sessions.scheduledTasks.script.status.skippedOverlap') : t(({ success: 'sessions.scheduledTasks.dialog.status.success', error: 'sessions.scheduledTasks.dialog.status.error', running: 'sessions.scheduledTasks.dialog.status.running', skipped: 'sessions.scheduledTasks.script.status.skipped', cancelled: 'sessions.scheduledTasks.script.status.cancelled' } as const)[run.status]);

export function callerLabel(run: ScheduledTaskRun, compact = false, assistants?: readonly Row[]): string {
  const c = record(run.caller);
  if (c.kind === 'assistant') {
    const assistantID = text(c.assistantID);
    const bot = assistantID ? assistants?.find(item => text(item.id) === assistantID) : undefined;
    const name = text(bot?.name);
    if (name) return compact ? `${t('sessions.scheduledTasks.script.caller.assistant')} · ${name}` : `${t('sessions.scheduledTasks.script.caller.assistant')} · ${name} (${assistantID})`;
    return [t('sessions.scheduledTasks.script.caller.assistant'), !compact && assistantID].filter(Boolean).join(' · ');
  }
  if (c.kind === 'session') return [t('sessions.scheduledTasks.script.caller.session'), !compact && text(c.sessionID)].filter(Boolean).join(' · ');
  return t('sessions.scheduledTasks.script.caller.user');
}

// ---------------------------------------------------------------- error copy

export type ScriptErrorInfo = { code: string; title: string; hint?: string; line?: number; detail?: string };
const CODE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^interrupted$/, 'interrupted'], [/exceeded \d+ms of CPU time/, 'cpu_limit'], [/computed for more than \d+ms without awaiting/, 'cpu_slice_exceeded'],
  [/exceeded \d+ yuri calls/, 'call_limit'], [/exceeded the memory limit/, 'memory_limit'], [/result exceeds \d+ bytes/, 'result_too_large'],
  [/^run\.state (?:is not JSON serializable|exceeds \d+ bytes)/, 'invalid_state'], [/^SyntaxError:/, 'syntax_error'],
  [/^Script runtime is unavailable$/, 'upstream_error'],
];
const KNOWN = ['cpu_limit', 'cpu_slice_exceeded', 'call_limit', 'memory_limit', 'syntax_error', 'script_error', 'model_unavailable', 'cancelled', 'interrupted', 'result_too_large', 'invalid_state', 'project_not_found', 'not_found', 'remote_unavailable', 'remote_target_mismatch', 'workspace_forbidden', 'conflict', 'validation_error', 'unknown_method', 'upstream_error', 'remote_unsupported', 'session_failed', 'timeout', 'state_too_large', 'result_not_serializable', 'script_stalled'] as const;
/** Host-side start failures have no script-specific remedy. */
const ALIASES: Readonly<Record<string, string>> = { runtime_unavailable: 'upstream_error', start_failed: 'upstream_error' };
/** Codes whose own message is the useful part: the user's script error, or the session's failure text. */
const DETAIL_CODES = new Set(['script_error', 'session_failed']);
const LINE_SUFFIX = /\s*\(line (\d+)\)$/;

/**
 * Newer Hosts send `errorCode` / `errorLine`; older ones store only `message (line N)`, so the code is then
 * recovered from the failing call's trace entry or the engine's stable messages. Unknown ⇒ the user's own script error.
 */
export function scriptErrorCode(run: ScheduledTaskRun): string {
  if (run.status === 'cancelled') return 'cancelled';
  if (run.errorCode) {
    const code = ALIASES[run.errorCode] ?? run.errorCode;
    return (KNOWN as readonly string[]).includes(code) ? code : 'upstream_error';
  }
  const message = text(run.error).replace(LINE_SUFFIX, '');
  const failed = [...(run.trace ?? [])].reverse().find(e => !e.ok && e.error && e.error.message === message);
  if (failed?.error) return (KNOWN as readonly string[]).includes(failed.error.code) ? failed.error.code : 'call_failed';
  return CODE_PATTERNS.find(([re]) => re.test(message))?.[1] ?? 'script_error';
}

export function scriptErrorInfo(run: ScheduledTaskRun): ScriptErrorInfo | null {
  if (run.status === 'cancelled') return { code: 'cancelled', title: t('sessions.scheduledTasks.script.error.cancelled') };
  if (run.status !== 'error') return null;
  const raw = text(run.error), lineMatch = LINE_SUFFIX.exec(raw);
  const line = typeof run.errorLine === 'number' && run.errorLine > 0 ? run.errorLine : lineMatch ? Number(lineMatch[1]) : undefined;
  const message = raw.replace(LINE_SUFFIX, ''), code = scriptErrorCode(run);
  const key = code;
  const hintKey = `sessions.scheduledTasks.script.errorHint.${key}` as Parameters<typeof t>[0];
  const hasHint = ['cpu_limit', 'cpu_slice_exceeded', 'call_limit', 'memory_limit', 'model_unavailable', 'result_too_large'].includes(key);
  const showDetail = DETAIL_CODES.has(key) && !!message;
  return { code: key, title: t(`sessions.scheduledTasks.script.error.${key}` as Parameters<typeof t>[0]), ...(hasHint ? { hint: t(hintKey) } : {}), ...(line ? { line } : {}), ...(showDetail ? { detail: message } : {}) };
}

// ---------------------------------------------------------------- trace

export type TraceIconName = Parameters<typeof Icon>[0]['name'];
export type TraceStepKind = 'assistant' | 'session' | 'plugin' | 'model' | 'github' | 'git' | 'web' | 'task' | 'project' | 'other';
export type TraceStepDetail = { label: string; value: string; mono?: boolean; tone?: 'default' | 'muted' | 'error' };
export type TraceStepAction = { label: string; target: ChatTarget };
export type TraceStepSummary = {
  kind: TraceStepKind;
  icon: TraceIconName;
  title: string;
  target?: string;
  meta?: string;
  details: TraceStepDetail[];
  action?: TraceStepAction;
  errorText?: string;
};
export type TraceContext = {
  projects?: readonly Project[];
  assistants?: readonly Row[];
  taskName?: string;
};

const PREVIEW_MAX = 220;
const compactPreview = (raw: string, max = PREVIEW_MAX): string => {
  const normalized = raw.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  if (!normalized) return '';
  return normalized.length > max ? `${normalized.slice(0, max - 1).trimEnd()}…` : normalized;
};

const basename = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) || value;

const unescapeJsonFragment = (raw: string): string => {
  try { return JSON.parse(`"${raw}"`); } catch {
    return raw.replace(/\\n/g, '\n').replace(/\\r/g, '').replace(/\\t/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
};

const extractTruncatedField = (raw: string, field: string): string => {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(")?`).exec(raw);
  if (!match) return '';
  const value = unescapeJsonFragment(match[1] ?? '');
  return match[2] ? value : `${value}…`;
};

const extractTruncatedArgs = (raw: string): unknown[] => {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[')) return [];
  const items: unknown[] = [];
  let i = 1;
  while (i < trimmed.length && items.length < 4) {
    while (i < trimmed.length && /[\s,]/.test(trimmed[i]!)) i++;
    if (i >= trimmed.length || trimmed[i] === ']') break;
    const ch = trimmed[i]!;
    if (ch === '"') {
      let end = i + 1;
      let closed = false;
      while (end < trimmed.length) {
        if (trimmed[end] === '\\') { end += 2; continue; }
        if (trimmed[end] === '"') { closed = true; break; }
        end++;
      }
      const value = unescapeJsonFragment(trimmed.slice(i + 1, end));
      items.push(closed ? value : `${value}…`);
      i = closed ? end + 1 : trimmed.length;
      continue;
    }
    if (ch === '{') {
      const obj: Record<string, unknown> = {};
      for (const field of ['project', 'directory', 'prompt', 'title', 'name', 'arguments', 'message', 'text', 'query', 'path', 'reuse', 'reportTo', 'branch', 'agent']) {
        const extracted = extractTruncatedField(trimmed.slice(i), field);
        if (extracted) obj[field] = extracted;
      }
      items.push(obj);
      break;
    }
    const tokenMatch = /^(true|false|null|-?\d+(?:\.\d+)?)/.exec(trimmed.slice(i));
    if (!tokenMatch) break;
    items.push(JSON.parse(tokenMatch[1]!));
    i += tokenMatch[1]!.length;
  }
  return items;
};

const parseTraceArgs = (raw: string): unknown[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return extractTruncatedArgs(raw);
  }
};

const parseTraceValue = (raw?: string): { ok: boolean; value: unknown; redacted: boolean } => {
  if (!raw) return { ok: false, value: undefined, redacted: false };
  if (raw === '[redacted]') return { ok: true, value: undefined, redacted: true };
  try {
    return { ok: true, value: JSON.parse(raw), redacted: false };
  } catch {
    const fallback: Record<string, unknown> = {};
    for (const field of ['outputSummary', 'summary', 'text', 'message', 'title', 'sessionID', 'directory', 'status', 'providerID', 'modelID']) {
      const extracted = extractTruncatedField(raw, field);
      if (extracted) fallback[field] = extracted;
    }
    return { ok: Object.keys(fallback).length > 0, value: fallback, redacted: false };
  }
};

const formatModelRef = (value: unknown): string => {
  if (typeof value === 'string') return value.trim();
  const obj = record(value);
  const provider = text(obj.providerID), model = text(obj.modelID);
  if (provider && model) return `${provider}/${model}`;
  return model || provider;
};

const PRIORITY_ARG_KEYS = ['message', 'text', 'content', 'prompt', 'query', 'title', 'name', 'url', 'path', 'to', 'chatId', 'channel', 'recipient', 'id'] as const;
const summarizeInputObject = (obj: Record<string, unknown>, skip = new Set<string>()): string => {
  const keys = Object.keys(obj).filter(k => !skip.has(k) && obj[k] !== undefined && obj[k] !== null && obj[k] !== '');
  if (!keys.length) return '';
  const ordered = [...PRIORITY_ARG_KEYS.filter(k => keys.includes(k)), ...keys.filter(k => !(PRIORITY_ARG_KEYS as readonly string[]).includes(k))];
  if (ordered.length === 1 && typeof obj[ordered[0]!] === 'string') return compactPreview(String(obj[ordered[0]!]));
  const parts: string[] = [];
  for (const key of ordered.slice(0, 3)) {
    const v = obj[key];
    const formatted = typeof v === 'string' ? compactPreview(v, 80) : Array.isArray(v) ? `[${v.length}]` : typeof v === 'object' ? `{${Object.keys(v as Record<string, unknown>).length}}` : String(v);
    if (formatted) parts.push(`${key}: ${formatted}`);
  }
  return compactPreview(parts.join(' · '));
};

const summarizeResultBrief = (parsed: { ok: boolean; value: unknown; redacted: boolean }): TraceStepDetail | null => {
  if (parsed.redacted) return { label: t('sessions.scheduledTasks.script.run.field.result'), value: t('sessions.scheduledTasks.script.run.outcome.redacted'), tone: 'muted' };
  if (!parsed.ok || parsed.value === undefined || parsed.value === null) return null;
  if (typeof parsed.value === 'string') {
    const preview = compactPreview(parsed.value);
    return preview ? { label: t('sessions.scheduledTasks.script.run.field.result'), value: preview } : null;
  }
  if (Array.isArray(parsed.value)) {
    const count = parsed.value.length;
    return {
      label: t('sessions.scheduledTasks.script.run.field.result'),
      value: count ? t('sessions.scheduledTasks.script.run.outcome.count', { count }) : t('sessions.scheduledTasks.script.run.outcome.empty'),
      tone: count ? 'default' : 'muted',
    };
  }
  const obj = record(parsed.value);
  const prose = text(obj.outputSummary) || text(obj.summary) || text(obj.text) || text(obj.message);
  if (prose) return { label: t('sessions.scheduledTasks.script.run.field.result'), value: compactPreview(prose) };
  for (const listKey of ['items', 'models', 'matches', 'projects', 'files'] as const) {
    if (Array.isArray(obj[listKey])) {
      const list = obj[listKey] as unknown[];
      if (!list.length) return { label: t('sessions.scheduledTasks.script.run.field.result'), value: t('sessions.scheduledTasks.script.run.outcome.empty'), tone: 'muted' };
      const first = record(list[0]);
      const sample = text(first.title) || text(first.name) || text(first.path);
      const countText = t('sessions.scheduledTasks.script.run.outcome.count', { count: list.length });
      return { label: t('sessions.scheduledTasks.script.run.field.result'), value: sample ? `${countText} · ${compactPreview(sample, 72)}` : countText };
    }
  }
  const fields = summarizeInputObject(obj, new Set(['sessionID', 'directory', 'messageID', 'turnID', 'reused', 'nextCursor']));
  return fields ? { label: t('sessions.scheduledTasks.script.run.field.result'), value: fields } : null;
};

const resolveProjectLabel = (projectId: string, directory: string, projects?: readonly Project[]): string => {
  if (projectId) {
    const found = projects?.find(p => p.id === projectId);
    if (found) return found.name || basename(found.path);
  }
  if (directory) {
    const found = projects?.find(p => p.path === directory);
    return found?.name || basename(directory);
  }
  return projectId;
};

const resolveAssistantMatch = (ref: string, assistants?: readonly Row[]): { name: string; target?: ChatTarget } => {
  const key = ref.trim();
  if (!key) return { name: '' };
  const bot = assistants?.find(item => text(item.id) === key) ?? assistants?.find(item => text(item.name) === key);
  if (!bot) return { name: key };
  const botId = text(bot.id), botName = text(bot.name) || key;
  return {
    name: botName,
    target: botId ? { kind: 'assistant', id: botId, title: botName, directory: text(bot.effectiveWorkspacePath) } : undefined,
  };
};

export const traceCallName = (e: ScriptTraceEntry) => `yuri.${e.name}`;
export function traceLabel(entry: ScriptTraceEntry) {
  switch (entry.name) {
    case 'sessions.create': {
      try {
        if (record(JSON.parse(entry.result || '{}')).reused === true) return t('sessions.scheduledTasks.script.run.reuse');
      } catch { /* Truncated trace fields are still available in the raw view. */ }
      return t('sessions.scheduledTasks.script.run.create');
    }
    case 'sessions.prompt': return t('sessions.scheduledTasks.script.run.prompt');
    case 'sessions.command': return t('sessions.scheduledTasks.script.run.command');
    case 'sessions.wait': return t('sessions.scheduledTasks.script.run.wait');
    case 'sessions.watch': return t('sessions.scheduledTasks.script.run.watch');
    case 'sessions.watchProject': return t('sessions.scheduledTasks.script.run.watchProject');
    case 'sessions.list':
    case 'sessions.active': return t('sessions.scheduledTasks.script.run.sessionsList');
    case 'sessions.read': return t('sessions.scheduledTasks.script.run.sessionsRead');
    case 'assistants.send': return t('sessions.scheduledTasks.script.run.send');
    case 'assistants.list': return t('sessions.scheduledTasks.script.run.assistantsList');
    case 'models.match':
    case 'models.pick': return t('sessions.scheduledTasks.script.run.modelMatch');
    case 'models.list': return t('sessions.scheduledTasks.script.run.modelList');
    case 'github.issues.list': return t('sessions.scheduledTasks.script.run.githubIssues');
    case 'github.issues.get': return t('sessions.scheduledTasks.script.run.githubIssue');
    case 'github.issues.comments': return t('sessions.scheduledTasks.script.run.githubComments');
    case 'github.pulls.list': return t('sessions.scheduledTasks.script.run.githubPulls');
    case 'git.status': return t('sessions.scheduledTasks.script.run.gitStatus');
    case 'git.diff':
    case 'git.diffSummary': return t('sessions.scheduledTasks.script.run.gitDiff');
    case 'web.search': return t('sessions.scheduledTasks.script.run.webSearch');
    case 'projects.list': return t('sessions.scheduledTasks.script.run.projectsList');
    default: {
      if (entry.name.startsWith('plugins.') || entry.name.startsWith('plugins[')) return t('sessions.scheduledTasks.script.run.plugin');
      if (entry.name.startsWith('tasks.')) return t('sessions.scheduledTasks.script.run.tasksAction');
      if (entry.name.startsWith('triggers.')) return t('sessions.scheduledTasks.script.run.triggersAction');
      return traceCallName(entry);
    }
  }
}

type SessionMemory = { label: string; directory: string; title: string };

export function describeTraceEntry(
  entry: ScriptTraceEntry,
  ctx: TraceContext = {},
  knownSessions?: Map<string, SessionMemory>,
): TraceStepSummary {
  const args = parseTraceArgs(entry.args);
  const parsedResult = parseTraceValue(entry.result);
  const res = record(parsedResult.value);
  const errorText = entry.ok ? undefined : (text(entry.error?.message) || traceFailure(entry));
  const title = traceLabel(entry);

  if (entry.name === 'assistants.send') {
    const ref = typeof args[0] === 'string' ? args[0] : '';
    const message = typeof args[1] === 'string' ? compactPreview(args[1]) : '';
    const matched = resolveAssistantMatch(ref, ctx.assistants);
    const details: TraceStepDetail[] = [];
    if (message) details.push({ label: t('sessions.scheduledTasks.script.run.field.sent'), value: message });
    if (entry.ok) {
      if (res.queued === true) {
        details.push({ label: t('sessions.scheduledTasks.script.run.field.result'), value: t('sessions.scheduledTasks.script.run.outcome.queued'), tone: 'muted' });
      } else if (res.failed === true) {
        details.push({ label: t('sessions.scheduledTasks.script.run.field.reply'), value: compactPreview(text(res.text)) || t('sessions.scheduledTasks.script.error.call_failed'), tone: 'error' });
      } else if (res.replied === true && text(res.text)) {
        details.push({ label: t('sessions.scheduledTasks.script.run.field.reply'), value: compactPreview(text(res.text)) });
      } else if (res.replied === false) {
        details.push({ label: t('sessions.scheduledTasks.script.run.field.reply'), value: t('sessions.scheduledTasks.script.run.outcome.silent'), tone: 'muted' });
      }
    }
    return {
      kind: 'assistant',
      icon: 'ai-agent',
      title,
      ...(matched.name ? { target: matched.name } : {}),
      details,
      ...(matched.target ? { action: { label: t('sessions.scheduledTasks.script.run.openAssistant'), target: matched.target } } : {}),
      errorText,
    };
  }

  if (entry.name === 'sessions.create') {
    const opts = record(args[0]);
    const sessionID = text(res.sessionID);
    const directory = text(res.directory) || text(opts.directory);
    const projectLabel = resolveProjectLabel(text(opts.project), directory, ctx.projects);
    const sessionTitle = text(res.title) || text(opts.title);
    const reused = res.reused === true;
    const model = formatModelRef(opts.model);
    const meta = [model, text(opts.branch), text(opts.agent), sessionTitle && sessionTitle !== projectLabel ? sessionTitle : ''].filter(Boolean).join(' · ');
    if (sessionID) knownSessions?.set(sessionID, { label: projectLabel || sessionTitle || sessionID, directory, title: sessionTitle || ctx.taskName || projectLabel });
    const details: TraceStepDetail[] = [];
    const prompt = compactPreview(text(opts.prompt));
    if (prompt) details.push({ label: t('sessions.scheduledTasks.script.run.field.prompt'), value: prompt });
    if (entry.ok) {
      const output = compactPreview(text(res.outputSummary) || text(res.summary) || text(res.text));
      if (output) details.push({ label: t('sessions.scheduledTasks.script.run.field.result'), value: output });
      else if (res.status === 'running') details.push({ label: t('sessions.scheduledTasks.script.run.field.result'), value: t('sessions.scheduledTasks.script.run.outcome.started'), tone: 'muted' });
    }
    return {
      kind: 'session',
      icon: reused ? 'chat-1' : 'chat-new',
      title,
      ...(projectLabel ? { target: projectLabel } : sessionTitle ? { target: sessionTitle } : {}),
      ...(meta ? { meta } : {}),
      details,
      ...(entry.ok && sessionID && directory ? { action: { label: t('sessions.scheduledTasks.history.openSession'), target: { kind: 'session', id: sessionID, directory, title: sessionTitle || ctx.taskName || projectLabel } } } : {}),
      errorText,
    };
  }

  if (entry.name === 'sessions.prompt' || entry.name === 'sessions.command') {
    const sessionID = typeof args[0] === 'string' ? args[0] : text(res.sessionID);
    const known = sessionID ? knownSessions?.get(sessionID) : undefined;
    const directory = text(res.directory) || known?.directory || '';
    const projectLabel = known?.label || resolveProjectLabel('', directory, ctx.projects);
    const details: TraceStepDetail[] = [];
    let target = projectLabel;
    if (entry.name === 'sessions.prompt') {
      const prompt = typeof args[1] === 'string' ? compactPreview(args[1]) : '';
      if (prompt) details.push({ label: t('sessions.scheduledTasks.script.run.field.prompt'), value: prompt });
    } else {
      const cmd = record(args[1]);
      const cmdName = text(cmd.name);
      if (cmdName) target = [projectLabel, `/${cmdName}`].filter(Boolean).join(' · ');
      const cmdArgs = compactPreview(text(cmd.arguments));
      if (cmdArgs) details.push({ label: t('sessions.scheduledTasks.script.run.field.args'), value: cmdArgs, mono: true });
    }
    if (entry.ok) {
      const output = compactPreview(text(res.outputSummary) || text(res.summary) || text(res.text));
      if (output) details.push({ label: t('sessions.scheduledTasks.script.run.field.result'), value: output });
    }
    const opts = record(args[2]);
    const meta = [formatModelRef(opts.model), text(opts.agent)].filter(Boolean).join(' · ');
    return {
      kind: 'session',
      icon: entry.name === 'sessions.command' ? 'terminal' : 'chat-1',
      title,
      ...(target ? { target } : {}),
      ...(meta ? { meta } : {}),
      details,
      ...(!known && entry.ok && sessionID && directory ? { action: { label: t('sessions.scheduledTasks.history.openSession'), target: { kind: 'session', id: sessionID, directory, title: ctx.taskName || projectLabel } } } : {}),
      errorText,
    };
  }

  if (entry.name === 'sessions.wait') {
    const sessionID = typeof args[0] === 'string' ? args[0] : '';
    const known = sessionID ? knownSessions?.get(sessionID) : undefined;
    const details: TraceStepDetail[] = [];
    if (entry.ok) {
      const output = compactPreview(text(res.outputSummary) || text(res.summary) || text(res.text));
      if (output) details.push({ label: t('sessions.scheduledTasks.script.run.field.result'), value: output });
    }
    return {
      kind: 'session',
      icon: 'time',
      title,
      ...(known?.label ? { target: known.label } : {}),
      details,
      errorText,
    };
  }

  if (entry.name === 'sessions.watch' || entry.name === 'sessions.watchProject') {
    const assistant = resolveAssistantMatch(typeof args[1] === 'string' ? args[1] : '', ctx.assistants);
    const scope = entry.name === 'sessions.watchProject'
      ? resolveProjectLabel(typeof args[0] === 'string' ? args[0] : '', '', ctx.projects)
      : knownSessions?.get(typeof args[0] === 'string' ? args[0] : '')?.label ?? '';
    const target = [scope, assistant.name].filter(Boolean).join(' → ');
    const details: TraceStepDetail[] = [];
    const instructions = compactPreview(text(record(args[2]).instructions));
    if (instructions) details.push({ label: t('sessions.scheduledTasks.script.run.field.prompt'), value: instructions });
    return { kind: 'session', icon: 'eye', title, ...(target ? { target } : {}), details, errorText };
  }

  if (entry.name.startsWith('plugins.') || entry.name.startsWith('plugins[')) {
    const pluginTarget = entry.name.replace(/^plugins\./, '').replace(/\./g, ' · ');
    const details: TraceStepDetail[] = [];
    const input = isPlainObjectValue(args[0]) ? summarizeInputObject(args[0]) : typeof args[0] === 'string' ? compactPreview(args[0]) : '';
    if (input) details.push({ label: t('sessions.scheduledTasks.script.run.field.args'), value: input });
    if (entry.ok) {
      const out = summarizeResultBrief(parsedResult);
      if (out) details.push(out);
    }
    return { kind: 'plugin', icon: 'plug', title, target: pluginTarget, details, errorText };
  }

  if (entry.name === 'models.match' || entry.name === 'models.pick') {
    const queryRaw = Array.isArray(args[0]) ? args[0].filter((v): v is string => typeof v === 'string').join(', ') : typeof args[0] === 'string' ? args[0] : '';
    const resolved = formatModelRef(res);
    const details: TraceStepDetail[] = [];
    if (queryRaw && resolved) details.push({ label: t('sessions.scheduledTasks.script.run.field.model'), value: `${compactPreview(queryRaw, 60)} → ${resolved}`, mono: true });
    else if (queryRaw) details.push({ label: t('sessions.scheduledTasks.script.run.field.query'), value: compactPreview(queryRaw, 80) });
    else if (resolved) details.push({ label: t('sessions.scheduledTasks.script.run.field.model'), value: resolved, mono: true });
    return { kind: 'model', icon: 'sparkling', title, ...(text(res.modelID) ? { target: text(res.modelID) } : {}), details, errorText };
  }

  if (entry.name === 'models.list') {
    const details = entry.ok ? [summarizeResultBrief(parsedResult)].filter((d): d is TraceStepDetail => !!d) : [];
    return { kind: 'model', icon: 'sparkling', title, details, errorText };
  }

  if (entry.name.startsWith('github.')) {
    const opts = record(args[0]);
    const proj = resolveProjectLabel(text(opts.project), text(opts.directory), ctx.projects);
    const num = typeof opts.number === 'number' ? `#${opts.number}` : '';
    const target = [proj, num].filter(Boolean).join(' · ');
    const details: TraceStepDetail[] = [];
    if (entry.ok) {
      if (entry.name === 'github.issues.get' && text(res.title)) details.push({ label: t('sessions.scheduledTasks.script.run.field.result'), value: compactPreview(text(res.title)) });
      else {
        const out = summarizeResultBrief(parsedResult);
        if (out) details.push(out);
      }
    }
    return { kind: 'github', icon: 'github', title, ...(target ? { target } : {}), details, errorText };
  }

  if (entry.name.startsWith('git.')) {
    const opts = record(args[0]);
    const proj = resolveProjectLabel(text(opts.project), text(opts.directory), ctx.projects);
    const filePath = text(opts.path);
    const target = [proj, filePath].filter(Boolean).join(' · ');
    const details: TraceStepDetail[] = [];
    if (entry.ok) {
      const out = summarizeResultBrief(parsedResult);
      if (out) details.push(out);
    }
    return { kind: 'git', icon: 'git-branch', title, ...(target ? { target } : {}), details, errorText };
  }

  if (entry.name.startsWith('web.')) {
    const query = typeof args[0] === 'string' ? compactPreview(args[0], 100) : '';
    const details: TraceStepDetail[] = [];
    if (query) details.push({ label: t('sessions.scheduledTasks.script.run.field.query'), value: query });
    if (entry.ok) {
      const out = summarizeResultBrief(parsedResult);
      if (out) details.push(out);
    }
    return { kind: 'web', icon: 'globe', title, details, errorText };
  }

  // Namespace-aware fallback for remaining built-in & future yuri.* methods.
  const ns = entry.name.split('.')[0] ?? '';
  const nsMeta: Record<string, { kind: TraceStepKind; icon: TraceIconName }> = {
    assistants: { kind: 'assistant', icon: 'ai-agent' },
    sessions: { kind: 'session', icon: 'terminal' },
    projects: { kind: 'project', icon: 'folder' },
    hosts: { kind: 'project', icon: 'computer' },
    opencode: { kind: 'project', icon: 'book-open' },
    tasks: { kind: 'task', icon: 'calendar-schedule' },
    triggers: { kind: 'task', icon: 'flashlight' },
  };
  const { kind, icon } = nsMeta[ns] ?? { kind: 'other' as const, icon: 'code' as const };
  const details: TraceStepDetail[] = [];
  const firstArg = args[0];
  let target = '';
  if (ns === 'assistants' && typeof firstArg === 'string') {
    target = resolveAssistantMatch(firstArg, ctx.assistants).name;
  } else if (isPlainObjectValue(firstArg)) {
    target = resolveProjectLabel(text(firstArg.project), text(firstArg.directory), ctx.projects) || text(firstArg.name);
    const input = summarizeInputObject(firstArg, new Set(['project', 'directory']));
    if (input) details.push({ label: t('sessions.scheduledTasks.script.run.field.args'), value: input });
  } else if (typeof firstArg === 'string') {
    target = compactPreview(firstArg, 60);
  }
  if (args.length > 1 && isPlainObjectValue(args[1])) {
    const input = summarizeInputObject(args[1]);
    if (input) details.push({ label: t('sessions.scheduledTasks.script.run.field.args'), value: input });
  }
  if (entry.ok) {
    const out = summarizeResultBrief(parsedResult);
    if (out) details.push(out);
  }
  const displayTitle = title === traceCallName(entry) ? entry.name : title;
  const genericGroup = entry.name.startsWith('tasks.') || entry.name.startsWith('triggers.');
  const subTarget = target || (genericGroup ? entry.name.split('.').slice(1).join('.') : '');
  return { kind, icon, title: displayTitle, ...(subTarget && subTarget !== displayTitle ? { target: subTarget } : {}), details, errorText };
}

const isPlainObjectValue = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function describeRunTrace(run: ScheduledTaskRun, ctx: Omit<TraceContext, 'taskName'> = {}) {
  const knownSessions = new Map<string, SessionMemory>();
  const fullCtx: TraceContext = { ...ctx, taskName: run.taskName };
  return (run.trace ?? []).map(entry => ({ entry, summary: describeTraceEntry(entry, fullCtx, knownSessions) }));
}

/** Each bar shares the run clock, including gaps and concurrent calls. */
export function runTimeline(run: ScheduledTaskRun) {
  const trace = run.trace ?? [];
  const entries = trace.map(entry => ({ entry, start: entry.startedAt - run.startedAt, duration: entry.durationMs }));
  const timed = entries.every(step => Number.isFinite(step.start) && step.start >= 0 && step.duration >= 0);
  const span = entries.reduce((end, step) => Math.max(end, step.start + step.duration), run.durationMs ?? 0);
  return entries.map(({ entry, start, duration }) => ({ entry, bar: timed && span > 0
    ? { left: `${Math.min(99, start / span * 100)}%` as const, width: `${duration / span * 100}%` as const }
    : null }));
}

export function runResultPreview(value: unknown) {
  const result = record(value);
  const markdown = typeof value === 'string' ? value : text(result.outputSummary) || text(result.summary) || text(result.text);
  if (markdown.trim()) return { markdown, fields: [] };
  const fields: { name: string; value: string }[] = [];
  for (const name in result) {
    if (!Object.hasOwn(result, name)) continue;
    const item = result[name];
    const display = Array.isArray(item) ? `[${item.length}]` : item && typeof item === 'object' ? `{${Object.keys(item).length}}` : String(item);
    fields.push({ name, value: display });
    if (fields.length === 6) break;
  }
  return { markdown: '', fields: fields.length ? fields : [{ name: '', value: Array.isArray(value) ? '[]' : typeof value === 'object' && value !== null ? '{}' : String(value) }] };
}
export function traceFailure(e: ScriptTraceEntry): string { const code = e.error?.code ?? ''; return (KNOWN as readonly string[]).includes(code) ? t(`sessions.scheduledTasks.script.error.${code}` as Parameters<typeof t>[0]) : t('sessions.scheduledTasks.script.error.call_failed'); }
export const formatTraceMs = (ms: number) => ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
/** `sessions.create` summaries carry the created session; anything else has none. */
export function traceSession(e: ScriptTraceEntry): { id: string; directory: string } | null {
  if (e.name !== 'sessions.create' || !e.ok || !e.result) return null;
  try {
    const result = record(JSON.parse(e.result)), id = text(result.sessionID), directory = text(result.directory);
    return id && directory ? { id, directory } : null;
  } catch { return null; }
}
export function traceMarks(trace: readonly ScriptTraceEntry[] | undefined): Record<number, 'ok' | 'fail'> {
  const marks: Record<number, 'ok' | 'fail'> = {};
  for (const e of trace ?? []) if (e.line > 0 && marks[e.line] !== 'fail') marks[e.line] = e.ok ? 'ok' : 'fail';
  return marks;
}

// ---------------------------------------------------------------- list chips

// ---------------------------------------------------------------- new-task template

const escapeTemplate = (s: string) => s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
const inlineComment = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
/** Starting point for a new task. Keeps scripts human-readable: omit model for default, or fuzzy-match via yuri.models.match(). */
export function newScriptTemplate(projectId: string, prompt = '', preferredModel = '', projectName = ''): string {
  const query = preferredModel.trim();
  const modelLines = query ? [`const model = await yuri.models.match(${JSON.stringify(query)})`] : [];
  const modelProp = query ? ['  model,'] : [];
  const promptText = escapeTemplate(prompt || t('sessions.scheduledTasks.script.template.prompt'));
  if (!projectId) {
    return [
      `// ${t('sessions.scheduledTasks.script.template.globalHint')}`,
      `// ${t('sessions.scheduledTasks.script.template.modelMatchComment')}`,
      ...modelLines,
      'const { projects } = await yuri.projects.list()',
      `if (!projects.length) return run.skip(${JSON.stringify(t('sessions.scheduledTasks.script.template.noProjects'))})`,
      'await yuri.sessions.create({',
      '  project: projects[0].id,',
      `  prompt: \`${promptText}\`,`,
      ...modelProp,
      '  wait: true,',
      '})',
      '',
    ].join('\n');
  }
  const projectLabel = inlineComment(projectName);
  return [
    `// ${t('sessions.scheduledTasks.script.template.modelMatchComment')}`,
    ...modelLines,
    'await yuri.sessions.create({',
    `  project: ${JSON.stringify(projectId)},${projectLabel ? ` // ${projectLabel}` : ''}`,
    `  prompt: \`${promptText}\`,`,
    ...modelProp,
    '  wait: true,',
    '})',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- dry run

export type DryRunPhase = 'idle' | 'starting' | 'running' | 'cancelling' | 'done' | 'failed';
type Request = (path: string, method?: string, body?: unknown) => Promise<unknown>;

/**
 * Editor "dry run". Starts the unsaved source without waiting and polls the run: the native transports apply a
 * global HTTP timeout to blocking calls, and a model turn inside the script may take arbitrarily long, so the
 * client never holds one long request and never imposes a deadline of its own. Only the user cancels.
 */
export function createScriptDryRun(deps: { request: Request; current: () => boolean; active?: () => boolean }) {
  const phase = signal<DryRunPhase>('idle'), run = signal<ScheduledTaskRun | null>(null), failed = signal(false), cancelFailed = signal(false);
  let sequence = 0, inFlight = false;
  cleanup(() => { sequence++; }); // leaving the editor stops observing; the run itself continues on the Host
  const visible = () => deps.current() && deps.active?.() !== false;
  return {
    phase, run, failed, cancelFailed,
    refresh: async () => {
      const current = run();
      if (inFlight || !visible() || !current || runIsTerminal(current)) return;
      const seq = sequence;
      inFlight = true;
      try {
        const next = readScriptRun(await deps.request(runDetailPath(current.id)));
        if (seq !== sequence || !deps.current() || next?.id !== current.id) return;
        run.set(next);
        if (runIsTerminal(next)) phase.set('done');
      } catch { /* transient read failure: keep observing */ }
      finally { inFlight = false; }
    },
    start: async (source: string, name?: string, extra?: Record<string, unknown>) => {
      if (!visible() || phase() === 'starting' || phase() === 'running' || phase() === 'cancelling') return;
      const seq = ++sequence;
      failed.set(false); cancelFailed.set(false); run.set(null); phase.set('starting');
      try {
        const started = readScriptRun(await deps.request('/api/yuri/scripts/run', 'POST', {
          ...(extra ?? {}),
          source,
          ...(name?.trim() ? { name: name.trim().slice(0, 200) } : {}),
        }));
        if (seq !== sequence || !deps.current()) return;
        if (!started) throw new Error('invalid_run');
        run.set(started);
        phase.set(runIsTerminal(started) ? 'done' : 'running');
      } catch { if (seq === sequence) { failed.set(true); phase.set('failed'); } }
    },
    cancel: async () => {
      const current = run();
      if (!visible() || !current || phase() !== 'running') return;
      const seq = sequence;
      phase.set('cancelling');
      cancelFailed.set(false);
      try {
        const response = record(await deps.request(runCancelPath(current.id), 'POST'));
        if (response.cancelled !== true && seq === sequence && phase() === 'cancelling') phase.set('running');
      } catch {
        if (seq === sequence && phase() === 'cancelling') { cancelFailed.set(true); phase.set('running'); }
      }
    },
  };
}

/** Run-detail reads use the same non-blocking GET and keep polling while the run is live. */
export const runDetailPath = (runId: string) => `/api/yuri/scripts/runs/${encodeURIComponent(runId)}`;
export const runCancelPath = (runId: string) => `${runDetailPath(runId)}/cancel`;
