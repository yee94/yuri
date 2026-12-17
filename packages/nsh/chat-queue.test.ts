import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { prepareInteractionEngineDriver } from './tests/chat-interaction-engine-driver';

const directory = path.dirname(fileURLToPath(import.meta.url));
let temporary: string, fixture: string;
beforeAll(() => {
  temporary = mkdtempSync(path.join(tmpdir(), 'nsh-queue-ui-'));
  fixture = path.join(temporary, 'host.js');
  // The headless Host loader accepts one module, not a filesystem module graph.
  const result = spawnSync('bun', ['build', 'tests/queue-host.js', '--target=browser', '--outfile', fixture], { cwd: directory, encoding: 'utf8' });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
afterAll(() => { if (temporary) rmSync(temporary, { recursive: true, force: true }); });

function run(steps: string[]) {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'App.tsx', '--web-host', fixture], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    input: ['await app.waitFor("text:Native conversation");', 'await app.press("text:Native conversation");', 'await app.waitFor("id:queue-steer-q-steer");', ...steps].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

test('dropping a queued message keeps the tray and transcript inset stable through confirmation', () => {
  run([
    'await app.press("id:compact-edit");',
    'await app.type("id:composer", "Keep this draft");',
    'const height = id => app.layout("id:" + id).height;',
    'const tray = height("chat-queue-shell"), inset = height("transcript-composer-inset");',
    'const top = app.layout("id:queue-row-q-steer").y;',
    'await app.drag("id:queue-reorder-q-steer", { x: 0, y: 66 });',
    'await app.waitUntil(() => {',
    '  expect(height("chat-queue-shell")).toBe(tray);',
    '  expect(height("transcript-composer-inset")).toBe(inset);',
    '  expect(app.layout("id:queue-row-q-remove").y).toBe(top);',
    '  return !app.shows("id:queue-row-q-steer") && app.enabled("id:queue-remove-q-remove");',
    '});',
    'expect(app.value("id:composer")).toBe("Keep this draft");',
  ]);
}, 75_000);

test('production native chat steers and removes authoritative queue rows without touching the draft', () => {
  run([
    'await app.waitFor("id:composer-changes");',
    'const queue = app.layout("id:chat-queue-shell"), composer = app.layout("id:chat-composer-compact");',
    'const changes = app.layout("id:composer-changes"), status = app.layout("id:composer-status-row");',
    'expect(changes.x).toBe(status.x + 12);',
    'expect(changes.width).toBeLessThan(status.width / 2);',
    'expect(changes.y + changes.height).toBeLessThanOrEqual(queue.y);',
    'expect(queue.x - composer.x).toBe(8);',
    'expect(composer.x + composer.width - queue.x - queue.width).toBe(8);',
    'expect(queue.y + queue.height - composer.y).toBe(16);',
    'const rows = app.layout("id:chat-queue-list");',
    'const actions = app.layout("id:queue-steer-q-steer");',
    'expect(actions.x + actions.width).toBeLessThanOrEqual(queue.x + queue.width);',
    'expect(rows.y + rows.height).toBeLessThan(composer.y);',
    'await app.press("id:compact-edit");',
    'await app.type("id:composer", "Keep this new draft");',
    'expect(app.layout("id:composer-glass").width).toBe(composer.width);',
    'await app.press("id:queue-steer-q-steer");',
    'await app.waitFor("text:Steering…");',
    'expect(app.shows("id:queue-steer-q-steer")).toBe(false);',
    'expect(app.value("id:composer")).toBe("Keep this new draft");',
    'await app.waitUntil(() => app.enabled("id:queue-remove-q-remove"));',
    'await app.press("id:queue-remove-q-remove");',
    'await app.waitFor("id:chat-toast >> text:Queue operation failed.");',
    'expect(app.shows("text:HTTP 503: Neutral queue retry required")).toBe(false);',
    'expect(app.shows("id:chat-queue >> text:Queue operation failed.")).toBe(false);',
    'expect(app.shows("id:queue-remove-q-remove")).toBe(true);',
    'await app.press("id:queue-remove-q-remove");',
    'await app.waitUntil(() => !app.shows("id:queue-remove-q-remove"));',
    'expect(app.value("id:composer")).toBe("Keep this new draft");',
    'expect(app.shows("id:queue-edit-q-edit")).toBe(true);',
  ]);
}, 75_000);

test('production native queue edit preserves files and exposes floating toast recovery before allowing resend', () => {
  run([
    'await app.press("id:queue-edit-q-edit");',
    'await app.waitFor("id:chat-toast-action");',
    'expect(app.count("id:queue-edit-recovery")).toBe(0);',
    'expect(app.shows("id:compact-edit >> text:queued.txt")).toBe(true);',
    'expect(app.shows("id:compact-edit >> text:Neutral editable input")).toBe(true);',
    'await app.press("id:compact-edit");',
    'expect(app.value("id:composer")).toBe("Neutral editable input");',
    'expect(app.texts()).toContain("queued.txt");',
    'await expect(app.press("id:send")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });',
    'await app.press("id:chat-toast-action");',
    'await app.waitUntil(() => !app.shows("id:queue-edit-q-edit"));',
    'expect(app.shows("id:queue-edit-q-edit")).toBe(false);',
    'expect(app.value("id:composer")).toBe("Neutral editable input");',
    'await app.press("id:send");',
    'await app.waitFor("text:Message accepted by native transport");',
    'expect(app.value("id:composer")).toBe("");',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected queue|Unsafe queue/);',
  ]);
}, 75_000);

test('Android chat keeps the preview while reading and restores Changes and queue actions at the bottom', () => {
  const driver = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/queue-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:compact-edit");',
    'await app.waitFor("id:composer-changes");',
    'await app.waitFor("id:queue-steer-q-steer");',
    'const inset = () => app.layout("id:transcript-composer-inset").height;',
    'const restingInset = inset();',
    'expect(app.shows("id:compact-latest")).toBe(false);',
    'await app.drag("id:transcript", { x: 0, y: 250 });',
    'const opacity = id => app.viewStyle("id:" + id)?.effectiveOpacity ?? 0;',
    'await app.waitUntil(() => opacity("queue-steer-q-steer") === 0 && opacity("composer-changes") === 0 && opacity("chat-header-title") === 0 && opacity("composer-scrim") === 0);',
    'expect(app.shows("id:compact-latest")).toBe(false);',
    'expect(inset()).toBe(restingInset);',
    'await app.press("id:compact-edit");',
    'await app.waitFor("id:composer-resize-handle");',
    'await app.keyboard.press("x");',
    'expect(app.value("id:composer")).toBe("x");',
    'expect(opacity("composer-changes")).toBe(0);',
    'await app.drag("id:transcript", { x: 0, y: 180 });',
    'await app.waitFor("id:compact-edit >> text:x");',
    'expect(app.shows("id:compact-latest")).toBe(false);',
    'await app.drag("id:transcript", { x: 0, y: -600 });',
    'await app.waitFor("id:chat-header-title");',
    'await app.waitFor("id:composer-changes");',
    'await app.waitFor("id:queue-steer-q-steer");',
    'await app.waitUntil(() => opacity("queue-steer-q-steer") === 1 && opacity("composer-changes") === 1 && opacity("chat-header-title") === 1 && opacity("composer-scrim") === 1);',
    'expect(app.shows("id:compact-edit")).toBe(true);',
    'await app.press("id:queue-steer-q-steer");',
    'await app.waitFor("text:Steering…");',
  ], { longHistory: true }, { platform: 'android', width: 390, height: 844 });
  try {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver.testFile, '--web-host', driver.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { driver.dispose(); }
}, 60_000);
