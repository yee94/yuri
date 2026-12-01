import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

for (const surface of ['sheet', 'page']) test(`Markdown images in the ${surface} use the document directory and keep the exact authenticated file name`, () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resource-navigation-test-app.tsx', '--web-host', 'tests/resource-navigation-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 30_000,
    input: [
      `await app.press("id:route-open-image-${surface}");`,
      'await app.waitFor("text:Markdown image fixture");',
      'const audit = () => JSON.parse(app.texts().find(text => text.startsWith("{\\"synthetic\\":")) || "{}");',
      'await app.waitUntil(async () => {',
      '  await app.press("id:route-inspect");',
      '  return audit().readPaths?.filter(path => !path.endsWith(".md")).length >= 2;',
      '});',
      'expect(audit().readPaths.filter(path => !path.endsWith(".md")).sort()).toEqual(["/fixture/assets/图 #1.png", "/fixture/docs/images/cover.png"]);',
      `const image = "id:${surface === 'sheet' ? 'attachment-image' : 'resource-raster-thumbnail'} >> nth=1";`,
      'await app.waitUntil(() => app.enabled(image));',
      'await app.press(image); await app.waitFor("id:image-preview-close");',
      'await app.press("id:image-preview-close"); await app.waitFor("id:image-preview-close", { state: "gone" });',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 40_000);

for (const route of ['files', 'preview']) test(`real synthetic NSH ${route} Back keeps the parent page through failure/retry and delayed lease retirement`, () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resource-navigation-test-app.tsx', '--web-host', 'tests/resource-navigation-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'const audit = () => JSON.parse(app.texts().find(value => value.startsWith("{\\"synthetic\\":")) || "{}");',
      `await app.press("id:route-open-${route}");`,
      'await app.waitFor("text:source-parent-fixture");',
      'await app.press("id:route-fail-close"); await app.waitUntil(() => audit().failNext === true);',
      'await app.back();',
      'await app.waitFor("id:resource-route-retire-retry");',
      'expect(app.shows("text:source-parent-fixture")).toBe(true);',
      'await app.press("id:resource-route-retire-retry");',
      'await app.press("id:route-inspect"); await app.waitUntil(() => audit().pending === 1);',
      'expect(app.shows("text:source-parent-fixture")).toBe(true);',
      'expect(audit().reads).toBe(1); expect(audit().closes).toBe(2); expect(audit().releases).toBe(0);',
      'await app.back(); await app.press("id:route-inspect");',
      'expect(audit().closes).toBe(2);',
      'await app.press("id:route-release-close");',
      'await app.waitFor("id:route-home");',
      'await app.press("id:route-inspect"); await app.waitUntil(() => audit().releases === 1);',
      'expect(audit().reads).toBe(1); expect(audit().pending).toBe(0);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('real NSH HTML Dialog mounts navigation/source controls and returns inline through a synthetic native completion port', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resource-html-dialog-test-app.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("text:inline");',
      'await app.press("id:resource-html-fullscreen");',
      'await app.waitFor("id:resource-html-back");',
      'await app.waitFor("text:fullScreen");',
      'await app.press("id:resource-html-mode");',
      'await app.waitFor("id:html-dialog-source");',
      'await app.press("id:resource-html-mode");',
      'await app.waitFor("text:fullScreen");',
      'await app.press("id:resource-html-back");',
      'await app.waitFor("text:inline");',
      'await app.waitFor("id:resource-html-fullscreen");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('session file sheet renders Markdown and returns to the same parent after lease retirement', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resource-navigation-test-app.tsx', '--web-host', 'tests/resource-navigation-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:route-open-sheet");',
      'await app.waitFor("id:session-resource-sheet");',
      'await app.waitFor("id:resource-read-loading");',
      'expect(app.shows("text:The plugin action failed.")).toBe(false);',
      'await app.waitFor("text:Session Markdown");',
      'expect(app.texts().join("\\n")).not.toContain("hidden-frontmatter");',
      'expect(app.shows("text:The plugin action failed.")).toBe(false);',
      'await app.waitFor("label:Read file aloud");',
      'const start = app.layout("text:Session Markdown").y;',
      'await app.press("label:Read file aloud");',
      'await app.waitUntil(() => app.layout("text:Session Markdown").y < start - 300);',
      'await app.press("id:session-resource-close");',
      'expect(app.shows("id:session-resource-sheet")).toBe(true);',
      'await app.waitUntil(() => !app.shows("id:session-resource-sheet"));',
      'await app.waitFor("id:route-home");',
      'await app.press("id:route-inspect");',
      'await app.waitUntil(() => app.texts().some(text => text.includes("\\"releases\\":1")));',
      'await app.press("id:route-open-files-sheet");',
      'await app.waitFor("id:resource-search");',
      'await app.press("text:note.md");',
      'await app.waitFor("text:Session Markdown");',
      'await app.press("id:session-resource-back");',
      'await app.waitFor("id:resource-search");',
      'await app.press("id:session-resource-close");',
      'await app.waitUntil(() => !app.shows("id:session-resource-sheet"));',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('standalone Markdown preview reads the rendered text and follows only while playing', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resource-navigation-test-app.tsx', '--web-host', 'tests/resource-navigation-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:route-open-markdown");',
      'await app.waitFor("text:Session Markdown");',
      'expect(app.shows("text:The plugin action failed.")).toBe(false);',
      'await app.waitFor("label:Read file aloud");',
      'const start = app.layout("text:Session Markdown").y;',
      'await app.press("label:Read file aloud");',
      'await app.waitFor("id:speech-follow");',
      'await app.waitUntil(() => app.layout("text:Session Markdown").y < start - 300);',
      'await app.press("id:speech-follow");',
      'expect(app.shows("label:Stop speaking")).toBe(true);',
      'await app.press("label:Stop speaking");',
      'await app.waitUntil(() => !app.shows("id:speech-follow"));',
      'await app.back();',
      'await app.waitFor("id:route-home");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('workspace Files switches fixed roots and isolates stale searches, paths and preview retirement', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resource-navigation-test-app.tsx', '--web-host', 'tests/resource-navigation-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'const audit = () => JSON.parse(app.texts().find(value => value.startsWith("{\\"synthetic\\":")) || "{}");',
      'await app.press("id:route-open-workspace"); await app.waitFor("text:note.md");',
      'await app.waitFor("id:resource-root-/fixture"); await app.waitFor("id:resource-root-/other/fixture");',
      'await app.press("id:route-change-members");',
      'expect(app.shows("id:resource-root-/unlisted")).toBe(false);',
      'await app.type("id:resource-search", "source");',
      'await app.waitUntil(async () => { await app.press("id:route-inspect"); return audit().searches?.length === 1; });',
      'await app.press("id:resource-root-/other/fixture"); await app.waitFor("text:nested");',
      'await app.press("id:route-release-search");',
      'expect(app.shows("text:source.ts")).toBe(false);',
      'expect(app.shows("id:resource-parent")).toBe(false);',
      'await app.press("text:nested"); await app.waitFor("text:sibling.ts");',
      'await app.type("id:resource-search", "escape"); await app.waitFor("text:Error: File outside project");',
      'expect(app.shows("text:source.ts")).toBe(false);',
      'await app.clear("id:resource-search"); await app.waitFor("text:sibling.ts");',
      'await app.press("text:sibling.ts"); await app.waitFor("text:source-sibling-fixture");',
      'expect(app.shows("id:resource-root-/fixture")).toBe(false);',
      'await app.press("id:session-resource-back");',
      'await app.press("id:route-inspect"); await app.waitUntil(() => audit().pending === 1);',
      'expect(app.shows("id:resource-root-/fixture")).toBe(false); expect(audit().releases).toBe(0);',
      'await app.press("id:route-release-close");',
      'await app.waitFor("id:resource-root-/fixture"); await app.press("id:resource-root-/fixture");',
      'await app.waitFor("text:source.ts"); expect(app.shows("text:note.md")).toBe(false);',
      'await app.press("id:resource-root-/other/fixture"); await app.waitFor("text:sibling.ts");',
      'expect(app.shows("id:resource-parent")).toBe(true);',
      'await app.press("id:resource-parent"); await app.waitFor("text:nested");',
      'expect(app.shows("id:resource-parent")).toBe(false);',
      'await app.press("id:route-inspect");',
      'expect(audit().readPaths).toEqual(["/other/fixture/nested/sibling.ts"]);',
      'expect(audit().searches).toEqual([["/fixture", "source"], ["/other/fixture/nested", "escape"], ["/fixture", "source"]]);',
      'expect(audit().releases).toBe(1);',
      'await app.back(); await app.waitFor("id:route-home");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('session Files begins at its member and expires when the same Host replaces its authorization', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resource-navigation-test-app.tsx', '--web-host', 'tests/resource-navigation-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:route-expire-scope");',
      'await app.press("id:route-open-workspace-sheet"); await app.waitFor("text:nested");',
      'await app.press("id:resource-root-/fixture"); await app.waitFor("text:note.md");',
      'await app.waitUntil(() => !app.shows("id:resource-root-/other/fixture"));',
      'expect(app.shows("text:note.md")).toBe(false);',
      'expect(app.shows("id:resource-search")).toBe(false);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
