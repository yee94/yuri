import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { prepareChangesEngineDriver } from './tests/chat-changes-engine-driver';

function run(steps: string[], ios = false) {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const driver = prepareChangesEngineDriver(directory, 'tool-diff-fixture.tsx', [
    'await app.waitFor("text:TOOL DIFF READY");',
    'if (capture) await app.screenshot(frames + "/tools-chrome-uikit.png");', ...steps,
  ], { ios, capture: ios && process.env.NSH_TOOL_DIFF_SCREENSHOTS === '1' });
  try {
    const device = process.env.NSH_TOOL_DIFF_DEVICE;
    const target = ios ? ['--target', 'ios', ...(device ? ['--device', device] : [])] : ['--web-host', driver.bundleHost('tool-diff-fixture-host.js')];
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver.testFile, ...target], { cwd: directory, encoding: 'utf8', timeout: 90_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { driver.dispose(); }
}

test('remote Read and apply_patch navigate to the peer file and the historical diff', () => run([
  'await app.press("id:tool-expand-remote-read");',
  'await app.waitFor("text:peer:docs/mockups/yuri-colors.eficy:12");',
  'await app.press("id:tool-expand-remote-patch");',
  'await app.waitFor("id:changes-native-diff");',
  'await app.waitFor("text:NEW_WORD");',
  'await app.press("id:changes-open-preview");',
  'await app.waitFor("text:preview:docs/mockups/yuri-colors.eficy:undefined");',
]), 105_000);

test('slim tool diff renders the exact patch and reuses it on a second press', () => run([
  'await app.waitFor("text:reads:0 previews:0");',
  'await app.press("id:tool-expand-slim-patch");',
  'await app.waitFor("text:EXACT_HISTORY");',
  'await app.press("id:changes-close");',
  'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
  'await app.press("id:tool-expand-slim-patch");',
  'await app.waitFor("text:reads:1 previews:2");',
]), 105_000);

const steps = [
  'expect(app.shows("text:example.ts")).toBe(true);',
  'expect(app.shows("id:tool-duration-edit")).toBe(false);',
  'expect(app.shows("id:tool-duration-grep")).toBe(false);',
  'await app.press("id:tool-expand-grep");',
  'await app.waitFor("id:tool-search-inspector-header");',
  'await app.waitFor("text:fixture literal **result**");',
  'if (capture) await app.screenshot(frames + "/tools-expanded-uikit.png");',
  'expect(app.shows("text:Completed")).toBe(false);',
  'expect(app.shows("text:Output")).toBe(false);',
  'await app.press("id:tool-search-inspector-close");',
  'await app.waitFor("id:tool-search-inspector-header", { state: "gone" });',
  'expect(app.shows("text:fixture request failed")).toBe(false);',
    'await app.press("id:tool-expand-failed");',
  'expect(app.shows("text:fixture request failed")).toBe(false);',
  'await app.press("id:tool-expand-failed");',
  'await app.press("id:tool-expand-edit");',
  'await app.waitFor("id:changes-native-diff");',
  'await app.waitFor("text:NEW_WORD");',
  'if (capture) await app.screenshot(frames + "/tool-patch-diff-uikit.png");',
  'await app.waitUntil(() => app.enabled("id:changes-open-preview"));',
  'expect(app.shows("id:changes-first-change")).toBe(false);',
  'await app.press("id:changes-open-preview");',
  'await app.waitFor("text:preview:/fixture/example.ts:undefined");',
  'await app.press("id:tool-expand-multi");',
  'await app.waitFor("id:native-changes-sheet >> text:other.ts");',
  'expect(app.shows("id:changes-native-diff")).toBe(false);',
  'await app.press("id:native-changes-sheet >> text:first.ts");',
  'await app.waitFor("text:FIRST_HISTORY");',
  'await app.press("id:changes-back");',
  'await app.press("id:native-changes-sheet >> text:other.ts");',
  'await app.waitFor("text:OTHER_HISTORY");',
  'expect(app.shows("text:FIRST_HISTORY")).toBe(false);',
  'await app.press("id:changes-open-preview");',
  'await app.waitFor("text:preview:other.ts:undefined");',
  'await app.press("id:tool-expand-partial-multi");',
  'await app.waitFor("id:changes-history-file-thin.ts");',
  'await app.press("id:changes-history-file-complete.ts");',
  'await app.waitFor("text:COMPLETE_HISTORY");',
  'await app.press("id:changes-close");',
  'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
  'await app.press("id:fixture-text-pair");',
  'await app.waitFor("id:changes-native-diff");',
  'await app.waitFor("text:const value = \\\"PAIR_NEW\\\";");',
  'if (capture) await app.screenshot(frames + "/tool-pair-diff-uikit.png");',
  'await app.press("id:changes-close");',
  'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
  'await app.press("id:fixture-delete");',
  'await app.waitFor("text:DELETED_ONLY");',
  'await app.press("id:changes-close");',
  'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
  'await app.press("id:fixture-binary");',
  'await app.waitUntil(() => app.shows("id:native-changes-sheet"));',
  'expect(app.shows("id:changes-native-diff")).toBe(false);',
  'await app.press("id:changes-close");',
  'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
  'await app.press("id:fixture-empty");',
  'await app.waitFor("id:changes-native-diff");',
  'await app.waitFor("text:Working tree clean, no changes to display");',
  'expect(app.shows("id:changes-first-change")).toBe(false);',
  'expect(app.shows("id:changes-layout")).toBe(true);',
  'await app.press("id:changes-close");',
  'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
  'await app.press("id:fixture-expire");',
  'expect(app.enabled("id:tool-expand-edit")).toBe(false);',
];
test('native tool chrome and built-in diff retain historical bodies, text pairs, deletion, binary and lifecycle', () => run(steps), 105_000);
test.skipIf(process.env.NSH_TOOL_DIFF_IOS !== '1')('UIKit mounts the production NSH DiffView and navigates historical tools without Host/model calls', () => run(steps, true), 105_000);

test('built-in diff virtualizes a 2000-line replacement without app-owned per-line nodes', () => run([
  'await app.press("id:fixture-long");', 'await app.waitFor("id:changes-native-diff");',
  'await app.waitFor("text:old 0");', 'expect(app.texts().length < 500).toBe(true);',
  'await app.press("id:changes-close");',
  'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
]), 105_000);
