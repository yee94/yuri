import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';

test('the production project editor stages, confirms and recovers a same-Host workspace change', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const result = runSettingsEngineFixture(root, 'settings-projects-workspace-fixture.tsx', 'tests/settings-projects-workspace-host.js', [
    'const save = "id:settings-workspace-save";',
    'const edit = "text:Workspace directories";',
    'await app.waitUntil(() => app.shows(edit) && app.enabled(edit));',
    'await app.press("text:Workspace directories");',
    'await app.waitFor("id:settings-workspace-path");',
    'await app.press("id:settings-workspace-remove-1");',
    'app.onDialog(() => "Cancel");',
    'await app.back();',
    'expect(app.shows("id:settings-workspace-path")).toBe(true);',
    'app.onDialog(() => "Discard");',
    'await app.back();',
    'await app.waitFor("id:settings-project-label");',
    'await app.waitUntil(() => app.enabled(edit));',
    'await app.press("text:Workspace directories");',
    'await app.waitFor("text:/notes");',
    'await app.press("text:Directories");',
    'await app.waitFor("text:docs");',
    'await app.press("text:docs");',
    'await app.waitUntil(() => app.value("id:settings-workspace-path") === "/docs");',
    'await app.press("id:settings-workspace-add");',
    'await app.waitFor("id:settings-workspace-primary-2");',
    'await app.press("id:settings-workspace-primary-2");',
    'await app.press("id:settings-workspace-remove-2");',
    'await app.press(save);',
    'await app.waitFor("text:Failed to update workspace directories");',
    'expect(app.enabled("id:settings-workspace-path")).toBe(true);',
    'await app.press(save);',
    'await app.waitUntil(() => !app.enabled("id:settings-workspace-path") && app.enabled(save));',
    'await app.press(save);',
    `await app.waitFor(${JSON.stringify('text:' + JSON.stringify([['fixture', '/docs', ['/docs', '/repo']]]))});`,
    'await app.waitFor("id:settings-project-label");',
    'await app.waitUntil(() => app.enabled(edit));',
    'await app.press("text:Workspace directories");',
    'await app.waitFor("text:/docs");',
    'expect(app.shows("text:/notes")).toBe(false);',
  ], 35_000);
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 45_000);
