import { describe, expect, it, vi } from 'vitest';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { SETTINGS_ENTRIES } from './settings-entries';
import {
  createSettingsTargetNavigation,
  groupSettingsSearchResults,
  prepareCollectionSearchTarget,
  searchSettingsFields,
  settingsSearchItems,
} from './settings-search-core';

const t = (key: keyof typeof en) => en[key];

describe('Native Settings field search (streamlined 3-group layout)', () => {
  it('finds memory switch, extraction model, and run console under Memory settings', () => {
    for (const term of ['记忆提取模型', 'memory model']) {
      expect(searchSettingsFields(term, t)).toContainEqual(expect.objectContaining({ page: 'memory', id: 'memory.model' }));
    }
    for (const term of ['自动记忆', 'automatic capture']) {
      expect(searchSettingsFields(term, t)).toContainEqual(expect.objectContaining({ page: 'memory', id: 'memory.enabled' }));
    }
    for (const term of ['运行控制台', 'run console']) {
      expect(searchSettingsFields(term, t)).toContainEqual(expect.objectContaining({ page: 'memory', id: 'memory.console' }));
    }
  });
  it('keeps local settings first and makes optional sync discoverable', () => {
    const pages = SETTINGS_ENTRIES.map(entry => entry.page);
    expect(pages[0]).toBe('general');
    expect(pages.indexOf('swarm')).toBe(pages.indexOf('usage') + 1);
    for (const term of ['蜂群空间', '跨设备', 'Swarm Space', '跨端同步', '账号与设备', 'cross-device sync']) {
      expect(searchSettingsFields(term, t).map(item => item.id)).toContain('swarm.account');
    }
  });
  it('indexes streamlined General, AI & Models, OpenCode, and About fields without ghost entries', () => {
    const ids = new Set(settingsSearchItems.map(item => item.id));
    expect(searchSettingsFields('归档', t).some(item => item.page === 'archived-sessions')).toBe(true);
    // Core retained fields
    expect(ids.has('appearance.theme-mode')).toBe(true);
    expect(ids.has('appearance.light-theme')).toBe(true);
    expect(ids.has('appearance.dark-theme')).toBe(true);
    expect(ids.has('appearance.language')).toBe(true);
    expect(ids.has('appearance.sidebar-brand')).toBe(true);
    expect(ids.has('appearance.code-font')).toBe(true);
    expect(ids.has('appearance.font-size')).toBe(true);
    expect(ids.has('appearance.code-font-size')).toBe(true);
    expect(ids.has('appearance.editor-font-size')).toBe(true);
    expect(ids.has('appearance.spacing-density')).toBe(true);
    expect(ids.has('chat.follow-up-behavior')).toBe(true);
    expect(ids.has('chat.render-mode')).toBe(true);
    expect(ids.has('chat.reasoning-traces')).toBe(true);
    expect(ids.has('chat.subagent-read-only-banner')).toBe(true);
    expect(ids.has('chat.question-auto-delegate')).toBe(true);
    expect(ids.has('notifications.nativeNotificationsEnabled')).toBe(true);
    expect(ids.has('notifications.notifyOnPermission')).toBe(true);
    expect(ids.has('voice.sttProvider')).toBe(true);
    expect(ids.has('voice.voiceProvider')).toBe(true);
    expect(ids.has('sessions.default-model')).toBe(true);
    expect(ids.has('summary-ai.configuration')).toBe(true);
    expect(ids.has('behavior.system-prompt')).toBe(true);
    expect(ids.has('yuri.global-config')).toBe(true);
    expect(ids.has('yuri.mcp')).toBe(true);
    expect(ids.has('opencode.global-config')).toBe(false);
    expect(ids.has('opencode.mcp')).toBe(false);
    expect(ids.has('about.clear-cache')).toBe(true);
    expect(ids.has('swarm.account')).toBe(true);
    expect(ids.has('swarm.invite')).toBe(true);
    expect(ids.has('swarm.devices')).toBe(true);
    expect(ids.has('swarm.services')).toBe(true);
    expect(ids.has('swarm.sync')).toBe(true);
    expect(ids.has('swarm.config')).toBe(true);

    // Ghost / removed fields must not be indexed
    expect(ids.has('instances.add')).toBe(false);
    expect([...ids].some(id => id.startsWith('instances.'))).toBe(false);
    expect(ids.has('appearance.pwa-install-name')).toBe(false);
    expect(ids.has('appearance.pwa-orientation')).toBe(false);
    expect(ids.has('appearance.terminal-font-size')).toBe(false);
    expect(ids.has('sessions.opencode-binary')).toBe(false);
    expect(ids.has('sessions.passkeys')).toBe(false);
    expect(ids.has('git.github-account')).toBe(false);
    expect(ids.has('commands.name')).toBe(false);
    expect(ids.has('skills.basic-information')).toBe(false);
  });

  it('routes General, Defaults & Summary, Yuri Global Config, and About queries to the right pages', () => {
    expect(searchSettingsFields('yuri.jsonc', t).map(item => item.page)).toContain('global-config');
    expect(searchSettingsFields('Yuri Global Config', t).map(item => item.page)).toContain('global-config');
    expect(searchSettingsFields('全局配置', t).map(item => item.page)).toContain('global-config');
    expect(searchSettingsFields('opencode.json', t).map(item => item.page)).not.toContain('global-config');
    expect(searchSettingsFields('mcp', t).map(item => item.page)).toContain('global-config');
    expect(searchSettingsFields('git commit', t).map(item => item.id)).toEqual(['summary-ai.commit-prompt']);
    expect(searchSettingsFields('default model', t).map(item => item.page)).toContain('summary-ai');
    expect(searchSettingsFields('AGENTS.md', t).map(item => item.page)).toContain('behavior');
    expect(searchSettingsFields('clear cache', t).map(item => item.page)).toContain('about');
    expect(searchSettingsFields('theme', t).map(item => item.page)).toContain('general');
    expect(searchSettingsFields('logo', t, undefined, { desktop: true }).map(item => item.id)).toContain('appearance.sidebar-brand');
    expect(searchSettingsFields('logo', t, undefined, { desktop: false }).map(item => item.id)).not.toContain('appearance.sidebar-brand');
    expect(searchSettingsFields('volcengine', t).map(item => item.page)).toContain('voice');
    expect(searchSettingsFields('approval', t).map(item => item.page)).toContain('notifications');
    expect(searchSettingsFields('助手', t).map(item => item.page)).toContain('assistants');
    expect(searchSettingsFields('assistant', t).map(item => item.page)).toContain('assistants');
    expect(searchSettingsFields('tandem', t).map(item => item.page)).toContain('swarm');
    for (const term of ['扫码', '登录链接', 'paste', 'scan']) {
      expect(searchSettingsFields(term, t).map(item => item.id)).toContain('swarm.account');
    }
    expect(searchSettingsFields('qr', t).map(item => item.id)).toContain('swarm.invite');
    expect(searchSettingsFields('扫码', t).map(item => item.id)).toContain('swarm.invite');
    expect(searchSettingsFields('ssh', t).map(item => item.id)).toEqual(['swarm.invite']);
    expect(searchSettingsFields('节点更新', t).map(item => item.id)).toContain('swarm.devices');
    expect(searchSettingsFields('远程桌面', t).map(item => item.id)).toContain('swarm.devices');
    expect(searchSettingsFields('folio', t).map(item => item.id)).toContain('swarm.sync');
    expect(searchSettingsFields('yuri.jsonc', t).map(item => item.id)).toContain('swarm.config');
    expect(searchSettingsFields('流量', t).map(item => item.id)).toContain('swarm.services');
  });

  it('groups search matches preserving first-seen page order', () => {
    const matches = searchSettingsFields('model', t);
    const grouped = groupSettingsSearchResults(matches);
    expect(grouped.length).toBeGreaterThan(0);
    expect(grouped.flatMap(g => g.rows)).toEqual(matches);
  });

  it('prepares collection drafts for Agent and MCP creation targets', () => {
    expect(prepareCollectionSearchTarget('mcp', 'mcp.advanced')).toEqual({ create: true, draft: { type: 'remote' } });
    expect(prepareCollectionSearchTarget('mcp', 'mcp.command')).toEqual({ create: true, draft: { type: 'local' } });
    expect(prepareCollectionSearchTarget('agents', 'agents.name')).toEqual({ create: true, draft: {} });
    expect(prepareCollectionSearchTarget('global-config', 'yuri.global-config')).toBeNull();
  });

  it('measures target position and scrolls once inside createSettingsTargetNavigation', async () => {
    const scrollTo = vi.fn();
    const scroll = {
      measure: vi.fn().mockResolvedValue({ pagePosition: { y: 100 } }),
      scrollTo,
    };
    const nav = createSettingsTargetNavigation(() => scroll, () => true);
    nav.onScroll({ offset: { y: 40 } });
    await nav.reveal({ measure: vi.fn().mockResolvedValue({ pagePosition: { y: 360 } }) });
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 300, animated: false });
  });
});
