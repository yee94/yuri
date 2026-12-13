import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { prepareInteractionEngineDriver } from './tests/chat-interaction-engine-driver';
import { createHost } from './tests/queue-goal-recovery-host.js';

const directory = path.dirname(fileURLToPath(import.meta.url));
const session = '/api/session/ses_1', query = '?directory=%2Fworkspace%2Fproject';
function run(steps: string[], options?: { promoteSteer?: boolean; firstSend?: boolean; queueAdmission?: 'accept' | 'reject' }) {
  const driver = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/queue-goal-recovery-host.js', [
    'await app.waitFor("text:Native conversation");',
    ...(options?.firstSend ? [] : [
      'await app.press("id:project-session-ses_1 >> nth=0");',
      'await app.waitFor("id:queue-edit-q-recover");',
      'await app.waitFor("id:chat-goal-row");',
    ]),
    ...steps,
  ], options, { platform: 'android', width: 390, height: 844 });
  try {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver.testFile, '--web-host', driver.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 60_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { driver.dispose(); }
}
const receipt = (counts: string) => [
  'await app.press("id:chat-header-root >> id:chat-header-details");',
  `await app.waitUntil(() => app.texts().some(text => text.includes(${JSON.stringify(`QUEUE_RECOVERY ${counts}`)})));`,
  'await app.press("id:chat-metadata-close");',
  'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
];

test('isolated Host models committed DELETE with lost ACK and denies stale or selection-bearing writes', () => {
  const host = createHost(), expectedHost = host.call('connection.list').runtimeScope;
  const request = (path: string, method = 'GET', body?: unknown) => host.call('runtime.request', { path, method, ...(body ? { body } : {}), expectedHost });
  expect(request(`${session}/inbox${query}`).body.data).toHaveLength(3);
  expect(() => host.call('runtime.request', { path: `${session}/inbox/q-recover${query}`, method: 'DELETE' })).toThrow('request scope');
  expect(request(`${session}/inbox/q-recover${query}`, 'DELETE').status).toBe(503);
  expect(request(`${session}/inbox${query}`).body.data.map(item => item.id)).toEqual(['q-remove', 'q-steer']);
  expect(request(`${session}/message/q-recover${query}`).status).toBe(404);
  expect(request(`${session}/inbox/q-recover${query}`, 'DELETE').status).toBe(404);
  expect(() => request(`${session}/prompt${query}`, 'POST', { id: 'new', text: 'Recover queued input', delivery: 'queue', model: 'must-not-apply' })).toThrow('Unsafe queue');
});

test('production App recovers cancelled queue input and files beside a live Goal without repeating DELETE', () => {
  run([
    'expect(app.count("id:chat-queue-goal-divider")).toBe(1);',
    'await app.press("id:queue-edit-q-recover");',
    'await app.waitFor("id:chat-toast-action");',
    'expect(app.count("id:queue-edit-recovery")).toBe(0);',
    'expect(app.value("id:composer")).toBe("Recover queued input");',
    'expect(app.texts()).toContain("queued.txt");',
    'await expect(app.press("id:send")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });',
    'await app.press("id:chat-toast-action");',
    'await app.waitUntil(() => app.enabled("id:send"));',
    'expect(app.value("id:composer")).toBe("Recover queued input");',
    'expect(app.texts()).toContain("queued.txt");',
    'expect(app.shows("id:queue-edit-q-recover")).toBe(false);',
    'expect(app.shows("id:queue-edit-q-remove")).toBe(true);',
    'expect(app.shows("id:queue-edit-q-steer")).toBe(true);',
    'expect(app.shows("text:Synthetic existing Goal")).toBe(true);',
    ...receipt('delete=1 remove=0 steer=0 prompt=0'),
    'await app.press("id:send");',
    'await app.waitUntil(() => app.value("id:composer") === "");',
    'await app.waitFor("id:chat-queue >> text:Recover queued input");',
    'expect(app.count("id:chat-queue >> text:Recover queued input")).toBe(1);',
    'expect(app.shows("id:chat-goal-row")).toBe(true);',
    ...receipt('delete=1 remove=0 steer=0 prompt=1'),
  ]);
}, 75_000);

test.each(['accept', 'reject'] as const)('production App paints a single-line pending queue row before Host %s', queueAdmission => {
  const body = `${'Long queue preview '.repeat(12)}\nSecond authored line`;
  run([
    'await app.setViewport(320, 874);',
    'await app.waitFor("id:stop");',
    `await app.type("id:composer", ${JSON.stringify(body)});`,
    'await app.press("id:send");',
    'expect(app.value("id:composer")).toBe("");',
    'expect(app.shows("id:chat-queue >> text:Queuing…")).toBe(true);',
    'expect(app.shows("id:send-loading")).toBe(false);',
    'expect(app.shows("id:session-send-flight")).toBe(false);',
    'const preview = "text:" + "Long queue preview ".repeat(12) + "...";',
    'expect(app.count("id:chat-queue >> " + preview)).toBe(1);',
    'expect(app.layout("id:chat-queue >> " + preview).height).toBeLessThanOrEqual(20);',
    'expect(app.shows("text:Second authored line")).toBe(false);',
    ...(queueAdmission === 'accept' ? ['await app.type("id:composer", "Next draft while queuing");'] : []),
    'await app.waitFor("text:Queuing…", { state: "gone" });',
    ...(queueAdmission === 'accept' ? [
      'expect(app.count("id:chat-queue >> " + preview)).toBe(1);',
      'expect(app.layout("id:chat-queue >> " + preview).height).toBeLessThanOrEqual(20);',
      'expect(app.value("id:composer")).toBe("Next draft while queuing");',
    ] : [
      `await app.waitUntil(() => app.value("id:composer") === ${JSON.stringify(body)});`,
      'expect(app.count("id:chat-queue >> " + preview)).toBe(0);',
    ]),
  ], { queueAdmission });
}, 75_000);

