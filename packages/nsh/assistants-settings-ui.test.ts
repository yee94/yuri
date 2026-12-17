import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { dict as english } from '../ui/src/lib/i18n/messages/en';

const directory = path.dirname(fileURLToPath(import.meta.url));
test.each(['macos', 'ios', 'android'])('%s channel dialogs show the QR and editable credential forms', platform => {
  const desktop = platform === 'macos';
  const steps = [
    desktop ? 'await app.setViewport(740, 540);' : 'await app.setViewport(390, 844);',
    'await app.waitFor("text:HTTP 503: fixture_catalog_offline");',
    'await app.press("id:assistants-settings-fixture-leave");',
    'await app.waitFor("id:assistants-settings-away");',
    'await app.back();',
    'await app.waitFor("id:assistant-settings-edit-bot/a");',
    'await app.press("id:assistant-settings-edit-bot/a");',
    'await app.press("id:assistant-channel-weixin");',
    'await app.waitFor("id:assistant-weixin-connect");',
    'expect(app.layout("id:assistant-weixin-connect").height).toBeGreaterThan(0);',
    ...(desktop ? ['expect(app.layout("id:assistant-channel-body").height).toBeGreaterThan(250);'] : []),
    'await app.press("id:assistant-weixin-connect");',
    'await app.waitFor("text:Scan and confirm in WeChat");',
    'expect(app.layout("id:assistant-weixin-qr").width).toBe(224);',
    'await app.press("id:assistant-weixin-cancel");',
    'await app.waitFor("id:assistant-weixin-connect");',
    'await app.press("id:assistant-channel-close");',
    'await app.waitFor("id:assistant-channel-close", {state:"gone"});',
    'for (const provider of ["wecom", "feishu", "dingtalk"]) {',
    '  await app.press(`id:assistant-channel-${provider}`);',
    '  if (provider === "feishu") { await app.waitFor("id:assistant-channel-refresh"); await app.press("id:assistant-channel-refresh"); }',
    '  await app.waitFor("id:assistant-channel-client");',
    ...(desktop ? ['  expect(app.layout("id:assistant-channel-body").height).toBeGreaterThan(250);'] : []),
    '  expect(app.layout("id:assistant-channel-client").height).toBeGreaterThan(0);',
    '  expect(app.enabled("id:assistant-channel-save")).toBe(false);',
    '  await app.type("id:assistant-channel-client", "sample-app");',
    '  await app.type("id:assistant-channel-secret", "synthetic");',
    '  await app.type("id:assistant-channel-owner", "sample-owner");',
    '  expect(app.enabled("id:assistant-channel-save")).toBe(true);',
    '  await app.press("id:assistant-channel-close");',
    '  await app.waitFor("id:assistant-channel-close", {state:"gone"});',
    '}',
  ];
  const result = runSettingsEngineFixture(directory, 'assistants-settings-test-app.tsx', 'tests/assistants-settings-host.js', steps, 60_000, [], platform);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('native Bot settings collection routes to configuration, transfers channel fields and confirms destructive wipe', () => {
  const steps = [
    'await app.setViewport(350, 750);',
    'await app.waitFor("text:HTTP 503: fixture_catalog_offline");',
    'expect(app.enabled("id:assistant-settings-create")).toBe(false);',
    'expect(app.shows("id:assistant-settings-retry")).toBe(false);',
    'await app.press("id:assistants-settings-fixture-leave");', 'await app.waitFor("id:assistants-settings-away");', 'await app.back();',
    'await app.waitFor("id:assistant-settings-edit-bot/a");',
    'const group = app.layout("id:assistant-settings-group"), first = app.layout("id:assistant-settings-edit-bot/a"), second = app.layout("id:assistant-settings-edit-bot/b");',
    'expect([group.x, group.width, first.x, first.width, second.x, second.width]).toEqual([16, 318, 17, 317, 17, 317]);',
    'expect(second.y - first.y - first.height).toBe(0);',
    'expect(app.layout("id:assistant-settings-create").y < first.y).toBe(true);',
    'expect(app.accessibility("id:assistant-settings-edit-bot/b").label).toContain("Another bot with a long display name");',
    'await app.press("id:assistant-settings-edit-bot/a");',
    'await app.waitFor("text:Message channels");',
    'const botSave = app.layout("id:features-bot-save"); expect([botSave.width, botSave.height]).toEqual([40, 40]);',
    'expect(app.shows("id:features-model-picker")).toBe(true);',
    'expect(app.texts()).not.toContain("Back to chat");',
    'expect(app.texts()).not.toContain("Retry");',
    'expect(app.texts()).not.toContain("Try again");',
    'expect(app.texts()).not.toContain("Bots are unavailable on this instance.");',
    'expect(app.shows("id:opened-contact")).toBe(false);',
    'await app.press("text:Linked native schedule");',
    'await app.waitFor("text:Fixture linked schedule prompt");',
    'expect(app.texts()).toContain("/workspace/project");',
    'await app.back();',
    'await app.press("id:assistant-channel-feishu");',
    'await app.waitFor("id:assistant-channel-refresh");',
    'await app.press("id:assistant-channel-refresh");',
    'await app.waitFor("text:Currently linked to Previous bot");',
    'await app.press("text:Move connection to this bot");',
    'await app.press("id:native-confirm-action-transfer");',
    'await app.waitFor("text:Connected");',
    'await app.waitUntil(() => app.enabled("id:assistant-channel-client") && app.enabled("id:assistant-channel-owner"));',
    'const channelSave = app.layout("id:assistant-channel-save"); const channelClose = app.layout("id:assistant-channel-close");',
    'expect([channelSave.width, channelSave.height, channelSave.y]).toEqual([40, 40, channelClose.y]);',
    'expect(channelSave.x).toBeGreaterThan(channelClose.x);',
    'expect(app.value("id:assistant-channel-client")).toBe("imported-client");',
    'expect(app.value("id:assistant-channel-owner")).toBe("imported-owner");',
    'expect(app.value("id:assistant-channel-secret")).toBe("");',
    'await app.press("id:assistant-channel-save");',
    'await app.waitFor("id:assistant-channel-client", {state:"gone"});',
    'expect(app.shows("id:features-bot-cancel")).toBe(false);',
    'const actionsCard = app.layout("id:features-bot-actions"), clearBtn = app.layout("id:assistant-clear-history"), deleteBtn = app.layout("id:features-bot-delete");',
    'expect(clearBtn.y).toBeGreaterThanOrEqual(actionsCard.y);',
    'expect(deleteBtn.y).toBeGreaterThanOrEqual(clearBtn.y + clearBtn.height - 1);',
    'expect(deleteBtn.y + deleteBtn.height).toBeLessThanOrEqual(actionsCard.y + actionsCard.height + 1);',
    'const beforeCancel = app.host.calls().length;',
    'await app.press("id:assistant-clear-history");',
    'await app.press("id:native-confirm-action-cancel");',
    'expect(app.host.calls().length).toBe(beforeCancel);',
    'await app.press("id:assistants-settings-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.startsWith("{\\"requests\\":")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toMatchObject({transfers:1,channelWrites:1,clearAttempts:0});',
    'await app.press("id:assistant-clear-history");',
    'await app.press("id:native-confirm-action-clear");',
    'await app.waitFor("text:Chat history cleared");',
    'await app.waitFor("id:assistant-history-feedback", {state:"gone"});',
    'await app.press("id:assistants-settings-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\"clearAttempts\\":1")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toMatchObject({transfers:1,channelWrites:1,clearAttempts:1,contactReads:0});',
    'expect(app.texts().join("\\n")).not.toContain("Unexpected assistant fixture request");',
    'await app.back();',
    'await app.waitFor("id:assistant-settings-catalog");',
    'await app.press("id:assistant-settings-create");',
    'await app.waitFor("text:Generate a random avatar");',
  ];
  const result = runSettingsEngineFixture(directory, 'assistants-settings-test-app.tsx', 'tests/assistants-settings-host.js', steps, 60_000, [], 'ios');
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('native Bot history reset keeps an unknown result after empty history checks and never replays the confirmed reset', () => {
  const steps = [
    'await app.waitFor("text:HTTP 503: fixture_catalog_offline");',
    'await app.press("id:assistants-settings-fixture-leave");', 'await app.waitFor("id:assistants-settings-away");', 'await app.back();',
    'await app.waitFor("id:assistant-settings-edit-bot/a");',
    'await app.press("id:assistant-settings-edit-bot/a");',
    'await app.waitFor("id:assistant-clear-history");',
    'await app.press("id:assistants-settings-fixture-unknown-reset");',
    'await app.waitFor("text:Unknown reset scenario armed");',
    'await app.press("id:assistant-clear-history");',
    'await app.press("id:native-confirm-action-clear");',
    'await app.waitFor("text:HTTP 500: fixture_clear_failed");',
    'expect(app.shows("id:assistant-clear-history")).toBe(true);',
    'expect(app.shows("text:Chat history cleared")).toBe(false);',
    'await app.waitFor("id:assistant-history-feedback", {state:"gone"});',
    'await app.press("id:assistants-settings-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\"clearAttempts\\":1")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toMatchObject({clearAttempts:1,contactReads:0});',
    'await app.press("id:assistant-clear-history");',
    `await app.waitFor(${JSON.stringify('text:' + english['assistants.state.unavailable'])});`,
    'await app.waitFor("id:assistant-history-feedback", {state:"gone"});',
    'await app.press("id:assistants-settings-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\"contactReads\\":1")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toMatchObject({clearAttempts:1,contactReads:1});',
    'await app.press("id:assistant-clear-history");',
    `await app.waitFor(${JSON.stringify('text:' + english['assistants.state.unavailable'])});`,
    'await app.waitFor("id:assistant-history-feedback", {state:"gone"});',
    'await app.press("id:assistants-settings-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\"contactReads\\":2")));',
    'expect(JSON.parse(app.texts().find(text => text.startsWith("{\\"requests\\":")))).toMatchObject({clearAttempts:1,contactReads:2});',
    'expect(app.shows("id:native-confirm-dialog")).toBe(false);',
    'expect(app.shows("text:Chat history cleared")).toBe(false);',
    'expect(app.texts().join("\\n")).not.toContain("Unexpected assistant fixture request");',
  ];
  const result = runSettingsEngineFixture(directory, 'assistants-settings-test-app.tsx', 'tests/assistants-settings-host.js', steps, 60_000, [], 'ios');
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.each(['macos', 'ios'])('%s channel list shows error status and places Reconnect above form inputs on error', platform => {
  const desktop = platform === 'macos';
  const steps = [
    desktop ? 'await app.setViewport(740, 540);' : 'await app.setViewport(390, 844);',
    'await app.waitFor("text:HTTP 503: fixture_catalog_offline");',
    'await app.press("id:assistants-settings-fixture-leave");',
    'await app.waitFor("id:assistants-settings-away");',
    'await app.back();',
    'await app.waitFor("id:assistant-settings-edit-bot/b");',
    'await app.press("id:assistant-settings-edit-bot/b");',
    'await app.waitFor("id:assistant-channel-status-wecom");',
    'expect(app.texts().join("\\n")).toContain("Connection error");',
    'await app.press("id:assistant-channel-wecom");',
    'await app.waitFor("id:assistant-channel-reconnect");',
    'await app.waitFor("id:assistant-channel-client");',
    'expect(app.layout("id:assistant-channel-reconnect").y).toBeLessThan(app.layout("id:assistant-channel-client").y);',
    'await app.press("id:assistant-channel-reconnect");',
    'await app.waitFor("text:Connected");',
    'expect(app.layout("id:assistant-channel-reconnect").y).toBeGreaterThan(app.layout("id:assistant-channel-client").y);',
    'await app.press("id:assistant-channel-close");',
    'await app.waitFor("id:assistant-channel-close", {state:"gone"});',
    'await app.waitFor("id:assistant-channel-status-wecom");',
    'expect(app.texts().join("\\n")).toContain("Connected");',
  ];
  const result = runSettingsEngineFixture(directory, 'assistants-settings-test-app.tsx', 'tests/assistants-settings-host.js', steps, 60_000, [], platform);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
