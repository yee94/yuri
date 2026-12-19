import { describe, expect, it } from 'vitest';
import {
  WIDE_SETTINGS_CONTENT_MAX_WIDTH,
  WIDE_SETTINGS_MASTER_DETAIL_MIN_WIDTH,
  wideSettingsContentHorizontalPadding,
  wideSettingsContentWidth,
  wideSettingsMasterListWidth,
  wideSettingsSidebarWidth,
  wideSettingsUsesMasterDetail,
} from './wide-settings-layout';
import { WIDE_DIVIDER_WIDTH } from './wide-shell';

describe('wide-settings-layout', () => {
  it('computes bounded PC-style sidebar widths across tablet and split-view widths', () => {
    expect(wideSettingsSidebarWidth(1366)).toBe(248);
    expect(wideSettingsSidebarWidth(1180)).toBe(248);
    expect(wideSettingsSidebarWidth(820)).toBe(204);
    expect(wideSettingsSidebarWidth(640)).toBe(204);
    expect(wideSettingsSidebarWidth(1040)).toBe(224);
  });

  it('enables 3-pane master-detail for collection pages on landscape tablets only', () => {
    expect(wideSettingsUsesMasterDetail(1180, 'providers')).toBe(true);
    expect(wideSettingsUsesMasterDetail(1180, 'agents')).toBe(true);
    expect(wideSettingsUsesMasterDetail(1180, 'plugins')).toBe(true);
    expect(wideSettingsUsesMasterDetail(1180, 'usage')).toBe(true);
    expect(wideSettingsUsesMasterDetail(1180, 'general')).toBe(false);
    expect(wideSettingsUsesMasterDetail(WIDE_SETTINGS_MASTER_DETAIL_MIN_WIDTH - 1, 'providers')).toBe(false);
    expect(wideSettingsUsesMasterDetail(820, 'providers')).toBe(false);
  });

  it('sizes the middle master list proportionally with sensible bounds', () => {
    const content = wideSettingsContentWidth(1180);
    expect(content).toBe(1180 - 248 - WIDE_DIVIDER_WIDTH);
    expect(wideSettingsMasterListWidth(content)).toBe(268);
    expect(wideSettingsMasterListWidth(700)).toBe(228);
  });

  it('centers wide single-column settings content to the max width while keeping tight padding on narrow/compact panes', () => {
    expect(wideSettingsContentHorizontalPadding(932)).toBe(Math.floor((932 - WIDE_SETTINGS_CONTENT_MAX_WIDTH) / 2));
    expect(wideSettingsContentHorizontalPadding(616)).toBe(24);
    expect(wideSettingsContentHorizontalPadding(460)).toBe(16);
    expect(wideSettingsContentHorizontalPadding(268, { compact: true })).toBe(10);
  });
});
