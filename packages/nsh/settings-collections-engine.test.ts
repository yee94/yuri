import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
function run(steps: string[], platform = 'macos') {
    const result = runSettingsEngineFixture(directory, 'settings-collections-fixture.tsx', 'tests/settings-collections-host.js', steps, 60_000, ['collections.fixture.audit'], platform);
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
}
// Prepared only: this file launches NSH. Do not include it in pure Vitest commands.
test('production Agent editor displays object model/variant and stored prompt; patches one field', () => run([
  'await app.waitFor("text:review");', 'await app.press("text:review");',
  'await app.waitFor("id:features-model-picker >> text:Example model");',
  'await app.waitFor("id:features-model-picker >> text:Deep");',
  'expect(app.shows("id:features-model-picker >> text:Example model")).toBe(true);',
  'expect(app.shows("id:features-model-picker >> text:Deep")).toBe(true);',
  'await app.waitFor("id:settings-system");',
  'expect(app.value("id:settings-system")).toBe("Stored fixture prompt");',
  'await app.waitUntil(() => app.enabled("id:settings-description"));', 'await app.type("id:settings-description", "Edited fixture");', 'await app.waitUntil(() => app.enabled("label:Save"));', 'await app.press("label:Save");',
  'await app.waitFor("label:Done");', 'await app.press("id:collections-fixture-audit");',
  'await app.waitUntil(() => app.texts().some(text => text.includes("\\"agentWrites\\":1")));',
]), 75_000);

test('production saved-permission revoke failure retains row and deleting again removes it', () => run([
  'await app.waitFor("text:npm fixture");', 'await app.waitUntil(() => app.enabled("id:saved-permission-delete-saved-fixture"));', 'await app.press("id:saved-permission-delete-saved-fixture");',
  'await app.waitFor("text:Could not delete saved permission");', 'expect(app.texts().join("\\n")).toContain("npm fixture");',
  'expect(app.shows("text:Retry")).toBe(false);', 'await app.waitUntil(() => app.enabled("id:saved-permission-delete-saved-fixture"));',
  'await app.press("id:saved-permission-delete-saved-fixture");', 'await app.waitFor("text:npm fixture", { state: "gone" });',
  'expect(app.shows("text:No saved permissions for this project")).toBe(false);',
]), 75_000);

test('production MCP JSON parse/cancel never writes or connects; reviewed import retains OAuth', () => {
  const source = JSON.stringify({ mcp: { imported: { type: 'remote', url: 'https://mcp.example.test', oauth: { clientId: 'example-client', scope: 'read write', redirectUri: 'https://callback.example.test' } } } });
  run([
    'await app.press("id:collections-fixture-mcp");', 'await app.waitFor("id:mcp-import-open");', 'await app.waitUntil(() => app.enabled("id:mcp-import-open"));', 'await app.press("id:mcp-import-open");',
    'await app.waitFor("id:mcp-import-sheet");', 'await app.waitFor("id:mcp-import-source");',
    'await app.type("id:mcp-import-source", "{invalid");', 'await app.press("id:mcp-import-apply");',
    'await app.waitUntil(() => app.texts().some(text => text.includes("Cannot import this MCP configuration")));', 'await app.press("id:mcp-import-cancel");',
    'await app.waitUntil(() => !app.shows("id:mcp-import-source"));',
    'await app.press("id:collections-fixture-audit");', 'await app.waitUntil(() => app.texts().some(text => text.includes("\\"mcpWrites\\":0")));',
    'await app.waitUntil(() => app.enabled("id:mcp-import-open"));', 'await app.press("id:mcp-import-open");', 'await app.waitFor("id:mcp-import-source");', `await app.type("id:mcp-import-source", ${JSON.stringify(source)});`,
    'await app.press("id:mcp-import-apply");', 'await app.waitFor("id:mcp-oauth-scope");',
    'expect(app.value("id:mcp-oauth-scope")).toBe("read write");',
    'await app.waitUntil(() => !app.shows("id:mcp-import-source"));',
    'await app.press("id:collections-fixture-audit");', 'await app.waitUntil(() => app.texts().some(text => text.includes("\\"mcpWrites\\":0")));',
    'await app.waitUntil(() => app.enabled("label:Save"));', 'await app.press("label:Save");', 'await app.waitFor("label:Done");',
    'await app.press("id:collections-fixture-audit");', 'await app.waitUntil(() => app.texts().some(text => text.includes("\\"mcpWrites\\":1")));',
  ]);
}, 75_000);

