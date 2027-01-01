import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

type SearchPage =
  | 'swarm'
  | 'general'
  | 'notifications'
  | 'voice'
  | 'usage'
  | 'archived-sessions'
  | 'projects'
  | 'plugins'
  | 'providers'
  | 'summary-ai'
  | 'memory'
  | 'behavior'
  | 'agents'
  | 'assistants'
  | 'global-config'
  | 'about'
  | 'mcp'
  | 'sessions';

export type SettingsSearchItem = {
  page: SearchPage;
  id: string;
  title: I18nKey;
  description?: I18nKey;
  keywords: string;
  desktopOnly?: boolean;
};

type SearchRow = readonly [SearchPage, string, I18nKey, string, I18nKey?, { desktopOnly?: boolean }?];
const toItems = (rows: readonly SearchRow[]): SettingsSearchItem[] =>
  rows.map(([page, id, title, keywords, description, options]) => ({
    page,
    id,
    title,
    keywords,
    ...(description ? { description } : {}),
    ...(options?.desktopOnly ? { desktopOnly: true } : {}),
  }));

const collectionSearchItems: readonly SettingsSearchItem[] = toItems([
  ['agents', 'agents.name', 'settings.agents.page.field.agentName', 'agent name 智能体 名称'],
  ['agents', 'agents.mode', 'settings.agents.page.field.mode', 'primary subagent visibility 模式', 'settings.agents.page.field.modeTooltip'],
  ['agents', 'agents.scope', 'settings.agents.page.field.scope', 'scope project user global 范围 项目'],
  ['agents', 'agents.model', 'settings.agents.page.field.overrideModel', 'model provider variant 模型 思考'],
  ['agents', 'agents.system-prompt', 'settings.agents.page.section.systemPrompt', 'prompt instructions 系统 提示词'],
  ['agents', 'agents.permissions', 'settings.agents.page.section.toolPermissions', 'tools permissions allow ask deny 权限 工具'],
  ['mcp', 'mcp.server', 'settings.mcp.page.server.title', 'server name transport 服务器'],
  ['mcp', 'mcp.command', 'settings.mcp.page.connection.command', 'stdio local command 本地 命令'],
  ['mcp', 'mcp.environment', 'settings.mcp.page.env.title', 'env variables api key 环境变量'],
  ['mcp', 'mcp.advanced', 'settings.mcp.page.advanced.title', 'oauth headers timeout 认证 请求头 超时'],
]);

/** Stable field search opens a local draft before reveal; no entity or project is guessed. */
export function prepareCollectionSearchTarget(page: string, target?: string): { create: true; draft: Record<string, unknown> } | null {
  if (!target || !collectionSearchItems.some(item => item.page === page && item.id === target)) return null;
  return { create: true, draft: target === 'mcp.advanced' ? { type: 'remote' } : target === 'mcp.command' ? { type: 'local' } : {} };
}

