import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

test('iPad landscape renders PC sidebar, centered dense content, 3-pane master-detail, and inline search', () => {
  const result = runSettingsEngineFixture(root, 'wide-settings-fixture.tsx', 'tests/settings-outer-host.js', [
    'await app.setViewport(1180, 820);',
    'await app.waitFor("id:wide-settings-sidebar");',
    'await app.waitFor("id:settings-general-theme-mode-system");',
    'const sidebar = app.layout("id:wide-settings-sidebar");',
    'const content = app.layout("id:wide-settings-content");',
    'expect(sidebar.x).toBe(0);',
    'expect(sidebar.width).toBe(248);',
    'expect(content.x).toBeGreaterThanOrEqual(248);',
    'expect(content.width).toBeGreaterThanOrEqual(930);',
    // Single-column general cards are centered within <= 740pt (not stretched to full 932pt right pane).
    'const themeRow = app.layout("id:settings-target-appearance.theme-mode");',
    'expect(themeRow.width).toBeLessThanOrEqual(742);',
    'expect(themeRow.x).toBeGreaterThan(sidebar.width + 60);',
    // Compact row density on iPad (<= 48pt vs 58pt mobile).
    'expect(themeRow.height).toBeLessThanOrEqual(48);',
    // Switch to Providers: landscape enters 3-pane master-detail with persistent entity list + scope selector.
    'await app.press("id:wide-settings-nav-providers");',
    'await app.waitFor("id:wide-settings-master-detail-providers");',
    'await app.waitFor("id:wide-settings-master-list");',
    'await app.waitFor("id:wide-settings-master-detail-empty");',
    'await app.waitFor("id:wide-settings-project-scope");',
    'const masterList = app.layout("id:wide-settings-master-list");',
    'const detailPane = app.layout("id:wide-settings-master-detail-pane");',
    'expect(masterList.width).toBe(268);',
    'expect(detailPane.width).toBeGreaterThan(600);',
    // Search jumps directly to matching setting category.
    'await app.type("id:wide-settings-search", "about");',
    'await app.waitFor("id:wide-settings-nav-about");',
    'await app.press("id:wide-settings-nav-about");',
    'await app.waitFor("id:about-scroll");',
    // Back/Close exits the standalone wide settings page.
    'await app.press("id:wide-settings-close");',
    'await app.waitFor("id:wide-settings-closed");',
  ], 50_000, [], 'ios');
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);

test('iPad portrait uses 2-pane sidebar + content without squeezing into 3 columns', () => {
  const result = runSettingsEngineFixture(root, 'wide-settings-fixture.tsx', 'tests/settings-outer-host.js', [
    'await app.setViewport(820, 1180);',
    'await app.waitFor("id:wide-settings-sidebar");',
    'await app.waitFor("id:settings-general-theme-mode-system");',
    'const sidebar = app.layout("id:wide-settings-sidebar");',
    'const content = app.layout("id:wide-settings-content");',
    'expect(sidebar.width).toBe(204);',
    'expect(content.width).toBeGreaterThanOrEqual(614);',
    // Switch to Providers in portrait: 2-pane mode (no 3-pane master-detail split).
    'await app.press("id:wide-settings-nav-providers");',
    'await app.waitFor("id:settings-provider-search");',
    'expect(app.shows("id:wide-settings-master-list")).toBe(false);',
    // Drill into custom provider: stays in right pane with inline back button.
    'await app.press("id:settings-provider-custom-entry");',
    'await app.waitFor("id:wide-settings-back");',
    'await app.press("id:wide-settings-back");',
    'await app.waitFor("id:settings-provider-search");',
  ], 50_000, [], 'ios');
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);
