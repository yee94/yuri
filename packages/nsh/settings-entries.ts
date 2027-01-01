import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { Icon } from './Icon';

export type SettingsPageID =
  | 'swarm'
  | 'general'
  | 'usage'
  | 'projects'
  | 'plugins'
  | 'providers'
  | 'summary-ai'
  | 'memory'
  | 'behavior'
  | 'agents'
  | 'global-config'
  | 'about'
  // Retained route IDs for deep links, secondary triggers, and MCP item editing:
  | 'opencode'
  | 'appearance'
  | 'chat'
  | 'notifications'
  | 'voice'
  | 'sessions'
  | 'mcp'
  | 'archived-sessions'
  | 'assistants'
  | 'usage-insights'
  | 'magic-prompts'
  | 'git'
  | 'commands'
  | 'skills.installed';

export type SettingsGroupID = 'general' | 'ai' | 'engine';

type IconName = Parameters<typeof Icon>[0]['name'];
export type SettingsEntry = {
  page: SettingsPageID;
  title: I18nKey;
  group: SettingsGroupID;
  icon: IconName;
};

const ENTRY_SPECS: readonly (readonly [SettingsPageID, I18nKey, SettingsGroupID, IconName])[] = [
  ['general', 'settings.nsh.page.general.title', 'general', 'settings-2'],
  ['notifications', 'settings.page.notifications.title', 'general', 'notification-3'],
  ['voice', 'settings.page.voice.title', 'general', 'mic'],
  ['usage', 'settings.page.usage.title', 'general', 'bar-chart-2'],
  ['swarm', 'settings.swarm.page.title', 'general', 'devices-connected'],
  ['archived-sessions', 'settings.page.archivedSessions.title', 'general', 'archive'],
  ['plugins', 'settings.page.plugins.title', 'general', 'code-box'],
  ['providers', 'settings.page.providers.title', 'ai', 'cloud'],
  ['summary-ai', 'settings.nsh.page.defaultsSummary.title', 'ai', 'ai-generate-2'],
  ['memory', 'insights.memory.title', 'ai', 'memory'],
  ['behavior', 'settings.behavior.page.title', 'ai', 'brain'],
  ['agents', 'settings.page.agents.title', 'ai', 'node-tree'],
  ['assistants', 'settings.page.assistants.title', 'ai', 'robot-2'],
  ['global-config', 'settings.nsh.page.globalConfig.title', 'engine', 'file-code'],
  ['about', 'settings.page.about.title', 'engine', 'information'],
];

export const SETTINGS_ENTRIES: readonly SettingsEntry[] = ENTRY_SPECS.map(
  ([page, title, group, icon]) => ({ page, title, group, icon }),
);

/** Normalize legacy settings page IDs onto the streamlined 3-group navigation targets. */
export function normalizeSettingsPage(page: SettingsPageID, options?: { hasEntity?: boolean; create?: boolean }): SettingsPageID {
  if (page === 'appearance' || page === 'chat') return 'general';
  if (page === 'sessions') return 'summary-ai';
  if (page === 'opencode') return 'global-config';
  if (page === 'mcp' && !options?.hasEntity && !options?.create) return 'global-config';
  return page;
}
