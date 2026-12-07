import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { nativeMagicDefaults } from './settings-magic-defaults';
import { magicPromptGroups } from './settings-magic-state';

const directory = path.dirname(fileURLToPath(import.meta.url));
test('native Appearance groups theme controls on the right and reveals the existing browser-only search target', () => {
  const result = runSettingsEngineFixture(directory, 'settings-test-app.tsx', 'tests/settings-host.js', [
    'await app.setViewport(350, 750);',
    'await app.waitFor("text:Appearance");',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-theme-dark");',
    'const theme = app.layout("id:settings-preferences-group-theme");',
    'const mode = app.layout("id:settings-target-appearance.theme-mode");',
    'const system = app.layout("id:settings-theme-mode-system");',
    'const light = app.layout("id:settings-theme-mode-light");',
    'const dark = app.layout("id:settings-theme-mode-dark");',
    'expect(theme.x).toBe(16);',
    'expect(theme.width).toBe(318);',
    'expect(app.shows("id:settings-reload-themes")).toBe(false);',
    'expect(app.layout("id:settings-preferences-save").y).toBeLessThan(theme.y);',
    'expect(system.x).toBeGreaterThan(theme.x + theme.width / 2 - 40);',
    'expect(light.y).toBe(system.y);',
    'expect(dark.y).toBe(system.y);',
    'expect(dark.x + dark.width).toBeLessThan(theme.x + theme.width);',
    'expect(app.shows("id:settings-target-appearance.pwa-install-name")).toBe(false);',
    'expect(app.shows("id:settings-target-appearance.ios-native-ui")).toBe(false);',
    'await app.back();',
    'await app.waitFor("id:settings-search");',
    'await app.type("id:settings-search", "pwaAppName");',
    'await app.waitFor("id:settings-search-appearance.pwa-install-name");',
    'await app.press("id:settings-search-appearance.pwa-install-name");',
    'await app.waitFor("id:settings-basics-pwaAppName");',
    'expect(app.shows("id:settings-target-appearance.pwa-orientation")).toBe(false);',
    'expect(app.enabled("id:settings-preferences-save")).toBe(false);',
  ], 45_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);

test('native Appearance editor font size persists locally without overwriting code size or writing Host settings', () => {
  const steps = [
    'await app.waitFor("text:Appearance");',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-basics-editorFontSize");',
    'expect(app.value("id:settings-basics-editorFontSize")).toBe("13");',
    'await app.clear("id:settings-basics-editorFontSize");',
    'await app.type("id:settings-basics-editorFontSize", "24");',
    'await app.press("id:settings-preferences-save");',
    'await app.waitUntil(() => app.accessibility("id:settings-preferences-save").label === "Saved");',
    'expect(app.value("id:settings-basics-codeFontSize")).toBe("100");',
    'await app.back();',
    'await app.waitFor("text:Appearance");',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-basics-editorFontSize");',
    'expect(app.value("id:settings-basics-editorFontSize")).toBe("24");',
    'expect(app.value("id:settings-basics-codeFontSize")).toBe("100");',
    'await app.press("id:settings-preferences-audit");',
    'await app.waitFor(\'text:{"writes":0,"preferences":{"chatRenderMode":"sorted","messageStreamTransport":"sse","diffLayoutPreference":"inline"}}\');',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected preferences patch|Unexpected settings request: PUT/);',
  ].join('\n');
  const result = runSettingsEngineFixture(directory, 'settings-test-app.tsx', 'tests/settings-host.js', [steps], 45_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);
test('native Appearance code font size saves only to device storage and survives page reopening', () => {
  const steps = [
    'await app.waitFor("text:Appearance");',
    'await app.press("text:Appearance");',
    'await app.waitFor("text:Device code size: 100");',
    'await app.clear("id:settings-basics-codeFontSize");',
    'await app.type("id:settings-basics-codeFontSize", "150");',
    'await app.press("id:settings-preferences-save");',
    'await app.waitFor("text:Device code size: 150");',
    'await app.waitUntil(() => app.accessibility("id:settings-preferences-save").label === "Saved");',
    'await app.press("id:settings-preferences-audit");',
    'await app.waitFor(\'text:{"writes":0,"preferences":{"chatRenderMode":"sorted","messageStreamTransport":"sse","diffLayoutPreference":"inline"}}\');',
    'await app.back();',
    'await app.waitFor("text:Appearance");',
    'await app.press("text:Appearance");',
    'await app.waitFor("id:settings-basics-codeFontSize");',
    'expect(app.value("id:settings-basics-codeFontSize")).toBe("150");',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected preferences patch|Unexpected settings request: PUT/);',
  ].join('\n');
  const result = runSettingsEngineFixture(directory, 'settings-test-app.tsx', 'tests/settings-host.js', [steps], 45_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);
test('native Chat render cards and transport chips commit immediately, while Diff waits for Save', () => {
  const steps = [
    'await app.waitFor("text:Chat");',
    'await app.press("text:Chat");',
    'await app.waitFor("id:settings-preference-chatRenderMode-live");',
    'expect(app.shows("id:settings-target-chat.collapsible-thinking")).toBe(true);',
    'await app.press("id:settings-preference-showReasoningTraces-off");',
    'expect(app.shows("id:settings-target-chat.collapsible-thinking")).toBe(false);',
    'await app.press("id:settings-preference-showReasoningTraces-on");',
    'expect(app.shows("id:settings-target-chat.collapsible-thinking")).toBe(true);',
    'await app.press("id:settings-preference-diffLayoutPreference-side-by-side");',
    'await app.press("id:settings-preference-chatRenderMode-live");',
    'await app.press("id:settings-preference-messageStreamTransport-ws");',
    'await app.waitUntil(() => app.accessibility("id:settings-preferences-save").label === "Saved");',
    'await app.press("id:settings-preferences-audit");',
    'await app.waitFor(\'text:{"writes":2,"preferences":{"chatRenderMode":"live","messageStreamTransport":"ws","diffLayoutPreference":"inline"}}\');',
    'await app.press("id:settings-preferences-save");',
    'await app.waitUntil(() => app.accessibility("id:settings-preferences-save").label === "Saved");',
    'await app.press("id:settings-preferences-audit");',
    'await app.waitFor(\'text:{"writes":3,"preferences":{"chatRenderMode":"live","messageStreamTransport":"ws","diffLayoutPreference":"side-by-side"}}\');',
    'await app.back();',
    'await app.waitFor("text:Chat");',
    'await app.press("text:Chat");',
    'await app.waitFor("id:settings-preference-chatRenderMode-live");',
    'await app.press("id:settings-preferences-audit");',
    'await app.waitFor(\'text:{"writes":3,"preferences":{"chatRenderMode":"live","messageStreamTransport":"ws","diffLayoutPreference":"side-by-side"}}\');',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected settings|Unexpected preferences/);',
  ].join('\n');
  const result = runSettingsEngineFixture(directory, 'settings-test-app.tsx', 'tests/settings-host.js', [steps], 45_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);
test('native Settings navigation edits a real command and keeps the draft after a rejected save', () => {
  const steps = [
    'await app.waitFor("text:Commands");',
    'await app.press("text:Commands");',
    'await app.waitFor("text:review");',
    'await app.press("text:review");',
    'await app.waitFor("id:settings-template");',
    'await app.type("id:settings-template", "Native edited review");',
    'const draft = app.value("id:settings-template");',
    'await app.press("label:Save");',
    'await app.waitFor("text:HTTP 409: Settings revision conflict");',
    'expect(app.value("id:settings-template")).toBe(draft);',
    'await app.press("label:Save");',
    'await app.waitFor("text:Command updated successfully");',
    'expect(app.value("id:settings-template")).toBe(draft);',
    'await app.press("label:Done");',
    'await app.press("id:settings-command-audit");',
    'await app.waitFor("text:Read-back save attempts: 2");',
    'await app.press("text:review");',
    'await app.waitFor("id:settings-template");',
    'expect(app.value("id:settings-template")).toBe(draft);',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected settings|Retry changed|did not send/);',
  ].join('\n');
  const result = runSettingsEngineFixture(directory, 'settings-test-app.tsx', 'tests/settings-host.js', [steps], 45_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);

test('native Magic Prompts saves, reloads, resets one block and resets all using the authoritative Host state', () => {
  const steps = [
    'await app.waitFor("text:Magic Prompts");',
    'await app.press("text:Magic Prompts");',
    'await app.waitFor("id:magic-group-git.commit.generate");',
    'await app.press("id:magic-group-git.commit.generate");',
    'await app.waitFor("id:magic-draft-visible");',
    'expect(app.value("id:magic-draft-visible")).toBe("Fixture visible override");',
    'await app.type("id:magic-draft-visible", "Native edited magic");',
    'const draft = app.value("id:magic-draft-visible");',
    'await app.press("id:magic-save-visible");',
    'await app.waitFor("text:Failed to save magic prompt");',
    'expect(app.value("id:magic-draft-visible")).toBe(draft);',
    'await app.press("id:magic-save-visible");',
    'await app.waitFor("text:Magic prompt saved");',
    'await app.back();',
    'await app.waitFor("id:magic-group-git.commit.generate");',
    'await app.press("id:magic-group-git.commit.generate");',
    'await app.waitFor("id:magic-draft-visible");',
    'expect(app.value("id:magic-draft-visible")).toBe(draft);',
    'expect(app.value("id:magic-draft-instructions")).toBe("Magic writes: 2");',
    'await app.press("id:magic-reset-visible");',
    'await app.waitFor("text:Prompt reset to default");',
    'expect(app.value("id:magic-draft-visible")).toBe("You are generating a Conventional Commits subject line from the diffs of the selected files.");',
    'expect(app.value("id:magic-draft-instructions")).toBe("Magic resets: 1");',
    'await app.press("id:magic-reset-all");',
    'await app.waitFor("text:All prompt overrides reset");',
    'await app.back();',
    'await app.waitFor("id:magic-group-git.commit.generate");',
    'await app.press("id:magic-group-git.commit.generate");',
    'await app.waitFor("id:magic-draft-visible");',
    'expect(app.value("id:magic-draft-visible")).toBe("You are generating a Conventional Commits subject line from the diffs of the selected files.");',
    'expect(app.value("id:magic-draft-instructions")).toMatch(/Return exactly one JSON object/);',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected settings|did not send/);',
  ].join('\n');
  const result = runSettingsEngineFixture(directory, 'settings-test-app.tsx', 'tests/settings-host.js', [steps], 45_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);

test('every Web Magic Prompts group opens both native editors with the exact effective default', () => {
  const steps = ['await app.waitFor("text:Magic Prompts");', 'await app.press("text:Magic Prompts");'];
  for (const entry of magicPromptGroups.flatMap(group => [...group.entries])) {
    steps.push(
      `await app.waitFor(${JSON.stringify('id:magic-group-' + entry.id)});`,
      `await app.press(${JSON.stringify('id:magic-group-' + entry.id)});`,
      'await app.waitFor("id:magic-draft-visible");',
      `expect(app.value("id:magic-draft-visible")).toBe(${JSON.stringify(entry.id === 'git.commit.generate' ? 'Fixture visible override' : nativeMagicDefaults[entry.id + '.visible'])});`,
      `expect(app.value("id:magic-draft-instructions")).toBe(${JSON.stringify(entry.id === 'git.commit.generate' ? 'Fixture instructions' : nativeMagicDefaults[entry.id + '.instructions'])});`,
      'await app.back();',
    );
  }
  const result = runSettingsEngineFixture(directory, 'settings-test-app.tsx', 'tests/settings-host.js', steps, 90_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 100_000);