test('production App starts the steer flight on delayed delivery and preserves the editable draft', () => {
  run([
    'await app.press("id:compact-edit");',
    'await app.type("id:composer", "Draft stays active");',
    'await app.press("id:queue-steer-q-steer");',
    'await app.waitFor("id:queue-steering-q-steer");',
    'await app.waitFor("id:session-send-flight");',
    'await app.waitFor("id:queue-row-q-steer", { state: "gone" });',
    'await app.waitFor("id:session-send-flight", { state: "gone" });',
    'await app.waitFor("text:Steer queued input");',
    'expect(app.count("text:Steer queued input")).toBe(1);',
    'if (app.shows("id:compact-edit")) await app.press("id:compact-edit");',
    'await app.waitFor("id:composer-resize-handle");',
    'expect(app.value("id:composer")).toBe("Draft stays active");',
    'await app.type("id:composer", "x");',
    'expect(app.value("id:composer")).toBe("Draft stays activex");',
  ], { promoteSteer: true });
}, 75_000);

test('production App carries the first message preview across new-session navigation and the destination editor accepts input', () => {
  run([
    'await app.press("id:projects-menu-p1");',
    'await app.press("id:projects-option-newSession");',
    'await app.waitFor("id:new-session-composer");',
    'await app.type("id:new-session-composer", "First prompt across navigation");',
    'await app.press("id:send");',
    // The flight can settle directly in the headless engine; the preview and its delivered row must both appear.
    'await app.waitFor("id:new-session-send-preview");',
    'await app.waitFor("id:transcript");',
    'await app.waitUntil(() => app.texts().some(text => text.startsWith("First prompt across navigation")));',
    'expect(app.texts().filter(text => text.startsWith("First prompt across navigation")).length).toBe(1);',
    // The preview can settle before the destination composer is mounted.
    'await app.waitUntil(() => app.shows("id:compact-edit") || app.shows("id:composer-resize-handle"));',
    'if (app.shows("id:compact-edit")) await app.press("id:compact-edit");',
    'await app.type("id:composer", "x");',
    'expect(app.value("id:composer")).toBe("x");',
  ], { firstSend: true });
}, 75_000);

test('production App previews the selected starter and opens its new session without focusing the composer', () => {
  run([
    'await app.press("id:projects-menu-p1");',
    'await app.press("id:projects-option-newSession");',
    'await app.waitFor("id:new-session-preset-explore");',
    'if (!app.enabled("id:new-session-preset-explore") && app.shows("id:new-session-presets-expand")) await app.press("id:new-session-presets-expand");',
    'await app.waitUntil(() => app.enabled("id:new-session-preset-explore"));',
    'await app.press("id:new-session-preset-explore");',
    // The headless engine can reveal the preview directly when it has no measurable starter flight.
    'await app.waitFor("id:new-session-send-preview");',
    'await app.waitFor("id:transcript");',
    'await app.waitFor("id:compact-edit");',
    'await app.waitUntil(() => app.texts().some(text => text.startsWith("Give me a high-level tour of this codebase.")));',
    'expect(app.texts().filter(text => text.startsWith("Give me a high-level tour of this codebase.")).length).toBe(1);',
    'await app.keyboard.press("x");',
    'expect(app.shows("id:compact-edit")).toBe(true);',
    'await app.press("id:compact-edit");',
    'await app.waitFor("id:composer-resize-handle");',
    'expect(app.value("id:composer")).toBe("");',
  ], { firstSend: true });
}, 75_000);

test('production App keeps three queue items and an unrelated draft isolated from Goal pause/resume/clear', () => {
  run([
    'await app.press("id:compact-edit");',
    'await app.waitFor("id:composer-resize-handle");',
    'await app.type("id:composer", "Unrelated draft stays untouched");',
    'await app.press("id:chat-goal-toggle");',
    'await app.waitFor("text:Paused");',
    'expect(app.value("id:composer")).toBe("Unrelated draft stays untouched");',
    'expect(app.shows("id:queue-edit-q-recover")).toBe(true);',
    'await app.press("id:chat-goal-toggle");',
    'await app.waitFor("text:Active");',
    'await app.press("id:queue-steer-q-steer");',
    'await app.waitFor("id:queue-steering-q-steer");',
    'expect(app.value("id:composer")).toBe("Unrelated draft stays untouched");',
    'await app.waitUntil(() => app.enabled("id:queue-remove-q-remove"));',
    'await app.press("id:queue-remove-q-remove");',
    'await app.waitFor("text:Queue operation failed.");',
    'expect(app.shows("text:HTTP 503: Synthetic cancellation unavailable")).toBe(false);',
    'expect(app.shows("id:queue-remove-q-remove")).toBe(true);',
    'await app.press("id:queue-remove-q-remove");',
    'await app.waitUntil(() => !app.shows("id:queue-remove-q-remove"));',
    'await app.press("id:chat-goal-details");',
    'await app.waitFor("id:chat-goal-panel-clear");',
    'await app.press("id:chat-goal-panel-clear");',
    'await app.waitUntil(() => !app.shows("id:chat-goal-row") && !app.shows("id:chat-goal-panel"));',
    'expect(app.shows("id:queue-edit-q-recover")).toBe(true);',
    'expect(app.shows("id:queue-steering-q-steer")).toBe(true);',
    'expect(app.value("id:composer")).toBe("Unrelated draft stays untouched");',
    'expect(app.count("id:chat-queue-goal-divider")).toBe(0);',
    ...receipt('delete=0 remove=2 steer=1 prompt=0'),
  ]);
}, 75_000);
