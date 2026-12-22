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
    'expect(app.spanStyle("text:Automation").fontSize).toBe(32);',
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
    'await app.press("id:scheduled-run-older");',
    'await app.waitFor("id:scheduled-run-page");',
    'await app.waitFor("text:Script detail log");',
    'await app.press("text:Open session");',
    'await app.waitFor("text:session-older");',
    'await app.back();',
    'await app.waitFor("id:scheduled-run-page");',
    'await app.back();',
    'await app.waitFor("id:scheduled-run-page", {state:"gone"});',
    'await app.waitFor("id:scheduled-run-older");',
    'expect(app.shows("id:scheduled-run-detail")).toBe(false);',
    'await app.press("text:Native history newest");',
    'await app.waitFor("text:session-newest");',
    'expect(app.texts()).toContain("/workspace/recorded-worktree");',
    'await app.back();',
    'await app.press("id:scheduled-tasks-tab");',
    'await app.press("text:Native daily schedule");',
     'await app.waitFor("label:Workflow");',
    'await app.waitFor("id:scheduled-script-missing-dependencies");',
    'await app.press("text:Run now");',
    'await app.waitFor("text:newly-started");',
    'expect(app.texts()).toContain("/workspace/project");',
    'await app.back();',
    'await app.back();',
    'await app.press("label:More actions for Native daily schedule");',
    'await app.press("text:Delete");',
    'await app.waitFor("id:native-confirm-dialog");',
    'await app.press("id:native-confirm-action-delete");',
    'await app.waitFor("text:Native daily schedule", {state:"gone"});',
    'await app.press("id:schedules-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\"deletes\\":1")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toMatchObject({toggles:2,runs:1,deletes:1});',
    'await app.press("id:scheduled-create");',
    'await app.waitFor("id:scheduled-script-source");',
    'await app.waitFor("id:scheduled-script-ai-prompt");',
    'await app.press("text:Test run");',
    'await app.waitFor("id:scheduled-script-report");',
    'expect(app.texts()).toContain("[info] test log");',
    'await app.type("id:scheduled-script-ai-prompt", "Daily check at 8:30");',
    'await app.press("id:scheduled-script-ai-submit");',
    'await app.waitFor("text:pinned");',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected request|Invalid native response/);',
  ];
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-host.js', steps, 60_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.each(['ios', 'android', 'macos'])('%s run detail shows scannable step cards with targets, previews, jump actions and expandable raw details', platform => {
  const steps = [
    `await app.setViewport(${platform === 'macos' ? '1024, 900' : '350, 780'});`,
    'await app.waitFor("id:scheduled-history-tab");',
    'await app.press("id:scheduled-history-tab");',
    'await app.waitFor("id:scheduled-run-older");',
    'await app.press("id:scheduled-run-older");',
    'await app.waitFor("id:run-step-3");',
    'await app.waitFor("text:Morning Bot");',
    'const initialTexts = app.texts();',
    'expect(initialTexts).toContain("Reuse session");',
    'expect(initialTexts).toContain("Native workspace");',
    'expect(initialTexts).toContain("Send instructions");',
    'expect(initialTexts).toContain("Message assistant");',
    'expect(initialTexts).toContain("Say hi to user");',
    'expect(initialTexts).toContain("Hi there!");',
    'expect(initialTexts).not.toContain("You");',
    'expect(initialTexts.some(item => item.startsWith("Long instruction"))).toBe(true);',
    'const card = app.layout("id:run-step-card-2"), page = app.layout("id:scheduled-run-page");',
    'expect(card.x + card.width).toBeLessThanOrEqual(page.x + page.width + 1);',
    'expect(card.height).toBeLessThan(180);',
    'await app.press("id:run-step-2");',
    'await app.waitFor("text:yuri.sessions.prompt · Line 11");',
    'await app.press("id:run-step-2");',
    'await app.waitFor("text:yuri.sessions.prompt · Line 11", {state:"gone"});',
    'await app.press("text:Open chat");',
    'await app.waitFor("text:pinned");',
    'await app.back();',
    'await app.waitFor("id:run-console");',
    'expect(app.texts()).toContain("[warn] delayed response");',
    'await app.press("id:run-result-toggle");',
    'await app.waitFor("text:Return value");',
    'await app.press("id:run-result-toggle");',
    'await app.waitFor("text:Raw");',
  ];
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-host.js', steps, 60_000, [], platform);
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.each(['windows', 'ios'])('%s sends a schedule request to the pinned assistant and retries with the same message ID', platform => {
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-host.js', [
    `await app.setViewport(${platform === 'windows' ? '460, 830' : '350, 780'});`,
    'await app.waitFor("id:scheduled-create");',
    'await app.press("id:scheduled-create");',
    'await app.waitFor("id:scheduled-script-ai-prompt");',
    'const input = app.layout("id:scheduled-script-ai-prompt"), action = app.layout("id:scheduled-script-ai-submit");',
    'expect(action.y - input.y - input.height).toBeGreaterThanOrEqual(8);',
    'await app.waitFor("id:scheduled-assistant-avatar");',
    'await app.waitFor("text:Morning Bot");',
    'await app.type("id:scheduled-script-ai-prompt", "每天早上助手给我打招呼");',
    'await app.press("id:scheduled-script-ai-submit");',
    'await app.waitFor("id:scheduled-script-ai-error");',
    'await app.press("id:scheduled-script-ai-submit");',
    'await app.waitFor("text:pinned");',
    'await app.waitFor("text:/morning");',
  ], 60_000, [], platform);
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('without a pin, schedule detail shows and sends to the first visible contact', () => {
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-unpinned-host.js', [
    'await app.waitFor("text:Native daily schedule");',
    'await app.press("text:Native daily schedule");',
    'await app.waitFor("text:Recent Bot");',
    'await app.type("id:scheduled-script-ai-prompt", "改成每天早上八点");',
    'await app.press("id:scheduled-script-ai-submit");',
    'await app.waitFor("text:recent");',
  ], 60_000, [], 'windows');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.each(['detail', 'editor'])('schedule %s sends the pinned assistant the existing task identity', page => {
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-host.js', [
    'await app.waitFor("text:Native daily schedule");',
    'await app.press("text:Native daily schedule");',
    'await app.waitFor("id:scheduled-task-edit");',
    ...(page === 'editor' ? ['await app.press("id:scheduled-task-edit");', 'await app.waitFor("id:scheduled-script-source");'] : []),
    'await app.waitFor("id:scheduled-assistant-avatar");',
    'await app.type("id:scheduled-script-ai-prompt", "改成每天早上八点");',
    'await app.press("id:scheduled-script-ai-submit");',
    'await app.waitFor("text:pinned");',
  ], 60_000, [], 'ios');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('scheduled script editor shows missing tools and reuses the completion catalog', () => {
  const steps = [
    'await app.waitFor("text:Native daily schedule");',
    'await app.press("text:Native daily schedule");',
    'await app.waitFor("id:scheduled-script-missing-dependencies");',
    `await app.press(${JSON.stringify('label:' + english['sessions.scheduledTasks.dialog.actions.edit'])});`,
    'await app.waitFor("id:scheduled-script-source");',
    'await app.waitFor("id:scheduled-script-missing-dependencies");',
    'await app.press("id:schedules-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\\"scriptApiReads\\\":1")));',
    'await app.type("id:scheduled-script-source", "\\nawait yuri.plugins.demo");',
    'await app.keyboard.press(".");',
    'await app.waitFor("text:readItem");',
    'await app.keyboard.press("escape");',
    'for (let i = 0; i < 50; i++) await app.type("id:scheduled-script-source", "x");',
    'await app.press("id:schedules-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\\"auditReads\\\":2")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\\"requests\\\":"))).scriptApiReads).toBe(1);',
  ];
  const result = runSettingsEngineFixture(directory, 'schedules-test-app.tsx', 'tests/schedules-host.js', steps, 60_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
