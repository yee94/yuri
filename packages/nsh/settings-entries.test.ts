import { describe, expect, it } from 'vitest';
import { normalizeSettingsPage, SETTINGS_ENTRIES } from './settings-entries';

describe('streamlined NSH settings entries contract', () => {
  it('includes the archive in shared general settings', () => {
    const groups = [...new Set(SETTINGS_ENTRIES.map(e => e.group))];
    expect(groups).toEqual(['general', 'ai', 'engine']);

    expect(SETTINGS_ENTRIES.filter(e => e.group === 'general').map(e => e.page)).toEqual([
      'general',
      'notifications',
      'voice',
      'usage',
      'swarm',
      'archived-sessions',
      'plugins',
    ]);
    expect(SETTINGS_ENTRIES.filter(e => e.group === 'ai').map(e => e.page)).toEqual([
      'providers',
      'summary-ai',
      'memory',
      'behavior',
      'agents',
      'assistants',
    ]);
    expect(SETTINGS_ENTRIES.filter(e => e.group === 'engine').map(e => e.page)).toEqual([
      'global-config',
      'about',
    ]);
    expect(SETTINGS_ENTRIES.find(e => e.page === 'global-config')?.title).toBe(
      'settings.nsh.page.globalConfig.title',
    );
  });

  it('normalizes legacy page IDs without breaking MCP entity editing', () => {
    expect(normalizeSettingsPage('appearance')).toBe('general');
    expect(normalizeSettingsPage('chat')).toBe('general');
    expect(normalizeSettingsPage('notifications')).toBe('notifications');
    expect(normalizeSettingsPage('voice')).toBe('voice');
    expect(normalizeSettingsPage('sessions')).toBe('summary-ai');
    expect(normalizeSettingsPage('opencode')).toBe('global-config');
    expect(normalizeSettingsPage('mcp')).toBe('global-config');
    expect(normalizeSettingsPage('mcp', { hasEntity: true })).toBe('mcp');
    expect(normalizeSettingsPage('mcp', { create: true })).toBe('mcp');
    expect(normalizeSettingsPage('plugins')).toBe('plugins');
  });
});
