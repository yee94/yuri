import type { SettingsPageID } from './settings-entries';
import { WIDE_DIVIDER_WIDTH } from './wide-shell';

/** Minimum window width where collection pages split into a 3-pane PC master-detail layout. */
export const WIDE_SETTINGS_MASTER_DETAIL_MIN_WIDTH = 940;

/** Maximum single-column settings content width inside the wide right pane (matches PC density). */
export const WIDE_SETTINGS_CONTENT_MAX_WIDTH = 740;

const SIDEBAR = Object.freeze({ fraction: 0.215, min: 204, max: 248 });
const MASTER_LIST = Object.freeze({ fraction: 0.30, min: 228, max: 268 });

/** Settings categories that support PC-style persistent entity list + detail editor on wide viewports. */
export const WIDE_SETTINGS_MASTER_DETAIL_PAGES: ReadonlySet<SettingsPageID> = new Set<SettingsPageID>([
  'plugins',
  'usage',
  'providers',
  'agents',
  'mcp',
  'magic-prompts',
]);

/** Categories that accept a global/project directory scope selector in the wide settings header. */
export const WIDE_SETTINGS_PROJECT_SCOPE_PAGES: ReadonlySet<SettingsPageID> = new Set<SettingsPageID>([
  'agents',
  'providers',
  'mcp',
]);

/** Width of the left Settings category navigation sidebar in wide (iPad / tablet) mode. */
export function wideSettingsSidebarWidth(windowWidth: number): number {
  if (!(Number.isFinite(windowWidth) && windowWidth > 0)) return SIDEBAR.min;
  return Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, Math.round(windowWidth * SIDEBAR.fraction)));
}

/** Whether the given settings page should display a 3-pane master-detail split at `windowWidth`. */
export function wideSettingsUsesMasterDetail(windowWidth: number, page: SettingsPageID): boolean {
  return Number.isFinite(windowWidth)
    && windowWidth >= WIDE_SETTINGS_MASTER_DETAIL_MIN_WIDTH
    && WIDE_SETTINGS_MASTER_DETAIL_PAGES.has(page);
}

/** Width of the middle entity list column when a collection page uses 3-pane master-detail. */
export function wideSettingsMasterListWidth(contentWidth: number): number {
  if (!(Number.isFinite(contentWidth) && contentWidth > 0)) return MASTER_LIST.min;
  return Math.min(MASTER_LIST.max, Math.max(MASTER_LIST.min, Math.round(contentWidth * MASTER_LIST.fraction)));
}

/** Available width for the right content area after subtracting the category sidebar and hairline divider. */
export function wideSettingsContentWidth(windowWidth: number, safeHorizontal = 0): number {
  const usable = Math.max(0, windowWidth - Math.max(0, safeHorizontal));
  return Math.max(0, usable - wideSettingsSidebarWidth(usable) - WIDE_DIVIDER_WIDTH);
}

/**
 * Horizontal padding for a scrolling settings column inside the wide right pane.
 * Centers single-column forms to `WIDE_SETTINGS_CONTENT_MAX_WIDTH` while keeping the Scroll's
 * native scrollbar flush at the pane edge.
 */
export function wideSettingsContentHorizontalPadding(paneWidth: number, options?: { compact?: boolean }): number {
  if (options?.compact) return 10;
  if (!(Number.isFinite(paneWidth) && paneWidth > 0)) return 22;
  const minGutter = paneWidth < 520 ? 16 : 24;
  const inner = paneWidth - minGutter * 2;
  if (inner <= WIDE_SETTINGS_CONTENT_MAX_WIDTH) return minGutter;
  return Math.floor((paneWidth - WIDE_SETTINGS_CONTENT_MAX_WIDTH) / 2);
}
