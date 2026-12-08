import { resolveComposerAutocompleteTrigger } from '../ui/src/lib/composer-autocomplete/trigger';
import { rankCommandsForQuery } from '../ui/src/lib/composer-autocomplete/slash-rank';
import { buildSlashCommandRows } from '../ui/src/lib/composer-autocomplete/rows';
import { insertTokenWithReferenceBoundaries } from '../ui/src/components/chat/insertionBoundaries';
import { resolveFileMentionSearchQuery } from '../ui/src/lib/search/fileMentionSearch';
import type { ComposerAutocompleteListRow, ComposerAutocompleteTrigger } from '../ui/src/lib/composer-autocomplete/types';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { mixedReferenceRows, referenceCandidates, referenceRoute, replaceNativeReferenceText, sameReferenceScope, type NativeReference, type ReferenceCandidate, type ReferenceDocument, type ReferenceScope } from './composer-references';
import { record, text, type Row } from './model';
import type { TaskCommandContext } from './task-editor-defaults';

export type TaskPromptSnapshot = { scope: ReferenceScope; text: string; cursor: number; trigger: ComposerAutocompleteTrigger };
export type TaskPromptRow = { presentation: ComposerAutocompleteListRow; command?: string; candidate?: ReferenceCandidate };
export type TaskPromptState = { rows: TaskPromptRow[]; busy: boolean; failed: boolean };
type Translate = (key: I18nKey) => string;

const yuriBuiltins: ReadonlyArray<[string, I18nKey]> = [
  ['workspace-review', 'chat.commandAutocomplete.command.workspaceReviewDescription'], ['craft-goal', 'chat.commandAutocomplete.command.craftGoalDescription'],
  ['catch-up', 'chat.commandAutocomplete.command.catchUpDescription'], ['debug', 'chat.commandAutocomplete.command.debugDescription'],
  ['weigh', 'chat.commandAutocomplete.command.weighDescription'], ['explore', 'chat.commandAutocomplete.command.exploreDescription'],
];
const cmdDesc = (name: string) => `chat.commandAutocomplete.command.${name}Description` as I18nKey;

export const taskPromptTrigger = (value: string, cursor: number) => resolveComposerAutocompleteTrigger({ text: value, cursor });

export function insertTaskPromptChoice(snapshot: TaskPromptSnapshot, current: TaskPromptSnapshot, row: TaskPromptRow) {
  if (!sameReferenceScope(snapshot.scope, current.scope) || snapshot.text !== current.text || snapshot.cursor !== current.cursor || JSON.stringify(snapshot.trigger) !== JSON.stringify(current.trigger)) return null;
  if (row.command && current.trigger.kind === 'slash-command') { const v = `/${row.command} `; return { text: v, caret: v.length }; }
  if (!row.candidate?.scope || current.trigger.kind !== 'mention' || !sameReferenceScope(row.candidate.scope, current.scope) || row.candidate.kind === 'session') return null;
  const c = row.candidate, token = c.kind === 'file' || c.kind === 'directory' ? row.presentation.title.trim() || c.value : c.label;
  return insertTokenWithReferenceBoundaries(current.text, current.trigger.tokenStart, current.trigger.tokenEnd, `@${token}`);
}

export function insertTaskPromptChoiceDocument(
  document: ReferenceDocument,
  snapshot: TaskPromptSnapshot,
  current: TaskPromptSnapshot,
  row: TaskPromptRow,
): { document: ReferenceDocument; caret: number } | null {
  const inserted = insertTaskPromptChoice(snapshot, current, row);
  if (!inserted) return null;
  if (row.command && current.trigger.kind === 'slash-command') {
    return { document: { text: inserted.text, references: [] }, caret: inserted.caret };
  }
  const c = row.candidate;
  if (!c || c.kind === 'session') return { document: { text: inserted.text, references: [] }, caret: inserted.caret };
  const token = c.kind === 'file' || c.kind === 'directory' ? row.presentation.title.trim() || c.value : c.label;
  const display = `@${token}`;
  const replacement = inserted.text.slice(current.trigger.tokenStart, inserted.caret);
  const rebased = replaceNativeReferenceText(document, current.trigger.tokenStart, current.trigger.tokenEnd, replacement);
  const start = rebased.text.indexOf(display, current.trigger.tokenStart);
  if (start < 0 || start + display.length > rebased.text.length) return { document: rebased, caret: inserted.caret };
  const nextRef: NativeReference = { kind: c.kind, value: c.value, label: token, display, start, end: start + display.length };
  const references = [...rebased.references.filter(r => r.end <= nextRef.start || r.start >= nextRef.end), nextRef].sort((a, b) => a.start - b.start);
  return { document: { text: rebased.text, references }, caret: inserted.caret };
}

