import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { dict as english } from '../ui/src/lib/i18n/messages/en';

const directory = path.dirname(fileURLToPath(import.meta.url));
test('Android task filters and task cards use the same vertical gap', () => {
  const steps = [
    'await app.waitFor("text:Native paused schedule");',
    'const filters = app.layout("id:scheduled-task-filters");',
    'const first = app.layout("id:scheduled-task-card >> nth=0");',
    'const second = app.layout("id:scheduled-task-card >> nth=1");',
    'const filterGap = first.y - (filters.y + filters.height);',
    'const cardGap = second.y - (first.y + first.height);',
    'expect(cardGap).toBeGreaterThan(0);',
    // Layout can round consecutive gaps to different whole points.
    'expect(Math.abs(filterGap - cardGap)).toBeLessThanOrEqual(1);',
  ];
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-host.js', steps, 60_000, [], 'android');
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('native scheduled tasks support filters, menus, paging, detail and session navigation', () => {
  const steps = [
    'await app.waitFor("text:Native daily schedule");',
    'expect(app.spanStyle("text:Schedule").fontSize).toBe(32);',
    'await app.press("id:schedules-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.startsWith("{\\"requests\\":")));',
    'const filterAudit = JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")));',
    'expect(app.shows("id:scheduled-search")).toBe(false);',
    `expect(app.shows(${JSON.stringify('label:' + english['mcpDropdown.actions.refreshAria'])})).toBe(false);`,
    'expect(app.shows("text:Native paused schedule")).toBe(true);',
    'await app.press("id:scheduled-filter-paused");',
    'expect(app.shows("text:Native daily schedule")).toBe(false);',
    'expect(app.shows("text:Native paused schedule")).toBe(true);',
    'await app.press("id:scheduled-filter-active");',
    'expect(app.shows("text:Native daily schedule")).toBe(true);',
    'expect(app.shows("text:Native paused schedule")).toBe(false);',
    'await app.press("id:scheduled-filter-all");',
    'await app.press("id:schedules-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\"auditReads\\":2")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toEqual({...filterAudit,auditReads:2});',
    'await app.press("label:More actions for Native daily schedule");',
    'await app.waitFor("text:Pause");',
    'await app.press("text:Pause");',
    'await app.waitFor("text:Schedule saved");',
    'await app.press("label:More actions for Native daily schedule");',
    'await app.waitFor("text:Resume");',
    'await app.press("text:Resume");',
    'await app.waitFor("text:Resume", {state:"gone"});',
    `await app.press(${JSON.stringify('label:' + english['sessions.scheduledTasks.history.filter.aria'].replace('{name}', 'Native daily schedule'))});`,
    'await app.waitFor("id:scheduled-history-clear");',
    'await app.waitFor("text:Native history newest");',
    'await app.press("id:scheduled-history-clear");',
    'await app.waitFor("id:scheduled-history-clear", {state:"gone"});',
    'await app.waitFor("text:Native history newest");',
    'expect(app.shows("id:scheduled-history-more")).toBe(false);',
    'await app.waitFor("text:Native history older");',
    'expect(app.shows("text:Open session")).toBe(false);',
    'expect(app.texts()).toContain("project · recorded-worktree");',
    'await app.press("text:Native history newest");',
    'await app.waitFor("text:session-newest");',
    'expect(app.texts()).toContain("/workspace/recorded-worktree");',
    'await app.back();',
    'await app.press("id:scheduled-tasks-tab");',
    'await app.press("text:Native daily schedule");',
    'await app.waitFor("text:Inspect native scheduled task history");',
    'await app.press("text:Run now");',
    'await app.waitFor("text:newly-started");',
    'expect(app.texts()).toContain("/workspace/project");',
    'await app.back();',
    'await app.back();',
    'app.onDialog(dialog => dialog.buttons.includes("Delete") ? "Delete" : null);',
    'await app.press("label:More actions for Native daily schedule");',
    'await app.waitFor("text:Native daily schedule", {state:"gone"});',
    'await app.press("id:schedules-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\"deletes\\":1")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toMatchObject({toggles:2,runs:1,deletes:1});',
    'expect(app.dialogs().length).toBeGreaterThanOrEqual(4);',
    'await app.press("id:scheduled-create");',
    'await app.waitFor("id:editor-done");',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected request|Invalid native response/);',
  ];
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-host.js', steps, 60_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
