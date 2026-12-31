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
      'const next = app.layout("id:tool-expand-literal-shell");',
      'await app.press("id:tool-expand-deferred"); await app.waitFor("id:tool-skill-retry");',
      'expect(app.layout("id:tool-expand-literal-shell")).toEqual(next);',
      'expect(app.texts().join(" ")).not.toContain("Id: fixture-skill");',
      'await app.press("id:tool-skill-retry"); await app.waitFor("id:tool-skill-markdown");',
      'expect(app.texts().join(" ")).toContain("Fixture skill heading");',
      'await app.press("id:tool-skill-close"); await app.waitFor("id:tool-skill-markdown", { state: "gone" });',
      'const skillRow = app.layout("id:tool-expand-loaded-skill"), nextRow = app.layout("id:tool-session-ses_sub_1");',
      'await app.press("id:tool-expand-loaded-skill");',
      'await app.waitFor("id:tool-skill-markdown");',
      'expect(app.layout("id:tool-expand-loaded-skill")).toEqual(skillRow);',
      'expect(app.layout("id:tool-session-ses_sub_1")).toEqual(nextRow);',
      'expect(app.texts().join(" ")).toContain("Fixture skill heading");',
      'expect(app.texts().join(" ")).not.toContain("<skill_content");',
      'expect(app.texts().join(" ")).not.toContain("**native Markdown**");',
      'await app.press("id:tool-skill-close");',
      'await app.waitFor("id:tool-skill-markdown", { state: "gone" });',
      'expect(app.layout("id:tool-session-ses_sub_1")).toEqual(nextRow);',
      'await app.press("id:tool-expand-loaded-skill");',
      'await app.waitFor("id:tool-skill-markdown");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('shell tool opens NativeSheet inspector directly without inline expansion and reflects same-ID replacements (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-literal-shell");',
      'await app.waitFor("id:tool-remote-fleet-shell");',
      'expect(app.shows("id:tool-remote-literal-shell")).toBe(false);',
      'expect(app.texts()).toContain("GPU Studio");',
      'expect(app.texts()).not.toContain("Remote · GPU Studio");',
      'expect(app.layout("id:tool-remote-fleet-shell").height).toBeLessThanOrEqual(16);',
      'const originalRow = app.layout("id:tool-expand-fleet-shell");',
      'await app.press("id:toggle-host"); await app.waitFor("id:tool-remote-fleet-shell", {state:"gone"});',
      'expect(app.layout("id:tool-expand-fleet-shell")).toEqual(originalRow);',
      'await app.press("id:toggle-host"); await app.waitFor("id:tool-remote-fleet-shell");',
      'expect(app.layout("id:tool-expand-fleet-shell")).toEqual(originalRow);',
      // The row and badge edges are independently rounded to whole pixels.
      'expect(app.layout("id:tool-remote-fleet-shell").width).toBeLessThanOrEqual(Math.ceil(originalRow.width * .28) + 1);',
      'expect(app.shows("id:tool-duration-literal-shell")).toBe(true);',
      'expect(app.texts()).toContain("11.4s");',
      'expect(app.shows("id:tool-shell-inspector-sheet")).toBe(false);',
      'expect(app.shows("text:**literal output**")).toBe(false);',
      'const shellRow = app.layout("id:tool-expand-literal-shell"), nextRow = app.layout("id:tool-expand-json-shell");',
      'await app.press("id:tool-expand-literal-shell");',
      'await app.waitFor("id:tool-shell-inspector-sheet");',
      'expect(app.layout("id:tool-expand-literal-shell")).toEqual(shellRow);',
      'expect(app.layout("id:tool-expand-json-shell")).toEqual(nextRow);',
      'expect(app.texts()).toContain("**literal output**");',
      'expect(app.texts()).toContain("printf **literal**");',
      'expect(app.texts()).not.toContain("Completed");',
      'expect(app.texts()).not.toContain("timeout");',
      'await app.press("id:tool-shell-inspector-close");',
      'await app.waitFor("id:tool-shell-inspector-sheet", { state: "gone" });',
      'await app.press("id:replace-tool");',
      'await app.press("id:tool-expand-literal-shell");',
      'await app.waitFor("id:tool-shell-inspector-sheet");',
      'await app.waitFor("text:No output produced");',
      'expect(app.texts()).not.toContain("**literal output**");',
      'expect(app.texts()).toContain("printf replacement");',
      'expect(app.shows("id:tool-shell-inspector-exit-badge")).toBe(true);',
      'expect(app.texts()).toContain("exit 2");',
      'expect(app.shows("id:tool-shell-inspector-error")).toBe(true);',
      'expect(app.texts()).toContain("fixture failure");',
      'await app.press("id:tool-shell-inspector-close");',
      'await app.waitFor("id:tool-shell-inspector-sheet", { state: "gone" });',
      'await app.press("id:expire-page");',
      'expect(app.enabled("id:tool-expand-literal-shell")).toBe(false);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('flat JSON shell output opens NativeSheet inspector directly with view switching and copy (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-json-shell");',
      'expect(app.texts()).toContain("curl -sS");',
      'expect(app.shows("id:tool-shell-inspector-sheet")).toBe(false);',
      'expect(app.shows("id:tool-shell-inspector-view-fields")).toBe(false);',
      'await app.press("id:tool-expand-json-shell");',
      'await app.waitFor("id:tool-shell-inspector-view-fields");',
      'expect(app.shows("id:tool-shell-inspector-command")).toBe(true);',
      'expect(app.shows("id:tool-shell-inspector-exit-badge")).toBe(true);',
      'expect(app.texts()).toContain("exit 75");',
      'expect(app.texts()).toContain("running");',
      'expect(app.texts()).toContain("opencode-123");',
      'expect(app.texts().join(" ")).not.toContain("Exit code: 75");',
      'await app.press("id:tool-shell-inspector-copy-command-inline");',
      'await app.waitFor("label:Command copied");',
      `expect(app.clipboard()).toBe(${JSON.stringify('curl -sS \\\n  https://example.invalid/status')});`,
      'await app.press("id:tool-shell-inspector-options");',
      'expect(app.shows("id:tool-shell-inspector-options-copy-command")).toBe(false);',
      'await app.press("id:tool-shell-inspector-options-tree");',
      'await app.waitFor("id:tool-shell-inspector-view-tree");',
      'expect(app.texts().join(" ")).toContain("opencode-123");',
      'await app.press("id:tool-shell-inspector-options");',
      'await app.press("id:tool-shell-inspector-options-raw");',
      'await app.waitFor("id:tool-shell-inspector-view-raw");',
      'expect(app.shows("id:tool-shell-inspector-wrap")).toBe(false);',
      'const raw = "id:tool-shell-inspector-view-raw";',
      'await app.setViewport(320, 844);',
      'const narrowHeight = app.layout(raw).height;',
      'await app.setViewport(800, 844);',
      'expect(app.layout(raw).height).toBeLessThan(narrowHeight);',
      'await app.setViewport(390, 844);',
      'expect(app.texts().join(" ")).toContain(\'{"state":"running","tmux":"opencode-123","pid":42819,"ok":false}\');',
      'expect(app.texts().join(" ")).not.toContain("Exit code: 75");',
      'await app.press("id:tool-shell-inspector-copy-output");',
      'await app.waitFor("label:Copied output");',
      'expect(app.clipboard()).toBe(\'{"state":"running","tmux":"opencode-123","pid":42819,"ok":false}\');',
      'await app.press("id:tool-shell-inspector-close");',
      'await app.waitFor("id:tool-shell-inspector-sheet", { state: "gone" });',
      'await app.press("id:tool-expand-json-shell");',
      'await app.waitFor("id:tool-shell-inspector-view-fields");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('multi-line shell log opens NativeSheet inspector directly with error filtering and copy (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-log-shell");',
      'expect(app.shows("id:tool-shell-inspector-sheet")).toBe(false);',
      'await app.press("id:tool-expand-log-shell");',
      'await app.waitFor("id:tool-shell-inspector-view-log");',
      'expect(app.shows("id:tool-shell-inspector-search")).toBe(false);',
      'expect(app.texts()).toContain("exit 1");',
      'const header = "id:tool-shell-inspector-header", command = "id:tool-shell-inspector-command", scroll = "id:tool-shell-inspector-scroll";',
      'const headerY = app.layout(header).y, commandY = app.layout(command).y;',
      'await app.scroll(scroll, 16);',
      'expect(app.layout(header).y).toBe(headerY);',
      'expect(app.layout(command).y).toBeLessThan(commandY);',
      'await app.scroll(scroll, -16);',
      'const longLine = "text:RUN  v4.1.11 /fixture/" + "long-directory/".repeat(16) + "end-of-line";',
      'const wrappedLine = app.layout(longLine);',
      'expect(app.shows("id:tool-shell-inspector-wrap")).toBe(false);',
      'expect(wrappedLine.width).toBeLessThan(app.layout("id:tool-shell-inspector-view-log").width);',
      'expect(wrappedLine.height).toBeGreaterThan(app.layout("text:✓ src/alpha.test.ts (3 tests) 12ms").height);',
      'expect(app.texts().join("\\n")).toContain("stdout | gamma setup complete");',
      'expect(app.texts().join("\\n")).toContain("AssertionError: expected 75 to equal 0");',
      'await app.press("id:tool-shell-inspector-options");',
      'await app.press("id:tool-shell-inspector-options-only-errors");',
      'await app.waitUntil(() => !app.texts().join("\\n").includes("stdout | gamma setup complete"));',
      'expect(app.texts().join("\\n")).toContain("AssertionError: expected 75 to equal 0");',
      'await app.press("id:tool-shell-inspector-options");',
      'await app.press("id:tool-shell-inspector-options-only-errors");',
      'await app.waitUntil(() => app.texts().join("\\n").includes("stdout | gamma setup complete"));',
      'await app.press("id:tool-shell-inspector-copy-output");',
      'await app.waitFor("label:Copied output");',
      'await app.press("id:tool-shell-inspector-close");',
      'await app.waitFor("id:tool-shell-inspector-sheet", { state: "gone" });',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('native shell event rows open directly in NativeSheet inspector and expand nested JSONL (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-event-shell");',
      'await app.press("id:tool-expand-event-shell");',
      'await app.waitFor("id:tool-shell-inspector-view-events");',
      'expect(app.texts()).toContain("state=DONE · tool_name=load_fixture · step_index=1");',
      'expect(app.texts()).toContain("state=ERROR · tool_name=run_tests · step_index=2");',
      'expect(app.texts().join(" ")).not.toContain("[object Object]");',
      'await app.press("id:tool-shell-event-2");',
      'expect(app.texts()).toContain("step_update:");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('search, glob, and list tools open NativeSheet preview directly with spaced items and dismiss before opening files (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-search-files");',
      'const grepRow = app.layout("id:tool-expand-search-files"), globRow = app.layout("id:tool-expand-find-files");',
      'await app.press("id:tool-expand-search-files");',
      'await app.waitFor("id:tool-search-inspector-sheet");',
      'await app.waitFor("id:tool-search-inspector-view-matches");',
      'expect(app.layout("id:tool-expand-search-files")).toEqual(grepRow);',
      'expect(app.layout("id:tool-expand-find-files")).toEqual(globRow);',
      'expect(app.shows("id:tool-search-inspector-query")).toBe(false);',
      'expect(app.shows("id:tool-search-inspector-stats")).toBe(true);',
      'expect(app.texts()).toContain("packages/nsh");',
      'expect(app.texts()).toContain("2");',
      'expect(app.texts()).toContain("3");',
      'expect(app.texts()).toContain("transcript-tools.tsx");',
      'expect(app.texts()).toContain("chat-page.tsx");',
      'const firstGroup = app.layout("id:tool-search-group-/fixture/packages/nsh/transcript-tools.tsx");',
      'const secondGroup = app.layout("id:tool-search-group-/fixture/packages/nsh/chat-page.tsx");',
      'expect(secondGroup.y - (firstGroup.y + firstGroup.height)).toBeGreaterThanOrEqual(8);',
      'await app.press("id:tool-search-inspector-options");',
      'await app.press("id:tool-search-inspector-options-raw");',
      'await app.waitFor("id:tool-search-inspector-view-raw");',
      'await app.press("id:tool-search-inspector-options");',
      'await app.press("id:tool-search-inspector-options-matches");',
      'await app.waitFor("id:tool-search-inspector-view-matches");',
      'await app.press("id:tool-search-inspector-copy-output");',
      'await app.waitFor("label:Copied output");',
      'await app.press("text:openChild()");',
      'await app.waitFor("id:tool-search-inspector-sheet", { state: "gone" });',
      'await app.waitFor("text:file:/fixture/packages/nsh/transcript-tools.tsx:42");',
      'await app.press("id:tool-expand-find-files");',
      'await app.waitFor("id:tool-search-inspector-sheet");',
      'expect(app.texts()).toContain("search-output-inspector.tsx");',
      'await app.press("text:search-output-inspector.tsx");',
      'await app.waitFor("id:tool-search-inspector-sheet", { state: "gone" });',
      'await app.waitFor("text:file:/fixture/packages/nsh/search-output-inspector.tsx:undefined");',
      'await app.press("id:tool-expand-list-dir");',
      'await app.waitFor("id:tool-search-inspector-sheet");',
      'expect(app.texts()).toContain("App.swift");',
      'await app.press("text:App.swift");',
      'await app.waitFor("id:tool-search-inspector-sheet", { state: "gone" });',
      'await app.waitFor("text:file:/fixture/packages/nsh/ios/App.swift:undefined");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('execute code tool opens NativeSheet inspector directly without inline expansion and supports code/output copy and view switching (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-expand-code-execute");',
      'expect(app.shows("id:tool-duration-code-execute")).toBe(true);',
      'expect(app.texts()).toContain("3.2s");',
      'expect(app.shows("id:tool-code-inspector-sheet")).toBe(false);',
      'const execRow = app.layout("id:tool-expand-code-execute"), skillRow = app.layout("id:tool-expand-loaded-skill");',
      'await app.press("id:tool-expand-code-execute");',
      'await app.waitFor("id:tool-code-inspector-sheet");',
      'await app.waitFor("id:tool-code-inspector-view-tree");',
      'expect(app.layout("id:tool-expand-code-execute")).toEqual(execRow);',
      'expect(app.layout("id:tool-expand-loaded-skill")).toEqual(skillRow);',
      'expect(app.shows("id:tool-code-inspector-code")).toBe(true);',
      'expect(app.shows("id:tool-shell-inspector-exit-badge")).toBe(false);',
      'expect(app.texts()).toContain("items:");',
      'expect(app.texts()).toContain("[ 1 item ]");',
      'await app.press("text:[ 1 item ]");',
      'await app.waitFor("text:[0]:");',
      'await app.press("text:[0]:");',
      'await app.waitFor("text:\\"tools.wecom.wecom_send\\"");',
      'await app.press("id:tool-code-inspector-copy-code-inline");',
      'await app.waitFor("label:Copied");',
      `expect(app.clipboard()).toBe(${JSON.stringify("return search({ namespace: 'wecom', limit: 20 });")});`,
      'await app.press("id:tool-code-inspector-options");',
      'await app.press("id:tool-code-inspector-options-raw");',
      'await app.waitFor("id:tool-code-inspector-view-raw");',
      'await app.press("id:tool-code-inspector-copy-output");',
      'await app.waitFor("label:Copied output");',
      'expect(app.clipboard()).toBe(\'{"items":[{"path":"tools.wecom.wecom_send","description":"Send message"}]}\');',
      'await app.press("id:tool-code-inspector-close");',
      'await app.waitFor("id:tool-code-inspector-sheet", { state: "gone" });',
      'await app.press("id:tool-expand-code-execute");',
      'await app.waitFor("id:tool-code-inspector-view-tree");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('subagent opens directly without inline unavailable text and todo rows match WebView layout (headless)', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tools-detail-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:tool-session-ses_sub_1");',
      'await app.press("id:tool-session-ses_sub_1");',
      'await app.waitFor("text:chat:ses_sub_1:/fixture");',
      'await app.press("id:tool-session-ses_sub_fail");',
      'await app.waitFor("text:toast:common.unavailable");',
      'expect(app.texts()).not.toContain("Unavailable");',
      'expect(app.texts()).toContain("1/3");',
      'await app.press("id:tool-expand-todo-list");',
      'await app.waitFor("id:tool-todo-todo-list-0");',
      'await app.waitFor("id:tool-todo-todo-list-2");',
      'expect(app.texts()).toContain("Ship fix");',
      'expect(app.texts().join("\\n")).not.toContain("◉ Ship fix");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
