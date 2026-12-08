import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { Icon } from './Icon';

export type SettingsPageID =
  | 'instances'
  | 'usage-insights'
  | 'appearance'
  | 'chat'
  | 'notifications'
  | 'sessions'
  | 'archived-sessions'
  | 'summary-ai'
  | 'projects'
  | 'git'
  | 'providers'
  | 'agents'
  | 'assistants'
  | 'behavior'
  | 'commands'
  | 'mcp'
  | 'plugins'
  | 'magic-prompts'
  | 'skills.installed'
  | 'usage'
  | 'voice'
  | 'about';

export type SettingsGroupID =
  | 'connection'
  | 'personalization'
  | 'workspace'
  | 'opencode'
  | 'content'
  | 'system';

type IconName = Parameters<typeof Icon>[0]['name'];
export type SettingsEntry = {
  page: SettingsPageID;
  title: I18nKey;
  group: SettingsGroupID;
  icon: IconName;
};

const ENTRY_SPECS: readonly (readonly [SettingsPageID, I18nKey, SettingsGroupID, IconName])[] = [
  ['instances', 'mobile.connect.saved.title', 'connection', 'server'],
  ['usage-insights', 'usageInsights.title', 'connection', 'bar-chart-2'],
  ['appearance', 'settings.page.appearance.title', 'personalization', 'palette'],
  ['chat', 'settings.page.chat.title', 'personalization', 'chat-ai-3'],
  ['notifications', 'settings.page.notifications.title', 'personalization', 'notification-3'],
  ['sessions', 'settings.page.sessions.title', 'personalization', 'chat-history'],
  ['archived-sessions', 'settings.page.archivedSessions.title', 'personalization', 'archive'],
  ['summary-ai', 'settings.page.summaryAI.title', 'personalization', 'ai-generate-2'],
  ['projects', 'settings.page.projects.title', 'workspace', 'folders'],
  ['git', 'settings.page.git.title', 'workspace', 'git-branch'],
  ['providers', 'settings.page.providers.title', 'opencode', 'cloud'],
  ['agents', 'settings.page.agents.title', 'opencode', 'node-tree'],
  ['assistants', 'mobile.tabs.assistant', 'opencode', 'robot-2'],
  ['behavior', 'settings.behavior.page.title', 'opencode', 'brain'],
  ['commands', 'settings.page.commands.title', 'opencode', 'slash-commands-2'],
  ['mcp', 'settings.page.mcp.title', 'opencode', 'mcp'],
  ['plugins', 'settings.page.plugins.title', 'opencode', 'code-box'],
  ['magic-prompts', 'settings.page.magicPrompts.title', 'content', 'ai-generate-2'],
  ['skills.installed', 'settings.page.skills.title', 'content', 'book-open'],
  ['usage', 'settings.page.usage.title', 'system', 'bar-chart-2'],
  ['voice', 'settings.page.voice.title', 'system', 'mic'],
  ['about', 'settings.page.about.title', 'system', 'information'],
];

export const SETTINGS_ENTRIES: readonly SettingsEntry[] = ENTRY_SPECS.map(
  ([page, title, group, icon]) => ({ page, title, group, icon }),
);