/** Web CommandAutocomplete's native-eligible built-ins; eligibility is explicit, never historical inference. */
export function taskCommandRows(catalog: Row[], query: string, t: Translate, context?: TaskCommandContext): TaskPromptRow[] {
  const hasSession = !!context?.sessionID, canStart = hasSession || context?.hasNewDraft === true;
  const builtin = (name: string, description: I18nKey = cmdDesc(name), isYuri = false) => ({ name, description, ...(isYuri ? { isYuri: true } : { isBuiltIn: true }) });
  const builtins = [
    builtin('new'), ...(hasSession && !context?.hasMessages ? [builtin('init')] : []),
    ...(hasSession ? [builtin('btw', 'chat.btw.description'), ...(['undo', 'redo', 'fork', 'timeline'] as const).map(n => builtin(n))] : []),
    builtin('model'), builtin('compact'), ...(hasSession ? [builtin('summary', cmdDesc('summary'), true)] : []),
    ...(canStart ? yuriBuiltins.map(([n, d]) => builtin(n, d, true)) : []),
  ];
  const commands = [
    ...builtins.map(c => ({ ...c, id: `yuri:${c.name}`, description: t(c.description) })),
    ...catalog.flatMap((c, i) => c.source === 'skill' || !text(c.name) ? [] : [{
      id: `opencode:${text(c.scope) || 'global'}:${text(c.name)}:${text(c.agent)}:${text(c.model)}:${i}`,
      name: text(c.name), description: text(c.description), isBuiltIn: c.isBuiltIn === true, scope: text(c.scope), agent: text(c.agent),
    }]),
  ].filter(c => !context?.hasMessages || c.name !== 'init');
  const ranked = rankCommandsForQuery(commands, query);
  return buildSlashCommandRows(ranked, { skill: t('chat.commandAutocomplete.badge.skill'), command: t('chat.commandAutocomplete.badge.command'), system: t('chat.commandAutocomplete.badge.system') })
    .map((presentation, i) => ({ presentation, command: ranked[i].name }));
}

/** One present Task prompt. Existing rankers own ordering; the controller owns scoped read lifetimes only. */
export function createTaskPromptSearch(options: {
  send: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  current: () => boolean; publish: (state: TaskPromptState, snapshot: TaskPromptSnapshot) => void; t: Translate; delay?: number;
}) {
  let generation = 0, disposed = false, scope: ReferenceScope | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let commands: Row[] | undefined, agents: ReferenceCandidate[] | undefined, skills: ReferenceCandidate[] | undefined;
  const cancel = () => { generation++; clearTimeout(timer); timer = undefined; };
  function update(snapshot: TaskPromptSnapshot, context?: TaskCommandContext) {
    cancel();
    if (disposed || !options.current() || !snapshot.scope.host || !snapshot.scope.draft || !snapshot.scope.directory) return;
    if (!scope || !sameReferenceScope(scope, snapshot.scope)) { commands = agents = skills = undefined; scope = { ...snapshot.scope }; }
    const ticket = generation, captured = { ...snapshot, scope: { ...snapshot.scope }, trigger: { ...snapshot.trigger } };
    const valid = () => !disposed && options.current() && ticket === generation;
    const tag = (rows: ReferenceCandidate[]) => rows.map(r => ({ ...r, scope: { ...captured.scope } }));
    options.publish({ rows: [], busy: true, failed: false }, captured);
    timer = setTimeout(() => { void (async () => {
      if (!valid()) return;
      const dir = captured.scope.directory, query = captured.trigger.query;
      if (captured.trigger.kind === 'slash-command') {
        let failed = false;
        if (!commands) try {
          const res = record(await options.send(`/api/config/commands/metadata?directory=${encodeURIComponent(dir)}`, 'POST', { catalog: true }));
          if (!valid()) return;
          if (res.ok === false || res.failed === true || !Array.isArray(res.commands)) throw new Error('Invalid command catalog');
          commands = res.commands.map(record).map(({ name, description, source, scope: s, agent, model, isBuiltIn }) => ({ name, description, source, scope: s, agent, model, isBuiltIn }));
        } catch { if (valid()) failed = true; }
        if (valid()) options.publish({ rows: taskCommandRows(commands ?? [], query, options.t, context), busy: false, failed }, captured);
        return;
      }
      const buckets: Partial<Record<'agent' | 'skill' | 'file' | 'directory', ReferenceCandidate[]>> = {}, pathQuery = resolveFileMentionSearchQuery(query);
      const jobs: Array<{ kind: 'agent' | 'skill' | 'file' | 'directory'; run: () => Promise<ReferenceCandidate[]> }> = [
        { kind: 'agent', run: async () => { if (agents) return agents; const raw = await options.send(referenceRoute('agent', dir, '')), p = record(raw).data ?? raw; if (!valid()) return []; if (!Array.isArray(p)) throw new Error('Invalid agent catalog'); return agents = tag(referenceCandidates('agent', p.filter(v => record(record(v).options).hidden !== true), '', dir, p.length)); } },
        { kind: 'skill', run: async () => { if (skills) return skills; const res = record(await options.send(`/api/config/skills?summary=true&directory=${encodeURIComponent(dir)}`)); if (!valid()) return []; if (res.ok === false || res.failed === true || !Array.isArray(res.skills)) throw new Error('Invalid skill catalog'); return skills = tag(referenceCandidates('skill', res.skills.map(v => ({ ...record(v), id: text(record(v).name) })), '', dir, res.skills.length)); } },
        ...(pathQuery ? (['directory', 'file'] as const).map(kind => ({ kind, run: async () => { const max = kind === 'file' ? 80 : 40, res = await options.send(referenceRoute(kind, dir, pathQuery, max)); return valid() ? tag(referenceCandidates(kind, res, '', dir, max)) : []; } })) : []),
      ];
      let pending = jobs.length, failed = false;
      const emit = () => { if (valid()) options.publish({ rows: mixedReferenceRows((['skill', 'agent', 'directory', 'file'] as const).flatMap(k => buckets[k] ?? []), query).map(({ presentation, candidate }) => ({ presentation, candidate })), busy: pending > 0, failed }, captured); };
      for (const job of jobs) void job.run().then(rows => { if (valid()) buckets[job.kind] = rows; }).catch(() => { if (valid()) failed = true; }).finally(() => { if (valid()) { pending--; emit(); } });
    })(); }, options.delay ?? 180);
  }
  return { update, close: cancel, dispose() { cancel(); disposed = true; commands = agents = skills = undefined; } };
}
