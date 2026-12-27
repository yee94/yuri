import { rankCommandsForQuery } from '../ui/src/lib/composer-autocomplete/slash-rank';
import { buildSlashCommandRows } from '../ui/src/lib/composer-autocomplete/rows';
import { shouldSubmitCommandOnSelection as shouldSubmitWebCommandOnSelection } from '../ui/src/components/chat/commandSelection';
import { text, type Row } from './model';
import { magicCommands } from './composer';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { ReferenceScope } from './composer-references';

export type NativeSlashCommand = { id: string; name: string; source?: 'yuri' | 'opencode'; description?: string; isBuiltIn?: boolean; isYuri?: boolean; scope?: string; agent?: string };
export type NativeCommandRow = { command: NativeSlashCommand; presentation: ReturnType<typeof buildSlashCommandRows>[number]; scope: ReferenceScope };
export type NativeCommandContext = { hasSession: boolean; hasMessages: boolean; hasNewDraft: boolean };
export type NativeComposerAction = 'new' | 'undo' | 'redo' | 'fork' | 'timeline' | 'compact' | 'btw' | 'model';
export const nativeComposerActions: readonly NativeComposerAction[] = ['new', 'undo', 'redo', 'fork', 'timeline', 'compact', 'btw', 'model'];
// Existing Chat callers migrate to explicit context when their action owner is assembled.
export const existingNativeCommandContext: NativeCommandContext = { hasSession: true, hasMessages: true, hasNewDraft: false };
export const nativeLocalAction = (command: NativeSlashCommand): NativeComposerAction | undefined => nativeComposerActions.find(name => command.source === 'yuri' && command.id === `yuri:${name}` && command.name === name);

export function nativeCommandAvailable(name: string, context: NativeCommandContext): boolean {
  if (name === 'delegate') return context.hasSession || context.hasNewDraft;
  if (name === 'new' || name === 'model' || name === 'compact') return true;
  if (name === 'init') return context.hasSession && !context.hasMessages;
  if (['btw', 'undo', 'redo', 'fork', 'timeline', 'summary'].includes(name)) return context.hasSession;
  return magicCommands.some(c => c.name === name) && (context.hasSession || context.hasNewDraft);
}

const LOCAL_COMMANDS: readonly [string, I18nKey][] = [
  ['new', 'chat.commandAutocomplete.command.newDescription'], ['init', 'chat.commandAutocomplete.command.initDescription'], ['btw', 'chat.btw.description'],
  ['delegate', 'chat.messageBody.subtask.title'],
  ['undo', 'chat.commandAutocomplete.command.undoDescription'], ['redo', 'chat.commandAutocomplete.command.redoDescription'], ['fork', 'chat.commandAutocomplete.command.forkDescription'],
  ['timeline', 'chat.commandAutocomplete.command.timelineDescription'], ['model', 'chat.commandAutocomplete.command.modelDescription'], ['compact', 'chat.commandAutocomplete.command.compactDescription'],
  ['summary', 'chat.commandAutocomplete.command.summaryDescription'], ['workspace-review', 'chat.commandAutocomplete.command.workspaceReviewDescription'], ['craft-goal', 'chat.commandAutocomplete.command.craftGoalDescription'],
  ['catch-up', 'chat.commandAutocomplete.command.catchUpDescription'], ['debug', 'chat.commandAutocomplete.command.debugDescription'], ['weigh', 'chat.commandAutocomplete.command.weighDescription'], ['explore', 'chat.commandAutocomplete.command.exploreDescription'],
];
const LOCAL_NAMES = new Set(LOCAL_COMMANDS.map(([name]) => name));

/** Metadata-only rows; called only inside a mounted slash surface, never ordinary text echo. */
export function nativeCommandRows(commands: readonly Row[], query: string, scope: ReferenceScope, t: (key: I18nKey) => string, context: NativeCommandContext = existingNativeCommandContext): NativeCommandRow[] {
  const local: NativeSlashCommand[] = LOCAL_COMMANDS.filter(([name]) => nativeCommandAvailable(name, context)).map(([name, desc]) => ({
    id: `yuri:${name}`, name, source: 'yuri', description: name === 'delegate' ? `codex ${t(desc)} · claude-code,antigravity ${t(desc)}` : t(desc), ...(magicCommands.some(c => c.name === name) ? { isYuri: true } : { isBuiltIn: true }),
  }));
  const rows: NativeSlashCommand[] = [...local, ...commands.flatMap((c, i): NativeSlashCommand[] => {
    const name = text(c.name);
    return !name || c.source === 'skill' || LOCAL_NAMES.has(name.toLowerCase()) ? [] : [{ id: `opencode:${text(c.scope)}:${name}:${i}`, name, source: 'opencode', description: text(c.description), isBuiltIn: typeof c.isBuiltIn === 'boolean' ? c.isBuiltIn : undefined, scope: text(c.scope), agent: text(c.agent) }];
  })];
  const ranked = rankCommandsForQuery(rows, query), presentation = buildSlashCommandRows(ranked, { skill: t('chat.commandAutocomplete.badge.skill'), command: t('chat.commandAutocomplete.badge.command'), system: t('chat.commandAutocomplete.badge.system') });
  return ranked.map((command, i) => ({ command, presentation: presentation[i], scope: { ...scope } }));
}

/** Only wired local actions may auto-run; a Host command with a reserved name is still draft text. */
export const shouldSubmitCommandOnSelection = (command: NativeSlashCommand, submit: boolean, wired: readonly NativeComposerAction[] = ['model']): boolean => {
  const action = nativeLocalAction(command);
  return !!action && wired.includes(action) && shouldSubmitWebCommandOnSelection(command, submit);
};
