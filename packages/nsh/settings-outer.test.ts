import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';

const directory = path.dirname(fileURLToPath(import.meta.url));
function nativeTest(steps: string[], platform?: 'ios' | 'android') {
  const result = runSettingsEngineFixture(directory, 'settings-outer-test-app.tsx', 'tests/settings-outer-host.js', steps, 35_000, ['notification.status', 'notification.openSettings', 'notification.configure', 'connection.select'], platform);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}
const providerAudit = (visibilityAttempts: number, modelAttempts: number) => [
  'await app.press("id:settings-provider-fixture-audit");',
  `await app.waitUntil(() => app.texts().some(text => text.startsWith(${JSON.stringify(`{"visibilityAttempts":${visibilityAttempts},"modelAttempts":${modelAttempts},`)})));`,
];
const providerSnapshot = 'JSON.parse(app.texts().find(text => text.startsWith("{\\"visibilityAttempts\\":")))';
const preferenceAudit = ['await app.waitFor("id:settings-preferences-feedback", { state: "gone" });', ...providerAudit(0, 0)];

test('project settings has a real list/editor, retains a failed draft and round-trips only its metadata', () => {
  nativeTest([
    'await app.waitUntil(() => app.enabled("id:settings-project-fixture-open"));',
    'await app.press("id:settings-project-fixture-open");',
    'await app.waitFor("text:Native workspace");',
    'await app.press("text:Native workspace");',
    'await app.waitFor("id:settings-project-label");',
    'await app.type("id:settings-project-label", "Edited project");',
    'const draft = app.value("id:settings-project-label");',
    'await app.press("id:settings-project-save");',
    'await app.waitFor("text:HTTP 409: Fixture project conflict");',
    'expect(app.value("id:settings-project-label")).toBe(draft);',
    'await app.press("id:settings-project-save");',
    'await app.waitFor("text:Saved");',
    'await app.back();',
    'await app.waitFor("text:" + draft);',
    'await app.press("text:" + draft);',
    'await app.waitFor("id:settings-project-label");',
    'expect(app.value("id:settings-project-label")).toBe(draft);',
  ]);
}, 45_000);

test('behavior retries only the failed stage and confirms the Host readback before clearing the draft', () => {
  nativeTest([
    'await app.setViewport(350, 560);',
    'await app.waitFor("text:Behavior");',
    'await app.press("text:Behavior");',
    'await app.waitFor("id:settings-behavior-prompt");',
    'const save = "id:settings-basics-save"; await app.waitFor(save); const header = app.layout(save);',
    'const editor = app.layout("id:settings-behavior-prompt");',
    'const preset = app.layout("id:settings-basics-responseStylePreset");',
    'expect(header.width).toBe(40); expect(header.height).toBe(40);',
    'expect(editor.height).toBeGreaterThanOrEqual(160);',
    'expect(preset.width).toBeLessThanOrEqual(0.6 * (314 - 30));',
    'await app.scroll("id:settings-basics-scroll", 280);',
    'expect(app.layout(save).y).toBe(header.y);',
    'await app.scroll("id:settings-basics-scroll", -280);',
    'await app.type("id:settings-behavior-prompt", "\\nNative fixture rules\\n" + "Preserve this long instruction line.\\n".repeat(14));',
    'await app.type("id:settings-basics-responseStyleCustomInstructions", "Native fixture response style");',
    'const draft = app.value("id:settings-behavior-prompt");',
    'await app.press("id:settings-basics-save");',
    'await app.waitFor("text:HTTP 409: Fixture behavior conflict");',
    'expect(app.value("id:settings-behavior-prompt")).toBe(draft);',
    'await app.press("id:settings-basics-save");',
    'await app.waitFor("id:settings-behavior-retry");',
    'expect(app.value("id:settings-behavior-prompt")).toBe(draft);',
    'expect(app.texts().includes("Behavior saved successfully")).toBe(false);',
    'await app.waitUntil(() => app.enabled("id:settings-behavior-retry"));',
    'await app.press("id:settings-behavior-retry");',
    'await app.waitUntil(() => app.enabled("id:settings-behavior-retry"));',
    'expect(app.texts().includes("Behavior saved successfully")).toBe(false);',
    'await app.press("id:settings-behavior-retry");',
    'await app.waitFor("text:Behavior saved successfully");',
    'await app.back();',
    'await app.press("text:Behavior");',
    'await app.waitFor("id:settings-behavior-prompt");',
    'expect(app.value("id:settings-behavior-prompt")).toBe(draft.endsWith("\\n") ? draft : draft + "\\n");',
    'expect(app.value("id:settings-basics-responseStyleCustomInstructions")).toBe("Native fixture response style");',
  ]);
}, 45_000);

test('instances keeps saved connections in bounded rows and cancelling deletion leaves the exact instance intact', () => {
  nativeTest([
    'await app.setViewport(350, 650);',
    'await app.press("id:settings-nav-instances");',
    'const first = "id:connection-row-outer-settings-fixture";',
    'const other = "id:connection-row-outer-settings-fixture-other";',
    'const remove = "id:connection-delete-outer-settings-fixture-other";',
    'await app.waitFor(other);',
    'expect(app.layout(first).x).toBe(17);',
    'expect(app.layout(first).width).toBe(317);',
    'expect(app.layout(other).y).toBe(app.layout(first).y + app.layout(first).height);',
    'expect(app.layout(remove).width).toBe(36);',
    'expect(app.accessibility(remove).label).toContain("Synthetic B");',
    'expect(app.enabled("id:connection-switch-outer-settings-fixture")).toBe(false);',
    'expect(app.enabled("id:connection-switch-outer-settings-fixture-other")).toBe(true);',
    'expect(app.texts().some(text => text.includes("https://settings-"))).toBe(false);',
    'expect(app.shows("id:connection-rename-outer-settings-fixture")).toBe(false);',
    'await app.press("id:connection-edit-outer-settings-fixture");',
    'await app.waitFor("text:edit:outer-settings-fixture");',
    'await app.press("id:connection-edit-outer-settings-fixture-other");',
    'await app.waitFor("text:edit:outer-settings-fixture-other");',
    'app.onDialog(() => "Cancel");',
    'await app.press(remove);',
    'expect(app.dialogs().length).toBe(1);',
    'expect(JSON.stringify(app.dialogs()[0])).toContain("Synthetic B");',
    'expect(app.shows(other)).toBe(true);',
    'expect(app.shows(first)).toBe(true);',
    'await app.press("id:settings-instances-use-link");',
    'await app.waitFor("id:welcome-pairing-link");',
    'expect(app.shows("id:welcome-open-history")).toBe(false);',
    'await app.type("id:welcome-pairing-link", "invalid");',
    'await app.press("id:welcome-pairing-submit");',
    'await app.waitFor("id:welcome-sheet-error");',
    'await app.press("id:welcome-sheet-close");',
    'await app.waitUntil(() => app.enabled("id:settings-instances-use-link"));',
    'expect(app.shows(other)).toBe(true);',
    'const switchTarget = "id:connection-switch-outer-settings-fixture-other";',
    'await app.press(switchTarget);',
    'await app.waitFor("text:Could not reach that Yuri server.");',
    'expect(app.enabled("id:connection-switch-outer-settings-fixture")).toBe(false);',
    'await app.press(switchTarget);',
    'await app.waitFor("id:settings-nav-instances");',
    'await app.press("id:settings-nav-instances");',
    'await app.waitFor(switchTarget);',
    'expect(app.enabled(switchTarget)).toBe(false);',
  ]);
}, 45_000);

test('built-in skills and supporting files remain readable without exposing writable controls', () => {
  nativeTest([
    'await app.waitFor("text:Skills");',
    'await app.press("text:Skills");',
    'await app.waitFor("text:builtin-fixture");',
    'await app.press("text:builtin-fixture");',
    'await app.waitFor("text:Read only fixture instructions");',
    'expect(app.texts().includes("Save")).toBe(false);',
    'expect(app.texts().includes("Delete")).toBe(false);',
    'await app.press("text:reference.md");',
    'await app.waitFor("text:Read only supporting file");',
    'expect(app.texts().includes("Save")).toBe(false);',
    'expect(app.texts().includes("Delete")).toBe(false);',
    'await app.back();',
    'await app.waitFor("text:Read only fixture instructions");',
  ]);
}, 45_000);

test('Android notification settings keep event preferences without iOS permission and test actions', () => {
  nativeTest([
    'await app.press("text:Notifications");',
    'await app.waitUntil(() => app.enabled("id:notification-enable-off"));',
    'await app.waitFor("text:Notification Events");',
    'expect(app.shows("id:notification-status")).toBe(false);',
    'expect(app.shows("id:notification-settings")).toBe(false);',
    'expect(app.shows("id:notification-test")).toBe(false);',
    'expect(app.texts().join(" ").includes("iOS")).toBe(false);',
  ], 'android');
}, 45_000);

test('native notification permission and immediate saves preserve Web focus and template settings', () => {
  nativeTest([
    'await app.waitFor("text:Notifications");',
    'await app.press("text:Notifications");',
    'await app.waitFor("text:Denied — enable notifications in iOS Settings.");',
    'await app.waitUntil(() => app.enabled("id:notification-enable-off"));',
    'expect(app.shows("id:settings-notifications-focused")).toBe(false);',
    'await app.waitFor("id:notification-native-policy");',
    'await app.press("id:notification-enable-off");',
    'await app.waitFor("text:Saved");',
    'await app.back();',
    'await app.press("id:settings-outer-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\\"writes\\\":1")));',
    `const off = JSON.parse(app.texts().find(text => text.startsWith(${JSON.stringify('{"enabled":')})));`,
    'expect(off).toEqual({enabled:false,notificationMode:"hidden-only",template:"Preserved Web template",writes:1,configurations:2,authorization:"denied"});',
    'await app.press("text:Notifications");',
    'await app.waitFor("text:Denied — enable notifications in iOS Settings.");',
    'await app.setViewport(390, 844);',
    'const openSettingsBtn = app.layout("id:notification-settings");',
    'const testNotificationBtn = app.layout("id:notification-test");',
    'expect(openSettingsBtn.x).toBeGreaterThanOrEqual(16);',
    'expect(openSettingsBtn.x + openSettingsBtn.width).toBeLessThanOrEqual(374);',
    'expect(openSettingsBtn.clipped).toBe(false);',
    'expect(testNotificationBtn.x).toBeGreaterThanOrEqual(16);',
    'expect(testNotificationBtn.x + testNotificationBtn.width).toBeLessThanOrEqual(374);',
    'expect(testNotificationBtn.clipped).toBe(false);',
    'const lightBtnBg = app.viewStyle("id:notification-settings").backgroundColor;',
    'await app.setColorScheme("dark");',
    'const darkBtnBg = app.viewStyle("id:notification-settings").backgroundColor;',
    'expect(lightBtnBg).toBe("#78788024");',
    'expect(darkBtnBg).toBe("#76768047");',
    'await app.setColorScheme("light");',
    'await app.press("id:notification-enable-on");',
    'await app.waitFor("id:notification-error");',
    'await app.press("id:notification-settings");',
    'await app.back();',
    'await app.press("text:Notifications");',
    'await app.waitFor("text:Allowed");',
    'await app.press("id:notification-enable-on");',
    'await app.waitFor("text:Saved");',
    'await app.back();',
    'await app.press("id:settings-outer-audit");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("\\\"writes\\\":2")));',
    `const on = JSON.parse(app.texts().find(text => text.startsWith(${JSON.stringify('{"enabled":')})));`,
    'expect(on).toEqual({enabled:true,notificationMode:"hidden-only",template:"Preserved Web template",writes:2,configurations:3,authorization:"authorized"});',
  ], 'ios');
}, 45_000);

test('back from the native model editor dismisses only its Sheet and discards the unsaved edit', () => {
  nativeTest([
    'await app.waitFor("text:Providers");',
    'await app.press("text:Providers");',
    'await app.waitFor("text:Fixture provider");',
    'await app.press("text:Fixture provider");',
    'await app.waitFor("text:Fixture model");',
    'await app.press("text:Fixture model");',
    'await app.waitFor("id:settings-model-name");',
    'await app.type("id:settings-model-name", "Discard this edit");',
    'await app.back();',
    'await app.waitFor("id:settings-model-name", { state: "gone" });',
    'await app.waitFor("id:settings-provider-toggle-model");',
    'await app.press("text:Fixture model");',
    'await app.waitFor("id:settings-model-name");',
    'expect(app.value("id:settings-model-name")).toBe("Fixture model");',
  ]);
}, 45_000);

test('Provider model add/remove keeps its row on failure and round-trips the shared picker preference', () => {
  nativeTest([
    'await app.waitFor("text:Providers");',
    'await app.press("text:Providers");',
    'await app.waitFor("text:Fixture provider");',
    'await app.press("text:Fixture provider");',
    'await app.waitFor("id:settings-provider-toggle-model");',
    'await app.waitUntil(() => app.enabled("id:settings-provider-toggle-model"));',
    'expect(app.texts().includes("−")).toBe(true);',
    'await app.press("id:settings-provider-fixture-preflight");',
    'await app.waitFor("text:Visibility preflight armed");',
    'await app.press("id:settings-provider-toggle-model");',
    'await app.waitFor("text:HTTP 500: Failed to read settings");',
    'expect(app.texts().includes("−")).toBe(true);',
    ...providerAudit(0, 0),
    `expect(${providerSnapshot}.hiddenModels).toEqual([{providerID:"unrelated",modelID:"preserved"}]);`,
    'await app.press("id:settings-provider-toggle-model");',
    'await app.waitFor("text:Removed model");',
    'expect(app.texts().includes("+")).toBe(true);',
    ...providerAudit(1, 0),
    `expect(${providerSnapshot}.hiddenModels).toEqual([{providerID:"unrelated",modelID:"preserved"},{providerID:"fixture",modelID:"model"}]);`,
    'await app.back();',
    'await app.press("text:Fixture provider");',
    'await app.waitFor("id:settings-provider-toggle-model");',
    'expect(app.texts().includes("+")).toBe(true);',
    'await app.press("id:settings-provider-toggle-model");',
    'await app.waitFor("text:Models · 1 added");',
    'expect(app.texts().includes("−")).toBe(true);',
    ...providerAudit(2, 0),
    `expect(${providerSnapshot}.hiddenModels).toEqual([{providerID:"unrelated",modelID:"preserved"}]);`,
  ]);
}, 45_000);

test('model Sheet shows a rejected save in place, preserves the draft and refreshes its catalog after retry', () => {
  nativeTest([
    'await app.waitFor("text:Providers");',
    'await app.press("text:Providers");',
    'await app.waitFor("text:Fixture provider");',
    'await app.press("text:Fixture provider");',
    'await app.waitFor("text:Fixture model");',
    'await app.press("text:Fixture model");',
    'await app.waitFor("id:settings-model-name");',
    'await app.type("id:settings-model-name", "Native model edit");',
    'const draft = app.value("id:settings-model-name");',
    'await app.press("id:settings-provider-model-save");',
    'await app.waitFor("text:Enter a valid model ID and positive whole-number token limits. Output cannot exceed context.");',
    'expect(app.value("id:settings-model-name")).toBe(draft);',
    'expect(app.shows("text:Edit model")).toBe(true);',
    'expect(app.shows("id:settings-provider-model-id")).toBe(true);',
    'expect(app.value("id:settings-provider-model-id")).toBe("model");',
    'expect(app.shows("id:settings-model-name")).toBe(true);',
    'expect(app.shows("id:settings-provider-model-save")).toBe(true);',
    'await app.waitUntil(() => app.enabled("id:settings-model-name"));',
    'await app.press("id:settings-provider-model-save");',
    'await app.waitFor("id:settings-provider-toggle-model");',
    'expect(app.shows("id:settings-model-name")).toBe(false);',
    'await app.waitFor("text:" + draft);',
    ...providerAudit(0, 2),
    `expect(${providerSnapshot}.model.name).toBe(draft.trim());`,
    'await app.press("text:" + draft);',
    'await app.waitFor("id:settings-model-name");',
    'expect(app.value("id:settings-model-name")).toBe(draft);',
  ]);
}, 45_000);

test('Summary AI model edits enable provider mode without rewriting its unrelated prompt', () => {
  nativeTest([
    'await app.waitFor("text:Summary AI");',
    'await app.press("text:Summary AI");',
    'await app.waitFor("id:settings-defaults-model");',
    'await app.waitUntil(() => app.enabled("id:settings-defaults-model"));',
    'await app.press("id:settings-defaults-model");',
    'await app.waitFor("text:Fixture provider / Fixture model");',
    'await app.press("text:Fixture provider / Fixture model");',
    'await app.waitFor("text:Saved");',
    'await app.press("text:Test connection");',
    'await app.waitFor("text:Model connection succeeded");',
    'await app.back();',
    'await app.press("text:Summary AI");',
    'await app.waitFor("id:settings-defaults-model");',
    'await app.waitFor("text:Fixture provider / Fixture model");',
    'expect(app.value("id:settings-basics-summaryCommitPrompt")).toBe("Preserved prompt");',
  ]);
}, 45_000);

test('Appearance keeps an unconfirmed font draft across explicit GET retry and reopen without replay or treating equal GET as ACK', () => {
  nativeTest([
    'await app.waitFor("text:Appearance");',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-basics-fontSize");',
    'await app.clear("id:settings-basics-fontSize");',
    'await app.type("id:settings-basics-fontSize", "125");',
    'await app.press("id:settings-preferences-save");',
    'await app.waitFor("id:settings-preferences-feedback");',
    'expect(app.value("id:settings-basics-fontSize")).toBe("125");',
    ...preferenceAudit,
    `expect(${providerSnapshot}.preferenceAttempts).toBe(1);`,
    `expect(${providerSnapshot}.fontSize).toBe(125);`,
    `const beforeRetry = ${providerSnapshot}.preferenceReads;`,
    'await app.press("id:settings-preferences-save");',
    ...preferenceAudit,
    `expect(${providerSnapshot}.preferenceReads).toBeGreaterThan(beforeRetry);`,
    `expect(${providerSnapshot}.preferenceAttempts).toBe(1);`,
    'expect(app.accessibility("id:settings-preferences-save").label).toBe("Retry");',
    'expect(app.texts().includes("Saved")).toBe(false);',
    'await app.press("id:settings-preferences-save");',
    ...preferenceAudit,
    `expect(${providerSnapshot}.preferenceAttempts).toBe(1);`,
    'expect(app.accessibility("id:settings-preferences-save").label).toBe("Retry");',
    'await app.back();',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-preferences-feedback");',
    'expect(app.value("id:settings-basics-fontSize")).toBe("125");',
    ...preferenceAudit,
    `expect(${providerSnapshot}.preferenceAttempts).toBe(1);`,
    'expect(app.texts().includes("Saved")).toBe(false);',
  ]);
}, 45_000);

test('Appearance confirms an acknowledged font write after explicit GET retry and reopens the confirmed Host value without replay', () => {
  nativeTest([
    'await app.waitFor("text:Appearance");',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-basics-fontSize");',
    ...preferenceAudit,
    `const beforeSave = ${providerSnapshot}.preferenceReads;`,
    'await app.clear("id:settings-basics-fontSize");',
    'await app.type("id:settings-basics-fontSize", "150");',
    'await app.press("id:settings-preferences-save");',
    'await app.waitFor("id:settings-preferences-feedback");',
    'expect(app.value("id:settings-basics-fontSize")).toBe("150");',
    'expect(app.shows("id:settings-preferences-unknown")).toBe(false);',
    'expect(app.texts().includes("Saved")).toBe(false);',
    ...preferenceAudit,
    `expect(${providerSnapshot}.preferenceAttempts).toBe(1);`,
    `expect(${providerSnapshot}.preferenceConfirmationReads).toBe(0);`,
    'await app.press("id:settings-preferences-save");',
    'await app.waitUntil(() => app.accessibility("id:settings-preferences-save").label === "Saved");',
    ...preferenceAudit,
    `expect(${providerSnapshot}.preferenceAttempts).toBe(1);`,
    `expect(${providerSnapshot}.preferenceReads).toBeGreaterThan(beforeSave);`,
    `expect(${providerSnapshot}.preferenceConfirmationReads).toBeGreaterThan(0);`,
    `expect(${providerSnapshot}.fontSize).toBe(150);`,
    'expect(app.shows("id:settings-preferences-unknown")).toBe(false);',
    'await app.back();',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-basics-fontSize");',
    'expect(app.value("id:settings-basics-fontSize")).toBe("150");',
    ...preferenceAudit,
    `expect(${providerSnapshot}.preferenceAttempts).toBe(1);`,
  ]);
}, 45_000);

test('Settings field search carries a stable target into the real Chat preference page', () => {
  nativeTest([
    'await app.waitFor("id:settings-search");',
    'await app.type("id:settings-search", "messageStreamTransport");',
    'await app.waitFor("id:settings-search-chat.message-transport");',
    'await app.press("id:settings-search-chat.message-transport");',
    'await app.waitFor("id:settings-target-chat.message-transport");',
    'await app.waitFor("text:Message Stream Transport");',
  ]);
}, 45_000);

test('Settings root search and navigation use mobile geometry and restore the list after clearing', () => {
  nativeTest([
    'await app.setViewport(390, 844);',
    'await app.waitFor("id:settings-search");',
    'expect(app.layout("id:settings-search-field").height).toBe(44);',
    'expect(app.layout("id:settings-search-field").width).toBe(358);',
    'expect(app.layout("id:settings-nav-appearance").height).toBe(52);',
    'expect(app.layout("id:settings-nav-notifications").y - app.layout("id:settings-nav-chat").y).toBe(52);',
    'expect(app.accessibility("id:settings-nav-instances").label).toBe("Switch instance");',
    'expect(app.viewStyle("id:outer-header-fade").opacity).toBe(0);',
    'await app.scroll("id:settings-home-scroll", 80);',
    'await app.waitUntil(() => app.viewStyle("id:outer-header-fade").opacity === 1);',
    'await app.scroll("id:settings-home-scroll", -80);',
    'await app.waitUntil(() => app.viewStyle("id:outer-header-fade").opacity === 0);',
    'expect(app.accessibility("id:settings-search").label).toBe("Search settings");',
    'await app.type("id:settings-search", "not-a-setting");',
    'await app.waitFor("id:settings-search-empty");',
    'expect(app.shows("id:settings-nav-appearance")).toBe(false);',
    'await app.keyboard.press("enter");',
    'expect(app.shows("id:settings-search-empty")).toBe(true);',
    'expect(app.accessibility("id:settings-search-clear").label).toBe("Clear settings search");',
    'await app.press("id:settings-search-clear");',
    'await app.waitFor("id:settings-nav-appearance");',
    'expect(app.value("id:settings-search")).toBe("");',
    'expect(app.shows("id:settings-search-clear")).toBe(false);',
    'await app.type("id:settings-search", "not-a-setting");',
    'await app.keyboard.press("escape");',
    'expect(app.value("id:settings-search")).toBe("");',
  ]);
}, 45_000);

test('Settings search shows the localized description and opens the permanent Usage anchor without a provider', () => {
  nativeTest([
    'await app.type("id:settings-search", "magpie");',
    'await app.waitFor("id:settings-search-usage.magpie");',
    'expect(app.accessibility("id:settings-search-usage.magpie").label).toBe("Additional Magpie URL");',
    'expect(app.texts().filter(text => text === "Usage")).toHaveLength(1);',
    'expect(app.texts().some(text => text.startsWith("Magpie on this server is detected automatically."))).toBe(true);',
    'await app.keyboard.press("enter");',
    'await app.waitFor("id:settings-target-usage.magpie");',
    'expect(app.shows("id:usage-magpie-manual")).toBe(true);',
  ]);
}, 45_000);

test('Settings hardware arrows wrap and Enter opens the selected measured target', () => {
  nativeTest([
    'await app.type("id:settings-search", "summary ai");',
    'await app.waitFor("id:settings-search-summary-ai.configuration");',
    'await app.keyboard.press("up");',
    'await app.keyboard.press("down");',
    'await app.keyboard.press("up");',
    'await app.keyboard.press("enter");',
    'await app.waitFor("id:settings-target-summary-ai.title-prompt");',
    'await app.back();',
    'expect(app.value("id:settings-search")).toBe("summary ai");',
    'await app.clear("id:settings-search");',
    'await app.type("id:settings-search", "summary ai");',
    'await app.keyboard.press("down");',
    'await app.keyboard.press("enter");',
    'await app.waitFor("id:settings-target-summary-ai.test-connection");',
    'await app.press("text:Test connection");',
    'await app.waitFor("text:Model test failed (model_not_found). Check the provider connection, credentials, and model availability.");',
    'await app.back();',
    'await app.clear("id:settings-search");',
    'await app.type("id:settings-search", "model");',
    'await app.waitFor("id:settings-search-agents.model");',
    'await app.keyboard.press("up");',
    'await app.keyboard.press("enter");',
    'await app.waitFor("id:settings-target-summary-ai.configuration");',
  ]);
}, 45_000);

test('Archived sessions opens the project and preview, then retries restore by verifying its own directory', () => {
  nativeTest([
    'await app.waitFor("text:Archived sessions");',
    'await app.press("text:Archived sessions");',
    'await app.waitFor("role:button[archived-worktree]");',
    'await app.press("role:button[archived-worktree]");',
    'await app.waitFor("text:Archived fixture session");',
    'await app.press("text:Preview");',
    'await app.waitFor("text:Archived fixture transcript");',
    'await app.press("id:archived-session-restore");',
    'await app.waitFor("text:Failed to restore session");',
    'await app.press("id:archived-session-restore");',
    'await app.waitFor("text:Back to projects");',
    'expect(app.shows("text:Archived fixture transcript")).toBe(false);',
  ]);
}, 45_000);

test('Sessions defaults select real models, variants and visible subagents without free-form IDs', () => {
  nativeTest([
    'await app.waitFor("text:Sessions");',
    'await app.press("text:Sessions");',
    'await app.waitFor("id:settings-defaults-model");',
    'await app.waitUntil(() => app.enabled("id:settings-defaults-model"));',
    'await app.press("id:settings-defaults-model");',
    'await app.waitFor("text:Fixture provider / Fixture model");',
    'await app.press("text:Fixture provider / Fixture model");',
    'await app.waitFor("text:Saved");',
    'await app.waitUntil(() => app.enabled("id:settings-defaults-variant"));',
    'await app.press("id:settings-defaults-variant");',
    'await app.waitFor("text:high");',
    'await app.press("text:high");',
    'await app.waitFor("text:Saved");',
    'await app.waitUntil(() => app.enabled("id:settings-defaults-agent"));',
    'await app.press("id:settings-defaults-agent");',
    'await app.waitFor("text:visible-subagent");',
    'expect(app.texts().includes("hidden-agent")).toBe(false);',
    'await app.press("text:visible-subagent");',
    'await app.waitFor("text:Saved");',
  ]);
}, 45_000);