export const settingsSearchItems: readonly SettingsSearchItem[] = [
  ...collectionSearchItems,
  ...toItems([
    // Swarm (Account, Login Invitation, Device Approvals & Permissions, Services & Traffic, Folio Sync, Shared Config)
    ['swarm', 'swarm.account', 'settings.swarm.page.title', 'swarm space cross-device sync tandem connection service address 连接信息 服务地址 账号ID account & devices sign in sign out login link paste scan 账号与设备 跨端同步 跨设备 登录 退出 蜂群空间 加密内网 任务指派 扫码 粘贴 登录链接'],
    ['swarm', 'swarm.invite', 'settings.swarm.login.invite', 'swarm tandem add device invite login qr code link scan ssh deploy 添加 设备 邀请 登录 二维码 扫码 链接 部署'],
    ['swarm', 'swarm.devices', 'settings.swarm.devices.section', 'swarm devices approve reject revoke permission fleet profile name description gpu access nodes update remote desktop lock on disconnect 设备 设备名称 设备资料 特性描述 审批 批准 拒绝 撤销 权限 授权 节点更新 批量更新 远程桌面 远控 断开锁屏'],
    ['swarm', 'swarm.services', 'settings.swarm.tabs.services', 'swarm services traffic routing direct relay latency speed transfer upload download 网络 监看 服务 流量 选路 直连 中继 延迟 上行 下行 速度 网速 速率'],
    ['swarm', 'swarm.sync', 'settings.swarm.sync.section', 'swarm folio sync scope hosted relay transit 同步 分区 托管 中继 密文'],
    ['swarm', 'swarm.config', 'settings.swarm.traffic.models', 'swarm yuri.jsonc shared config import opencode provider 配置 共享配置 模型共享 提供商 导入'],

    // General (Appearance + Typography & Layout + Chat core)
    ['general', 'appearance.theme-mode', 'settings.yuri.visual.section.colorMode', 'theme dark light system 主题 深色 浅色 外观'],
    ['general', 'appearance.light-theme', 'settings.yuri.visual.field.lightTheme', 'light theme color palette 浅色 主题 配色'],
    ['general', 'appearance.dark-theme', 'settings.yuri.visual.field.darkTheme', 'dark theme color palette 深色 主题 配色'],
    ['general', 'appearance.chat-ambient-backdrop', 'settings.yuri.visual.field.chatAmbientBackdrop', 'ambient backdrop background animation perler bead 动态 背景 拼豆 动画 装饰'],
    ['general', 'appearance.language', 'settings.appearance.language.label', 'locale language 语言 語言', 'settings.appearance.language.description'],
    ['general', 'appearance.sidebar-brand', 'settings.yuri.visual.field.sidebarBrand', 'sidebar brand logo name title wordmark 侧边栏 品牌 标志 名称 标题', 'settings.yuri.visual.field.sidebarBrandHint', { desktopOnly: true }],
    ['general', 'appearance.code-font', 'settings.yuri.visual.field.codeFont', 'mono code font family 代码 字体'],
    ['general', 'appearance.font-size', 'settings.yuri.visual.field.interfaceFontSize', 'font size scale 界面 字号 字体 大小'],
    ['general', 'appearance.code-font-size', 'settings.yuri.visual.field.codeFontSize', 'code font size 代码 字号 字体'],
    ['general', 'appearance.editor-font-size', 'settings.yuri.visual.field.editorFontSize', 'editor font size 编辑器 字号 字体'],
    ['general', 'appearance.spacing-density', 'settings.yuri.visual.field.spacingDensity', 'spacing density padding 间距 密度'],
    ['general', 'chat.follow-up-behavior', 'settings.yuri.visual.field.followUpBehavior', 'follow up queue steer chat 追问 排队 引导 发送', 'settings.yuri.visual.field.followUpBehaviorDescription'],
    ['general', 'chat.render-mode', 'settings.yuri.visual.section.chatRenderMode', 'render mode sorted live stream activity 消息 显示 整理 实时 折叠'],
    ['general', 'chat.reasoning-traces', 'settings.yuri.visual.field.showReasoningTraces', 'thinking reasoning traces 思考 推理', 'settings.yuri.visual.field.showReasoningTracesHint'],
    ['general', 'chat.subagent-read-only-banner', 'settings.yuri.visual.field.allowPromptingSubagentSessions', 'subagent child session read only prompt 子智能体 会话 发消息'],
    ['general', 'chat.question-auto-delegate', 'settings.chat.questionDelegate.label', 'question auto delegate 问题 自动 委派', 'settings.chat.questionDelegate.description'],
    ['notifications', 'notifications.nativeNotificationsEnabled', 'settings.page.notifications.title', 'notifications alerts push 通知 提醒 推送'],
    ['notifications', 'notifications.notifyOnCompletion', 'settings.notifications.page.events.completionLabel', 'notifications completion done 完成 通知'],
    ['notifications', 'notifications.notifyOnError', 'settings.notifications.page.events.errorLabel', 'notifications error failure 报错 异常 通知'],
    ['notifications', 'notifications.notifyOnPermission', 'settings.notifications.page.events.permissionLabel', 'notifications permission approval 权限 审批 通知'],
    ['notifications', 'notifications.notifyOnQuestion', 'settings.notifications.page.events.questionLabel', 'notifications question prompt 提问 确认 通知'],
    ['notifications', 'notifications.notifyOnScheduledTasks', 'settings.notifications.page.events.scheduledTasksLabel', 'notifications scheduled tasks 定时任务 通知'],
    ['notifications', 'notifications.notifyOnAssistants', 'settings.notifications.page.events.assistantsLabel', 'notifications assistants bot 助理 通知'],
    ['notifications', 'notifications.notifyOnGoals', 'settings.notifications.page.events.goalsLabel', 'notifications goals 目标 通知'],
    ['voice', 'voice.sttProvider', 'settings.voice.page.field.enableVoiceInput', 'voice input dictation mic stt volcengine 语音 输入 麦克风 火山引擎'],
    ['voice', 'voice.voiceProvider', 'settings.voice.page.field.messageReadAloudButton', 'voice output tts read aloud volcengine 语音 朗读 火山引擎 音色'],

    // Connections & Usage
    ['archived-sessions', 'archived-sessions.list', 'settings.page.archivedSessions.title', 'archive restore history 归档 恢复 历史会话'],
    ['usage', 'usage.header-menu', 'settings.usage.page.options.showInHeader', 'usage quota header menu visibility 用量 额度 顶栏 显隐', 'settings.usage.page.options.showInHeaderTooltip'],
    ['usage', 'usage.auto-refresh', 'settings.usage.sidebar.field.autoRefresh', 'usage quota auto refresh interval 用量 额度 自动刷新 刷新间隔'],

    // AI & Models
    ['summary-ai', 'sessions.default-model', 'settings.yuri.defaults.field.defaultModel', 'default model 模型 provider 默认'],
    ['summary-ai', 'sessions.default-thinking', 'settings.yuri.defaults.field.defaultThinking', 'thinking reasoning variant 推理 思考'],
    ['summary-ai', 'sessions.default-agent', 'settings.yuri.defaults.field.defaultAgent', 'default agent 默认 智能体'],
    ['summary-ai', 'summary-ai.configuration', 'settings.yuri.defaults.summary.providerModel', 'summary model provider 摘要 模型', 'settings.yuri.defaults.summary.description'],
    ['summary-ai', 'summary-ai.test-connection', 'settings.yuri.defaults.summary.testConnection', 'test connection 连接 测试'],
    ['summary-ai', 'summary-ai.commit-prompt', 'settings.yuri.defaults.summary.commitPrompt', 'git commit prompt 提交 提示词'],
    ['summary-ai', 'summary-ai.title-prompt', 'settings.yuri.defaults.summary.sessionTitlePrompt', 'session title prompt 标题 提示词'],
    ['memory', 'memory.enabled', 'settings.memory.field.autoCapture', 'memory automatic capture switch enable disable 记忆 自动记忆 开关 开启 关闭 事项', 'settings.memory.field.autoCaptureDescription'],
    ['memory', 'memory.model', 'settings.yuri.defaults.memoryModel', 'memory extraction model 记忆提取模型 事项 跟随摘要模型'],
    ['memory', 'memory.console', 'insights.memory.console.title', 'memory run console logs jobs runs 记忆 运行控制台 后台任务 日志'],
    ['behavior', 'behavior.system-prompt', 'settings.behavior.page.section.systemPrompt', 'AGENTS.md global instructions system prompt 全局 提示词 行为'],
    ['behavior', 'behavior.responseStylePreset', 'settings.behavior.page.section.responseStyle', 'response style tone concise 回复 风格 行为'],
    ['assistants', 'assistants.manage', 'settings.page.assistants.title', 'assistants bots 助理 助手 机器人'],

    // Yuri global configuration & MCP
    ['global-config', 'yuri.global-config', 'settings.nsh.page.globalConfig.title', 'yuri.jsonc yuri global config configuration json jsonc 全局配置 配置文件', 'settings.nsh.page.globalConfig.description'],
    ['global-config', 'yuri.mcp', 'settings.page.mcp.title', 'mcp servers tools status 服务 工具 状态'],

    // About
    ['about', 'about.host-update', 'settings.yuri.about.hostUpdate.title', 'host update version 服务 更新 版本', 'settings.yuri.about.hostUpdate.description'],
    ['about', 'about.check-updates', 'settings.yuri.about.actions.checkForUpdates', 'client update 客户端 更新'],
    ['about', 'about.beta-updates', 'settings.yuri.about.betaUpdates.label', 'client beta update 测试版 更新', 'settings.yuri.about.betaUpdates.description'],
    ['about', 'about.diagnostics', 'settings.yuri.about.diagnostics.label', 'diagnostics snapshot 诊断 快照'],
    ['about', 'about.export-diagnostics', 'settings.yuri.about.diagnostics.export', 'export share diagnostics snapshot 导出 分享 诊断'],
    ['about', 'about.clear-cache', 'settings.yuri.visual.transcriptCache.label', 'clear cache local transcript 清除 缓存', 'settings.yuri.visual.transcriptCache.description'],
  ]),
];

export function searchSettingsFields(
  query: string,
  translate: (key: I18nKey) => string,
  pageTitle?: (page: SearchPage) => string,
  options?: { desktop?: boolean },
): SettingsSearchItem[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const includeDesktopOnly = options?.desktop !== false;
  return settingsSearchItems.filter(item => {
    if (item.desktopOnly && !includeDesktopOnly) return false;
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
