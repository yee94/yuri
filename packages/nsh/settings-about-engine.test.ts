import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { nativeLayoutDensity } from './native-density';
import { prepareAboutFixture } from './tests/settings-about-fixture-config.mjs';

/** Production page on the headless NSH engine with a synthetic Host. */
test.skipIf(process.env.NSH_ABOUT_ENGINE !== '1')('production About exposes real identities, unsupported client updates, and safe export recovery', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const temporary = mkdtempSync(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'nsh-about-engine-'));
  try {
    const fixture = prepareAboutFixture(root, temporary);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--web-host', fixture.host], { cwd: fixture.directory, timeout: 75_000, encoding: 'utf8', input: [
      'await app.waitFor("id:about-fixture-ready");', 'expect(app.shows("id:about-fixture-admission-error")).toBe(false);',
      'await app.waitFor("text:0.8.1 (42)");', 'await app.waitFor("text:2.3.0");',
      'expect(app.texts().join("\\n")).toContain("2.1.7");',
      'await app.setViewport(350, 1500);',
      'const card = app.layout("id:about-versions"), mark = app.layout("id:about-brand-mark");',
      'const row = app.layout("id:about-client-version-row"), version = app.layout("id:about-client-version");',
      `expect(card.x).toBe(${nativeLayoutDensity(100, 'ios').settings.page.paddingHorizontal}); expect(card.width).toBe(350 - 2 * card.x); expect(mark.width).toBe(72);`,
      `expect(row.height).toBe(${Math.round(nativeLayoutDensity(100, 'ios').settings.row.minHeight)}); expect(version.x + version.width).toBe(card.x + card.width - 15);`,
      'expect(app.shows("id:about-feedback")).toBe(true);',
      'const feedback = app.layout("id:about-feedback"), check = app.layout("id:about-client-check");',
      'expect(feedback.y).toBe(check.y); expect(feedback.x).toBeLessThan(check.x);',
      'await app.press("id:about-client-check"); await app.waitFor("id:about-client-unsupported");',
      'await app.press("id:about-beta-toggle-on");',
      'await app.press("id:about-fixture-audit"); await app.waitUntil(() => app.texts().some(text => text.includes("\\"submissions\\":0")));',
      'await app.waitUntil(() => app.enabled("id:about-host-check")); await app.press("id:about-host-check"); await app.waitFor("id:about-host-update");',
      'await app.press("id:about-host-progress-close");',
      'await app.press("id:about-fixture-audit"); await app.waitUntil(() => app.texts().some(text => text.includes("\\"submissions\\":0") && text.includes("\\"lastChannel\\":\\"beta\\"")));',
      'await app.press("id:about-host-check"); await app.waitFor("id:about-host-update");',
      'await app.press("id:about-host-update"); await app.waitFor("id:about-host-progress");',
      'await app.press("id:about-host-progress-close");',
      'await app.press("id:about-fixture-downloading"); await app.press("id:about-host-check");',
      'await app.waitUntil(() => app.texts().some(text => text.includes("40%")));',
      'expect(app.texts().join("\\n")).toContain("Synthetic release notes");',
      'await app.press("id:about-host-progress-close");',
      'await app.press("id:about-fixture-update-failed"); await app.press("id:about-host-check");',
      'await app.waitUntil(() => app.shows("id:about-host-retry") || app.shows("id:about-host-update"));',
      'if (app.shows("id:about-host-retry")) await app.press("id:about-host-retry");',
      'await app.waitFor("id:about-host-update"); await app.press("id:about-host-update"); await app.waitFor("id:about-host-progress");',
      'await app.press("id:about-host-progress-close"); await app.press("id:about-fixture-update-succeeded");',
      'await app.waitFor("text:2.4.0");',
      'expect(app.accessibility("id:about-diagnostics-toggle-off").checked).toBe("true");',
      'await app.press("id:about-diagnostics-toggle-on");', 'await app.waitFor("id:about-export");',
      'await app.press("id:about-fixture-event");',
      'await app.press("id:about-fixture-export-cancelled");', 'await app.press("id:about-export");',
      'await app.waitUntil(() => app.enabled("id:about-export"));', 'expect(app.shows("id:about-export-success")).toBe(false);',
      'await app.press("id:about-fixture-export-failed");', 'await app.press("id:about-export");', 'await app.waitFor("id:about-export-error");',
      'await app.press("id:about-fixture-export-shared");', 'await app.press("id:about-export");', 'await app.waitFor("id:about-export-success");',
      'await app.press("id:about-fixture-fail-info");',
      'await app.waitFor("text:Could not refresh this information. The last confirmed value is kept; retry to refresh.");',
      'expect(app.texts().join("\\n")).toContain("2.4.0");',
      'await app.press("id:about-fixture-missing");',
      'await app.waitUntil(() => app.texts().filter(text => text === "unknown").length >= 2);',
      'await app.press("id:about-fixture-audit");',
      'await app.waitUntil(() => app.texts().some(text => text.includes("\\"exports\\":3")));',
    ].join('\n') });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 90_000);
