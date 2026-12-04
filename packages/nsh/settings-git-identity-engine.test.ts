import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';

it('ordinary Git identity Sheet isolates records and only reads after an unknown write', () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const result = runSettingsEngineFixture(root, 'settings-git-fixture.tsx', 'tests/settings-git-identity-host.js', [
    'const audit = async () => { await app.press("id:git-identity-audit"); await app.waitUntil(() => app.texts().some(text => text.startsWith("{\\"audit\\":"))); return JSON.parse(app.texts().find(text => text.startsWith("{\\"audit\\":"))); };',
    'await app.setViewport(350, 680);',
    'await app.waitFor("id:settings-git-new");',
    'await app.press("text:System profile"); await app.waitFor("text:Global Identity");',
    'expect(app.shows("id:settings-git-save")).toBe(false);',
    'await app.press("id:settings-git-cancel"); await app.waitUntil(() => !app.shows("id:settings-git-editor"));',
    'await app.press("id:settings-git-identity-one");',
    'await app.waitFor("id:settings-git-editor"); await app.waitFor("id:settings-git-name");',
    'expect(app.value("id:settings-git-name")).toBe("First profile");',
    'await app.clear("id:settings-git-name"); await app.type("id:settings-git-name", "Discard this");',
    'await app.press("id:settings-git-color-error"); await app.press("id:settings-git-icon-house");',
    'await app.keyboard.press("x");',
    'expect(app.value("id:settings-git-name")).toBe("Discard this");',
    'const chip = app.layout("id:settings-git-color-error"); expect(chip.width).toBe(36); expect(chip.height).toBe(36);',
    'await app.keyboard.press("escape"); await app.waitUntil(() => !app.shows("id:settings-git-editor"));',
    'await app.press("id:settings-git-identity-two"); await app.waitFor("id:settings-git-name");',
    'expect(app.value("id:settings-git-name")).toBe("Second profile");',
    'await app.press("id:settings-git-cancel"); await app.waitUntil(() => !app.shows("id:settings-git-editor"));',
    'await app.press("id:settings-git-identity-one"); await app.waitFor("id:settings-git-name");',
    'expect(app.value("id:settings-git-name")).toBe("First profile");',
    'await app.clear("id:settings-git-name"); await app.type("id:settings-git-name", "Edited profile");',
    'await app.press("id:settings-git-color-type"); await app.press("id:settings-git-icon-code"); await app.press("id:settings-git-save");',
    'await app.waitFor("text:HTTP 503: Synthetic lost identity acknowledgement");',
    'expect(app.value("id:settings-git-name")).toBe("Edited profile");',
    'await app.press("id:settings-git-save"); await app.waitUntil(() => !app.shows("id:settings-git-editor"));',
    'await app.waitFor("text:Edited profile");',
    'await app.press("id:settings-git-new"); await app.waitFor("id:settings-git-userEmail");',
    'expect(app.value("id:settings-git-name")).toBe("");',
    'await app.type("id:settings-git-userName", "Third profile"); await app.type("id:settings-git-userEmail", "third@example.invalid");',
    'await app.press("id:settings-git-save"); await app.waitUntil(() => !app.shows("id:settings-git-editor"));',
    'await app.waitFor("text:Third profile"); await app.waitFor("text:Navigation 0");',
    'const result = await audit();',
    'expect(result.writes.map(write => write.method)).toEqual(["PUT", "POST"]);',
    'expect(result.rows.map(row => [row.name, row.color, row.icon])).toEqual([["Edited profile", "type", "code"], ["Second profile", "keyword", "branch"], ["Third profile", "keyword", "branch"]]);',
  ], 30_000, ['git.identity.fixture.audit'], 'ios');
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 45_000);
