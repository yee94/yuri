import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

test('skill with only an ID opens its returned Markdown in a sheet and can reopen after dismissal (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-loaded-skill");',
      'expect(app.shows("id:tool-skill-markdown")).toBe(false);',
      'await app.press("id:tool-expand-loaded-skill");',
      'await app.waitFor("id:tool-skill-markdown");',
      'expect(app.texts().join(" ")).toContain("Fixture skill heading");',
      'expect(app.texts().join(" ")).not.toContain("<skill_content");',
      'expect(app.texts().join(" ")).not.toContain("**native Markdown**");',
      'await app.press("id:tool-skill-close");',
      'await app.waitFor("id:tool-skill-markdown", { state: "gone" });',
      'await app.press("id:tool-expand-loaded-skill");',
      'await app.waitFor("id:tool-skill-markdown");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('shell detail is compact literal native text, toggles independently and reads same-ID replacements (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-literal-shell");',
      'expect(app.shows("text:**literal output**")).toBe(false);',
      'await app.press("id:tool-expand-literal-shell");',
      'await app.waitFor("id:tool-shell-output-literal-shell");',
      'expect(app.texts()).toContain("**literal output**");',
      'expect(app.texts().filter(text => text === "printf **literal**").length).toBe(1);',
      'expect(app.texts()).not.toContain("Completed");',
      'expect(app.texts()).not.toContain("Output");',
      'expect(app.texts()).not.toContain("timeout");',
      'await app.press("id:tool-expand-literal-shell");',
      'expect(app.shows("id:tool-shell-output-literal-shell")).toBe(false);',
      'await app.press("id:tool-expand-literal-shell");',
      'await app.press("id:replace-tool");',
      'await app.waitFor("text:fixture failure");',
      'expect(app.texts()).not.toContain("**literal output**");',
      'expect(app.texts()).toContain("printf replacement");',
      'await app.press("id:expire-page");',
      'expect(app.enabled("id:tool-expand-literal-shell")).toBe(false);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('flat JSON shell output extracts exit code, renders clean peek, and opens NativeSheet inspector with view switching and copy (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-json-shell");',
      'expect(app.shows("id:tool-shell-exit-json-shell")).toBe(true);',
      'expect(app.texts()).toContain("exit 75");',
      'expect(app.texts()).toContain("curl -sS");',
      'expect(app.shows("id:tool-shell-inspector-sheet")).toBe(false);',
      'expect(app.shows("id:tool-shell-inspector-view-fields")).toBe(false);',
      'await app.press("id:tool-expand-json-shell");',
      'await app.waitFor("id:tool-shell-output-json-shell");',
      'expect(app.shows("id:tool-shell-input-json-shell")).toBe(true);',
      'expect(app.texts()).toContain("running");',
      'expect(app.texts()).toContain("opencode-123");',
      'expect(app.texts().join(" ")).not.toContain("Exit code: 75");',
      'await app.press("id:tool-shell-inspect-json-shell");',
      'await app.waitFor("id:tool-shell-inspector-view-fields");',
      'expect(app.shows("id:tool-shell-inspector-command")).toBe(true);',
      'expect(app.shows("id:tool-shell-inspector-exit-badge")).toBe(true);',
      'await app.press("id:tool-shell-inspector-tab-tree");',
      'await app.waitFor("id:tool-shell-inspector-view-tree");',
      'expect(app.texts().join(" ")).toContain("opencode-123");',
      'await app.press("id:tool-shell-inspector-tab-raw");',
      'await app.waitFor("id:tool-shell-inspector-view-raw");',
      'expect(app.texts().join(" ")).toContain(\'{"state":"running","tmux":"opencode-123","pid":42819,"ok":false}\');',
      'expect(app.texts().join(" ")).not.toContain("Exit code: 75");',
      'await app.press("id:tool-shell-inspector-copy-output");',
      'await app.waitFor("label:Copied output");',
      'await app.press("id:tool-shell-inspector-close");',
      'await app.waitFor("id:tool-shell-inspector-sheet", { state: "gone" });',
      'await app.press("id:tool-shell-summary-json-shell");',
      'await app.waitFor("id:tool-shell-inspector-view-fields");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('multi-line shell log previews at most 4 lines and supports error filtering, search, and copy in NativeSheet inspector (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-log-shell");',
      'expect(app.shows("id:tool-shell-exit-log-shell")).toBe(true);',
      'expect(app.texts()).toContain("exit 1");',
      'await app.press("id:tool-expand-log-shell");',
      'await app.waitFor("id:tool-shell-output-log-shell");',
      'expect(app.texts().join("\\n")).toContain("RUN  v4.1.11 /fixture");',
      'expect(app.texts().join("\\n")).not.toContain("stdout | gamma setup complete");',
      'expect(app.texts().join("\\n")).not.toContain("AssertionError: expected 75 to equal 0");',
      'expect(app.texts()).toContain("4 more lines");',
      'await app.press("id:tool-shell-inspect-log-shell");',
      'await app.waitFor("id:tool-shell-inspector-view-log");',
      'expect(app.texts().join("\\n")).toContain("stdout | gamma setup complete");',
      'expect(app.texts().join("\\n")).toContain("AssertionError: expected 75 to equal 0");',
      'await app.press("id:tool-shell-inspector-only-errors");',
      'await app.waitUntil(() => !app.texts().join("\\n").includes("stdout | gamma setup complete"));',
      'expect(app.texts().join("\\n")).toContain("AssertionError: expected 75 to equal 0");',
      'await app.press("id:tool-shell-inspector-only-errors");',
      'await app.waitUntil(() => app.texts().join("\\n").includes("stdout | gamma setup complete"));',
      'await app.type("id:tool-shell-inspector-search", "setup complete");',
      'await app.waitUntil(() => !app.texts().join("\\n").includes("AssertionError: expected 75 to equal 0"));',
      'expect(app.texts().join("\\n")).toContain("stdout | gamma setup complete");',
      'await app.press("id:tool-shell-inspector-copy-output");',
      'await app.waitFor("label:Copied output");',
      'await app.press("id:tool-shell-inspector-close");',
      'await app.waitFor("id:tool-shell-inspector-sheet", { state: "gone" });',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
