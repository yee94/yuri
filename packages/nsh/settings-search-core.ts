import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { settingsPreferenceFields } from './settings-preferences-core';
import { settingsBasicSections, settingsBasicTarget } from './settings-basics-core';
import { retentionSearchItems } from './settings-retention-search';

type SearchPage = 'instances' | 'usage-insights' | 'appearance' | 'chat' | 'sessions' | 'summary-ai' | 'notifications' | 'behavior' | 'voice' | 'about' | 'git' | 'agents' | 'commands' | 'mcp' | 'skills.installed' | 'magic-prompts' | 'usage';
export type SettingsSearchItem = { page: SearchPage; id: string; title: I18nKey; description?: I18nKey; keywords: string };
type SearchRow = readonly [SearchPage, string, I18nKey, string, I18nKey?];
const toItems = (rows: readonly SearchRow[]): SettingsSearchItem[] =>
  rows.map(([page, id, title, keywords, description]) => ({ page, id, title, keywords, ...(description ? { description } : {}) }));

const collectionSearchItems: readonly SettingsSearchItem[] = toItems([
  ['agents', 'agents.name', 'settings.agents.page.field.agentName', 'agent name 智能体 名称'],
  ['agents', 'agents.mode', 'settings.agents.page.field.mode', 'primary subagent visibility 模式', 'settings.agents.page.field.modeTooltip'],
  ['agents', 'agents.scope', 'settings.agents.page.field.scope', 'scope project user global 范围 项目'],
  ['agents', 'agents.model', 'settings.agents.page.field.overrideModel', 'model provider variant 模型 思考'],
  ['agents', 'agents.system-prompt', 'settings.agents.page.section.systemPrompt', 'prompt instructions 系统 提示词'],
  ['agents', 'agents.permissions', 'settings.agents.page.section.toolPermissions', 'tools permissions allow ask deny 权限 工具'],
  ['commands', 'commands.name', 'settings.commands.page.field.commandName', 'slash command name 命令 名称'],
  ['commands', 'commands.agent', 'settings.commands.page.field.overrideAgent', 'command agent execution 智能体'],
  ['commands', 'commands.model', 'settings.agents.page.field.overrideModel', 'command model provider 模型'],
  ['commands', 'commands.template', 'settings.commands.page.section.template', 'prompt template arguments shell file 命令 模板'],
  ['mcp', 'mcp.server', 'settings.mcp.page.server.title', 'server name transport 服务器'],
  ['mcp', 'mcp.command', 'settings.mcp.page.connection.command', 'stdio local command 本地 命令'],
  ['mcp', 'mcp.environment', 'settings.mcp.page.env.title', 'env variables api key 环境变量'],
  ['mcp', 'mcp.advanced', 'settings.mcp.page.advanced.title', 'oauth headers timeout 认证 请求头 超时'],
  ['skills.installed', 'skills.basic-information', 'settings.skills.page.section.basicInformation', 'skill name description 技能 名称 描述'],
  ['skills.installed', 'skills.instructions', 'settings.skills.page.section.instructions', 'skill instructions prompt 技能 指令'],
  ['skills.installed', 'skills.supporting-files', 'settings.skills.page.section.supportingFiles', 'skill supporting files 技能 文件'],
]);

/** Stable field search opens a local draft before reveal; no entity or project is guessed. */
export function prepareCollectionSearchTarget(page: string, target?: string): { create: true; draft: Record<string, unknown> } | null {
  if (!target || !collectionSearchItems.some(item => item.page === page && item.id === target)) return null;
  return { create: true, draft: target === 'mcp.advanced' ? { type: 'remote' } : target === 'mcp.command' ? { type: 'local' } : {} };
}

