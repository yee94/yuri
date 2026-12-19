import { describe, expect, it } from 'vitest';
import { normalizeSettingsPage, SETTINGS_ENTRIES } from './settings-entries';

describe('streamlined NSH settings entries contract', () => {
  it('exposes exactly 3 groups and 13 shared entries (projects moved to context menu; notifications, voice & plugins under general; AI grouped including assistants; OpenCode isolated)', () => {
    const groups = [...new Set(SETTINGS_ENTRIES.map(e => e.group))];
    expect(groups).toEqual(['general', 'ai', 'engine']);

    expect(SETTINGS_ENTRIES.filter(e => e.group === 'general').map(e => e.page)).toEqual([
      'general',
      'notifications',
      'voice',
      'usage',
      'plugins',
      'instances',
    ]);
    expect(SETTINGS_ENTRIES.filter(e => e.group === 'ai').map(e => e.page)).toEqual([
      'providers',
      'summary-ai',
      'behavior',
      'agents',
      'assistants',
    ]);
    expect(SETTINGS_ENTRIES.filter(e => e.group === 'engine').map(e => e.page)).toEqual([
      'opencode',
      'about',
    ]);
  });

  it('normalizes legacy page IDs without breaking MCP entity editing', () => {
    expect(normalizeSettingsPage('appearance')).toBe('general');
    expect(normalizeSettingsPage('chat')).toBe('general');
    expect(normalizeSettingsPage('notifications')).toBe('notifications');
    expect(normalizeSettingsPage('voice')).toBe('voice');
    expect(normalizeSettingsPage('sessions')).toBe('summary-ai');
    expect(normalizeSettingsPage('mcp')).toBe('opencode');
    expect(normalizeSettingsPage('mcp', { hasEntity: true })).toBe('mcp');
    expect(normalizeSettingsPage('mcp', { create: true })).toBe('mcp');
    expect(normalizeSettingsPage('plugins')).toBe('plugins');
  });
});
