import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { ChatTarget } from './model';
import type { ProjectSearchCommand } from './projects-search-core';

export type SessionSwitcherLocation = { messageID?: string };
export const isSessionSwitcherTarget = (prev: ChatTarget | undefined, target: ChatTarget): boolean =>
  prev?.kind === target.kind && prev.id === target.id && prev.directory === target.directory
  && prev.remote?.hubId === target.remote?.hubId && prev.remote?.hostId === target.remote?.hostId
  && prev.remote?.instanceId === target.remote?.instanceId && prev.remote?.scopeGeneration === target.remote?.scopeGeneration;

/** Close only the picker. The retained Chat remains the sole owner of its draft. */
export const createSessionSwitcherSelection = (options: {
  currentTarget?: ChatTarget; current: () => boolean; close: (next?: () => void) => void; openChat: (target: ChatTarget, location?: SessionSwitcherLocation) => void;
}) => (target: ChatTarget, location?: SessionSwitcherLocation): void => {
  if (!options.current()) return;
  const same = !location?.messageID && isSessionSwitcherTarget(options.currentTarget, target);
  options.close(same ? undefined : () => options.openChat(target, location));
};

/** Inventory only: the app injects actual navigation/overview owners, not derived usage. */
export function chatNavigationSearchCommands(options: {
  t: (key: I18nKey) => string; current: () => boolean; closeSearch: () => void; openSessions: () => void;
  /** Explicit open (not toggle). Omit until the owning context surface is wired. */
  openContextUsage?: () => void;
}): ProjectSearchCommand[] {
  const act = (open: () => void) => () => { if (options.current()) { options.closeSearch(); open(); } };
  return [
    { id: 'toggle-sidebar', title: options.t('commandPalette.item.showSessionSwitcher'), group: 'commands', onSelect: act(options.openSessions) },
    ...(options.openContextUsage ? [{ id: 'context-usage', title: options.t('commandPalette.item.showContextUsage'), group: 'commands' as const, onSelect: act(options.openContextUsage) }] : []),
  ];
}