export const settingsSearchItems: readonly SettingsSearchItem[] = [
  ...collectionSearchItems, ...retentionSearchItems,
  ...toItems([
    ['instances', 'instances.manage', 'mobile.connect.saved.title', 'instance server connection switch 实例 服务器 切换'],
    ['instances', 'instances.add', 'mobile.instances.addTitle', 'add pairing QR link 配对 扫码 链接'],
    ['usage-insights', 'usage-insights.overview', 'usageInsights.title', 'usage analytics tokens spend limits quota reset 用量 统计 套餐 额度 重置', 'usageInsights.entry.description'],
    ['git', 'git.github-account', 'settings.github.page.oauth.title', 'GitHub OAuth device account CLI 账户 授权'],
    ['git', 'git.discovered-credentials', 'settings.gitIdentities.page.discoveredCredentials.title', 'git credentials token import discovered 凭据 导入'],
    ['magic-prompts', 'magic-prompts.visible-prompt', 'settings.magicPrompts.page.block.visiblePrompt', 'prompt text user message template'],
    ['magic-prompts', 'magic-prompts.instructions', 'settings.magicPrompts.page.block.instructions', 'hidden prompt instructions template'],
    ['magic-prompts', 'magic-prompts.reset-overrides', 'settings.magicPrompts.page.actions.resetAllOverrides', 'reset default prompts overrides'],
    ['usage', 'usage.magpie', 'settings.usage.magpie.url', 'usage quota provider Magpie 用量 额度', 'settings.usage.magpie.description'],
  ]),
  ...settingsPreferenceFields.map(f => ({ page: f.page, id: f.id, title: f.title, description: f.description, keywords: `${f.key} ${f.id} ${(f.options || []).map(o => o.value).join(' ')}` })),
  ...settingsBasicSections.flatMap(s => s.fields.map(f => ({ page: s.page, id: settingsBasicTarget(s.page, f), title: f.title, keywords: `${f.key} ${(f.options || []).join(' ')}` }))),
  ...toItems([
    ['behavior', 'behavior.system-prompt', 'settings.behavior.page.section.systemPrompt', 'AGENTS.md system prompt 行为 指令', 'settings.behavior.page.warning.title'],
    ['appearance', 'appearance.theme-mode', 'settings.yuri.visual.field.themeMode', 'theme system light dark 主题 明暗'],
    ['appearance', 'appearance.light-theme', 'settings.yuri.visual.field.lightTheme', 'palette color light 亮色 主题'],
    ['appearance', 'appearance.dark-theme', 'settings.yuri.visual.field.darkTheme', 'palette color dark 暗色 主题'],
    ['appearance', 'appearance.language', 'settings.appearance.language.label', 'locale language 语言 語言', 'settings.appearance.language.description'],
    ['sessions', 'sessions.default-model', 'settings.yuri.defaults.field.defaultModel', 'default model 模型 provider'],
    ['sessions', 'sessions.default-thinking', 'settings.yuri.defaults.field.defaultThinking', 'thinking reasoning variant 推理 思考'],
    ['sessions', 'sessions.default-agent', 'settings.yuri.defaults.field.defaultAgent', 'default agent 默认 智能体'],
    ['sessions', 'sessions.opencode-binary', 'settings.yuri.opencodeCli.field.binaryPath', 'OpenCode CLI binary executable path reload 命令行 路径 重载'],
    ['sessions', 'sessions.opencode-update-notifications', 'settings.yuri.opencodeCli.field.showUpdateNotifications', 'OpenCode CLI update upgrade notifications 升级 更新 通知'],
    ['sessions', 'sessions.passkeys', 'settings.yuri.passkeys.title', 'passkey management WebAuthn authentication security sign out 通行密钥 管理 认证 安全 登出'],
    ['summary-ai', 'summary-ai.configuration', 'settings.yuri.defaults.summary.providerModel', 'summary model provider 摘要 模型', 'settings.yuri.defaults.summary.description'],
    ['summary-ai', 'summary-ai.test-connection', 'settings.yuri.defaults.summary.testConnection', 'test connection 连接 测试'],
    ['summary-ai', 'summary-ai.commit-prompt', 'settings.yuri.defaults.summary.commitPrompt', 'git commit prompt 提交 提示词'],
    ['summary-ai', 'summary-ai.title-prompt', 'settings.yuri.defaults.summary.sessionTitlePrompt', 'session title prompt 标题 提示词'],
    ['about', 'about.feedback', 'settings.yuri.about.actions.submitFeedback', 'feedback issue 反馈'],
    ['about', 'about.host-update', 'settings.yuri.about.hostUpdate.title', 'host update version 服务 更新 版本', 'settings.yuri.about.hostUpdate.description'],
    ['about', 'about.check-updates', 'settings.yuri.about.actions.checkForUpdates', 'client update native unsupported 客户端 更新'],
    ['about', 'about.beta-updates', 'settings.yuri.about.betaUpdates.label', 'client beta update 测试版 更新', 'settings.yuri.about.betaUpdates.description'],
    ['about', 'about.diagnostics', 'settings.yuri.about.diagnostics.label', 'diagnostics snapshot 诊断 快照'],
    ['about', 'about.export-diagnostics', 'settings.yuri.about.diagnostics.export', 'export share diagnostics snapshot 导出 分享 诊断'],
  ]),
];

export function searchSettingsFields(query: string, translate: (key: I18nKey) => string, pageTitle?: (page: SearchPage) => string): SettingsSearchItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return settingsSearchItems.filter(item => {
    const searchable = `${translate(item.title)} ${item.description ? translate(item.description) : ''} ${pageTitle?.(item.page) ?? ''} ${item.keywords}`.toLocaleLowerCase();
    return terms.every(term => searchable.includes(term));
  });
}

/** Keep first match order across pages and registry order within each page. */
export function groupSettingsSearchResults(matches: readonly SettingsSearchItem[]) {
  const groups = new Map<SearchPage, SettingsSearchItem[]>();
  for (const item of matches) { const rows = groups.get(item.page); if (rows) rows.push(item); else groups.set(item.page, [item]); }
  return [...groups].map(([page, rows]) => ({ page, rows }));
}

type Measurable = { measure: () => Promise<{ pagePosition: { y: number } } | null> };
type SettingsScroll = Measurable & { scrollTo: (options: { y: number; animated: boolean }) => void };
/** Layout owns the actual field offset. Never reorder controls or estimate heights for search. */
export function createSettingsTargetNavigation(scroll: () => SettingsScroll | undefined, current: () => boolean, capture?: () => () => boolean, topInset?: () => number) {
  let offset = 0, completed = false, pending = false;
  return {
    onScroll: (event: { offset: { y: number } }) => { offset = event.offset.y; },
    async reveal(target: Measurable) {
      const isCurrent = capture?.() ?? current, container = scroll();
      if (!container || completed || pending || !isCurrent()) return;
      pending = true;
      try {
        const [field, viewport] = await Promise.all([target.measure(), container.measure()]);
        if (!field || !viewport || !isCurrent()) return;
        const y = Math.max(0, offset + field.pagePosition.y - viewport.pagePosition.y - (topInset?.() ?? 0));
        if (Number.isFinite(y)) { container.scrollTo({ y, animated: false }); completed = true; }
      } finally { pending = false; }
    },
  };
}
