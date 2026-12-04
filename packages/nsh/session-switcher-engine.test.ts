import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { prepareSessionSwitcherFixture } from './tests/session-switcher-fixture-config.mjs';
import { stageNativeApplication } from './scripts/stage-native-application.mjs';

async function stageFixture(directory: string) {
  const fixture = prepareSessionSwitcherFixture(path.dirname(fileURLToPath(import.meta.url)), directory);
  const stage = await stageNativeApplication({ root: path.join(directory, 'source'), entry: 'packages/nsh/session-switcher-fixture.tsx' });
  copyFileSync(path.join(directory, 'nsh.json'), path.join(stage.cwd, 'nsh.json'));
  return { ...stage, host: fixture.host };
}

// Never run by default. This session intentionally authorizes compile/pure checks only.
it.skipIf(process.env.NSH_SESSION_SWITCHER_ENGINE !== '1')('production catalog/header/Chat draft owners: switch and system Back retain the original draft', async () => {
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, 'session-switcher-engine-'));
  try {
    const fixture = await stageFixture(directory);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--release', '--web-host', fixture.host], { cwd: fixture.cwd, encoding: 'utf8', timeout: 75_000, input: [
      'await app.waitFor("text:ready");',
      'await app.type("id:session-switcher-draft", "Keep the original Chat draft");',
      'await app.press("id:chat-header-details");',
      'await app.waitFor("id:chat-info-context >> text:28.9K / 400.0K");',
      'await app.press("id:chat-metadata-close");',
      'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
      'await app.press("id:session-switcher-open"); await app.waitFor("id:projects-task-ses_a");',
      'await app.press("id:projects-task-ses_a"); await app.waitFor("id:session-switcher-draft");',
      'expect(app.value("id:session-switcher-draft")).toBe("Keep the original Chat draft");',
      'await app.press("id:session-switcher-open"); await app.waitFor("id:projects-task-ses_b");',
      'expect(app.layout("id:session-switcher-tabs")).toBe(null);',
      'expect(app.layout("id:projects-task-ses_b").y).toBeLessThan(app.layout("id:projects-task-ses_a").y);',
      'expect(app.layout("id:projects-task-paging_34")).toBe(null);',
      'await app.scroll("id:session-switcher-tasks", 5000);',
      'await app.waitFor("id:projects-task-paging_34");',
      'expect(app.layout("id:projects-task-more")).toBe(null);',
      'await app.scroll("id:session-switcher-tasks", -5000);',
      'await app.press("id:projects-task-ses_b"); await app.waitUntil(() => app.texts().includes("/workspace/second"));',
      'expect(app.value("id:session-switcher-draft")).toBe("");',
      'await app.back(); await app.waitFor("id:session-switcher-draft");',
      'expect(app.value("id:session-switcher-draft")).toBe("Keep the original Chat draft");',
      'await app.press("id:session-switcher-open"); await app.press("id:session-switcher-new");',
      'await app.waitFor("text:draft:/workspace/second");',
      'expect(app.value("id:session-switcher-draft")).toBe("Keep the original Chat draft");',
      `await app.press("id:session-switcher-audit"); await app.waitUntil(() => app.texts().some(text => text.startsWith(${JSON.stringify('{"requests":')})));`,
      `const audit = JSON.parse(app.texts().find(text => text.startsWith(${JSON.stringify('{"requests":')})));`,
      'expect(audit.rejected).toBe(0); expect(audit.requests.every(row => row.method === "GET")).toBe(true);',
      'expect(app.texts().join("\\n")).not.toMatch(/Unexpected fixture|HTTP 503|ReferenceError|TypeError|capability.*denied/i);',
    ].join('\n') });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 100_000);