test.each(['macos', 'ios', 'android'])('plugin list retains the existing single group on %s', platform => run([
  'await app.press("id:collections-fixture-plugins");', 'await app.waitFor("text:example-plugin");',
  'expect(app.shows("text:Private plugins")).toBe(false);',
  'expect(app.shows("id:agent-plugin-install")).toBe(false);',
  'expect(app.texts().filter(s => s.includes("Plugins · "))).toEqual(["Plugins · 1"]);',
  'await app.press("text:example-plugin");', 'await app.waitFor("id:settings-plugin-options");',
], platform), 75_000);

test('production plugin status exposes full failure/copy, real reload and in-place package update', () => run([
  'await app.press("id:collections-fixture-plugins");', 'await app.waitFor("text:example-plugin");',
  'await app.press("text:example-plugin");', 'await app.waitFor("text:Failed to load");',
  'expect(app.value("id:settings-plugin-options")).toContain(\'"enabled": true\');',
  'await app.press("text:Expand (3 lines)");', 'await app.waitUntil(() => app.texts().some(text => text.includes("Third detail")));',
  'await app.press("id:plugin-copy-error");', 'await app.waitFor("text:Error copied");',
  'expect(app.shows("id:plugin-runtime-refresh")).toBe(false);', 'await app.press("id:collections-fixture-audit");',
  'await app.waitUntil(() => app.texts().some(text => text.includes("\\"reloads\\":0")));', 'await app.waitUntil(() => app.enabled("id:plugin-reload"));', 'await app.press("id:plugin-reload");',
  'await app.waitFor("text:Reloaded");', 'await app.waitUntil(() => app.enabled("id:plugin-update"));', 'await app.press("id:plugin-update");',
  'await app.waitFor("text:Loaded · 2.0.0");', 'await app.press("id:collections-fixture-audit");',
  'await app.waitUntil(() => app.texts().some(text => text.includes("\\"updates\\":1")));',
]), 75_000);

test('production Commands and Skills keep list navigation and distinct save scopes', () => run([
  'await app.press("id:collections-fixture-commands");', 'await app.waitFor("text:collect-evidence");',
  'await app.press("text:collect-evidence");', 'await app.waitFor("id:settings-template");',
  'expect(app.value("id:settings-template")).toBe("Original command template");',
  'await app.type("id:settings-template", "Revised command");', 'await app.waitUntil(() => app.enabled("label:Save"));',
  'await app.press("label:Save");', 'await app.waitFor("label:Done");', 'await app.press("label:Done");',
  'await app.waitFor("text:collect-evidence");', 'await app.press("text:collect-evidence");', 'await app.waitFor("id:settings-template");',
  'expect(app.value("id:settings-template")).toContain("Revised command");',
  'await app.press("id:collections-fixture-skills");', 'await app.waitFor("text:fixture-skill");',
  'await app.press("role:button[Switch project]");',
  'await app.waitFor("id:settings-sheet-loading");',
  'await app.waitFor("text:Fixture workspace");', 'await app.press("text:Fixture workspace");',
  'await app.waitFor("text:Fixture workspace", { state: "gone" });',
  'await app.press("text:fixture-skill");', 'await app.waitFor("id:settings-instructions");',
  'expect(app.value("id:settings-instructions")).toBe("Original instructions");',
  'await app.press("text:reference.md");', 'await app.waitFor("id:settings-skill-file-editor");',
  'await app.waitFor("id:settings-sheet-loading");', 'expect(app.enabled("id:settings-skill-file-save")).toBe(false);',
  'await app.waitFor("id:settings-skill-file-retry");', 'await app.press("id:settings-skill-file-retry");',
  'await app.waitFor("id:settings-skill-file-content");',
  'expect(app.value("id:settings-skill-file-content")).toBe("Original reference");',
  'await app.type("id:settings-skill-file-content", "Revised reference");',
  'await app.press("id:settings-skill-file-save");', 'await app.waitUntil(() => !app.shows("id:settings-skill-file-editor"));',
  'expect(app.value("id:settings-instructions")).toBe("Original instructions");',
  'await app.press("text:reference.md");', 'await app.waitFor("id:settings-skill-file-editor");',
  'await app.waitFor("id:settings-skill-file-content");',
  'expect(app.value("id:settings-skill-file-content")).toContain("Revised reference");',
], 'ios'), 75_000);
