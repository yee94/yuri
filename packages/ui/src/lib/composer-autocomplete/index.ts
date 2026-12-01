export {
  resolveAgentMentionIconName,
  resolveFileMentionIconName,
  resolveSessionMentionIconName,
  resolveSkillIconName,
  resolveSlashCommandIconColor,
  resolveSlashCommandIconName,
} from './icons';
export { rasterizeSpriteIconPngBase64, spriteIconSvgMarkup } from './rasterize-icon';
export {
  buildMentionRows,
  buildSkillRows,
  buildSlashCommandRows,
  type MentionAgentRowSource,
  type MentionPathRowSource,
  type MentionSessionRowSource,
  type SkillRowSource,
  type SlashCommandRowLabels,
  type SlashCommandRowSource,
} from './rows';
export { rankCommandsForQuery, type RankableSlashCommand } from './slash-rank';
export { resolveComposerAutocompleteReplaceRange, resolveComposerAutocompleteTrigger } from './trigger';
export {
  commitComposerAutocompleteRows,
  emitComposerAutocompleteRows,
  resetComposerAutocompleteRows,
} from './visible-rows';
export type {
  ComposerAutocompleteInputMode,
  ComposerAutocompleteKind,
  ComposerAutocompleteListRow,
  ComposerAutocompleteMentionSource,
  ComposerAutocompleteTrigger,
  ComposerAutocompleteVisibleRows,
} from './types';