it('opens the shared session sheet on left swipe release and preserves the transcript scroll position', async () => {
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, 'session-switcher-swipe-'));
  try {
    const fixture = await stageFixture(directory);
    const ios = process.env.NSH_SESSION_SWITCHER_IOS_DEVICE;
    const android = process.env.NSH_SESSION_SWITCHER_ANDROID_DEVICE;
    const runtime = ios ? ['--target', 'ios', '--device', ios] : android ? ['--target', 'android', '--device', android] : ['--web-host', fixture.host];
    const drag = (selector: string, x: number, y: number) => `await app.drag(${selector}, {x: ${x}, y: ${y}}${android ? '' : ', {hold: 0}'});`;
    const script = 'session-switcher-swipe.test.ts';
    writeFileSync(path.join(fixture.cwd, script), [
      'import { expect, open, test } from "nsh/test";',
      'test("transcript swipe and sheet dismissal", async () => {',
      `const app = await open(${JSON.stringify('./' + fixture.entry)}, { network: "live" });`,
      'const transcript = "id:session-switcher-list", sheet = "id:session-switcher-content";',
      'const offset = () => Number(app.accessibility("id:session-switcher-scroll-offset").label);',
      'await app.waitFor(transcript);',
      'expect(app.layout("id:session-switcher-content")).toBe(null);',
      ...(ios || android ? [
        drag('"id:session-switcher-horizontal"', -167, 0),
        'await app.waitUntil(() => Number(app.accessibility("id:session-switcher-horizontal-offset").label) > 0);',
        'expect(app.layout(sheet)).toBe(null);',
      ] : []),
      ios || android ? drag('transcript', 0, -140) : 'await app.scroll("id:session-switcher-list", 140);',
      'await app.waitUntil(() => offset() > 0);',
      'expect(app.layout(sheet)).toBe(null);',
      'const anchor = offset();',
      ...(android ? [drag('transcript', -24, 0)] : [
        'await app.dragAndHold(transcript, {x: -24, y: 0}, {hold: 0});',
        'await app.waitFor("text:Tracking swipe");',
        'expect(app.layout(sheet)).toBe(null);',
        'await app.drop();',
      ]),
      'await app.waitUntil(() => app.layout(sheet) === null);',
      drag('transcript', -92, 25),
      'await app.waitFor(sheet);',
      'await app.waitFor("id:projects-task-ses_a");',
      'expect(app.layout("id:projects-home-scroll")).toBe(null);',
      'expect(app.layout("id:projects-task-filter-active")).toBe(null);',
      'expect(app.layout("id:session-switcher-tabs")).toBe(null);',
      'expect(app.layout("id:session-switcher-close")).toBe(null);',
      'expect(app.layout("id:session-switcher-search")).toBe(null);',
      // The stock iOS host verifies gesture admission and rendering. The UIKit
      // carrier registers Yuri's SheetPresentation for dismissal validation.
      ...(ios ? [drag('"id:session-switcher-tasks"', 0, -180), 'return;'] : []),
      ...(ios || android ? [] : [
        'await app.press("id:projects-task-ses_a");',
        'await app.waitUntil(() => app.layout(sheet) === null);',
        'expect(offset()).toBe(anchor);',
        drag('transcript', -92, 25),
        'await app.waitFor(sheet);',
      ]),
      ...(ios || android ? [
        'const tasks = "id:session-switcher-tasks";',
        drag('tasks', 0, -180),
        'expect(app.layout(sheet)).not.toBe(null);',
        ...(process.env.NSH_SESSION_SWITCHER_SCREENSHOT ? [`await app.screenshot(${JSON.stringify(process.env.NSH_SESSION_SWITCHER_SCREENSHOT)});`] : []),
      ] : []),
      ...(android ? [
        drag('"id:session-switcher-tasks"', 0, 175),
        'if (app.layout(sheet) !== null) {',
        drag('"id:session-switcher-tasks"', 0, 270),
        '}',
      ] : ['await app.press("id:projects-task-ses_a");']),
      'await app.waitUntil(() => app.layout(sheet) === null);',
      'await app.waitFor(transcript);',
      'expect(offset()).toBe(anchor);',
      drag('transcript', -55, 0),
      'await app.waitFor(sheet);',
      ...(android ? [drag('"id:session-switcher-tasks"', 0, 260)] : ['await app.press("id:projects-task-ses_a");']),
      'await app.waitUntil(() => app.layout(sheet) === null);',
      'expect(offset()).toBe(anchor);',
      ios || android ? drag('transcript', 0, -85) : 'await app.scroll(transcript, 85);',
      'await app.waitUntil(() => offset() > anchor);',
      'expect(app.layout(sheet)).toBe(null);',
      'await app.press("id:session-switcher-interrupt");',
      'await app.waitFor("text:Tracking swipe");',
      'await app.waitFor("text:Swipe idle");',
      'expect(app.layout(sheet)).toBe(null);',
      ...(ios || android ? [] : [
        drag('transcript', -92, 25),
        'await app.waitFor(sheet);',
        'await app.waitFor("id:projects-task-ses_b");',
        'await app.press("id:projects-task-ses_b");',
        'await app.waitFor("id:session-switcher-target-ses_b");',
        'await app.waitUntil(() => app.layout(sheet) === null);',
      ]),
      'await app.type("id:session-switcher-draft", "Recovered");',
      'expect(app.value("id:session-switcher-draft")).toBe("Recovered");',
      '}, 60_000);',
    ].join('\n'));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', script, '--release', ...runtime], { cwd: fixture.cwd, encoding: 'utf8', timeout: 110_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, (result.stdout + result.stderr).slice(-6500)).toBe(0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 120_000);

it('production Chat keeps its draft when closing the switcher and returns home after selecting another conversation', async () => {
  const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tests/context-usage-production');
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(path.join(parent, 'session-switcher-production-'));
  try {
    const stage = await stageNativeApplication({ root: path.join(directory, 'source'), entry: 'packages/nsh/tests/context-usage-production/fixture.tsx' });
    const config = JSON.parse(readFileSync(path.join(fixture, 'nsh.json'), 'utf8'));
    writeFileSync(path.join(stage.cwd, 'nsh.json'), JSON.stringify({ ...config, theme: 'theme.json' }));
    const host = path.join(directory, 'host.js');
    const built = spawnSync('bun', ['build', path.join(fixture, 'host.js'), '--target=browser', '--outfile', host], { encoding: 'utf8', timeout: 30_000 });
    expect(built.status, built.stdout + built.stderr).toBe(0);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', stage.entry, '--release', '--web-host', host], { cwd: stage.cwd, encoding: 'utf8', timeout: 90_000, input: [
      'await app.waitFor("id:project-session-context-actual >> nth=0");',
      'await app.press("id:project-session-context-actual >> nth=0");',
      'await app.waitFor("text:Synthetic answer");',
      'await app.keyboard.press("mod+b");',
      'await app.waitFor("id:session-switcher-new"); await app.waitFor("id:projects-task-context-actual");',
      'await app.press("id:projects-task-context-actual"); await app.waitFor("id:composer");',
      'await app.keyboard.press("mod+p"); await app.waitFor("id:projects-global-search");',
      'await app.type("id:projects-global-search", "Show Session Switcher");',
      'await app.press("id:projects-search-command:toggle-sidebar"); await app.waitFor("id:session-switcher-new");',
      'await app.keyboard.press("mod+b"); await app.waitFor("id:composer");',
      'const sheet = "id:session-switcher-content", transcript = "id:transcript";',
      'for (let i = 0; i < 3; i++) {',
      '  await app.drag(transcript, {x: -24, y: 0}, {hold: 0});',
      '  await app.waitUntil(() => app.layout(sheet) === null);',
      '  await app.drag(transcript, {x: -55, y: 0}, {hold: 0});',
      '  await app.waitFor("id:session-switcher-new");',
      '  await app.press("id:projects-task-context-actual");',
      '  await app.waitUntil(() => app.layout(sheet) === null);',
      '}',
      'await app.type("id:composer", "Still editable after swipe");',
      'expect(app.value("id:composer")).toBe("Still editable after swipe");',
      'await app.keyboard.press("mod+b"); await app.waitFor("id:projects-task-context-alternate");',
      'await app.press("id:projects-task-context-actual"); await app.waitFor("id:composer");',
      'expect(app.value("id:composer")).toBe("Still editable after swipe");',
      'await app.drag(transcript, {x: -55, y: 0}, {hold: 0});',
      'await app.waitFor("id:projects-task-context-alternate");',
      'await app.press("id:projects-task-context-alternate");',
      'await app.waitFor("text:Message in the other conversation");',
      'await app.back();',
      'expect(app.shows("id:projects-home-scroll")).toBe(true);',
      'expect(app.shows("id:composer")).toBe(false);',
      'await app.press("id:project-session-context-actual >> nth=0"); await app.waitFor("text:Synthetic answer");',
      'await app.waitUntil(() => app.value("id:composer") === "Still editable after swipe");',
      'await app.keyboard.press("mod+b"); await app.waitFor("id:projects-task-context-alternate");',
      'await app.press("id:projects-task-context-alternate");',
      'await app.waitFor("text:Message in the other conversation");',
      'await app.press("id:chat-header-back");',
      'expect(app.shows("id:projects-home-scroll")).toBe(true);',
      'expect(app.shows("id:composer")).toBe(false);',
    ].join('\n') });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, (result.stdout + result.stderr).slice(-6500)).toBe(0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 100_000);
