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
      'await app.press("id:chat-header-metadata"); await app.waitFor("text:28.9K/400.0K");',
      'await app.press("id:chat-header-metadata");',
      'await app.press("id:session-switcher-open"); await app.waitFor("id:projects-task-ses_a");',
      'await app.press("id:projects-task-ses_a"); await app.waitFor("id:session-switcher-draft");',
      'expect(app.value("id:session-switcher-draft")).toBe("Keep the original Chat draft");',
      'await app.press("id:session-switcher-open"); await app.waitFor("id:session-switcher-tab-pinned");',
      'await app.press("id:session-switcher-tab-pinned"); await app.waitFor("id:projects-task-ses_b");',
      'expect(app.layout("id:projects-task-ses_a")).toBe(null);',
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

it('previews the session sheet during a transcript swipe and keeps vertical scrolling and cancellation separate', async () => {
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
      'test("transcript swipe and grabber settle", async () => {',
      `const app = await open(${JSON.stringify('./' + fixture.entry)}, { network: "live" });`,
      'const transcript = "id:session-switcher-list", sheet = "id:session-switcher-sheet";',
      'const offset = () => Number(app.accessibility("id:session-switcher-scroll-offset").label);',
      'await app.waitFor(transcript);',
      ...(ios ? [
        'expect(app.layout("id:session-switcher-overlay")).not.toBe(null);',
        'expect(app.layout("id:session-switcher-content")).toBe(null);',
      ] : []),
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
        'await app.waitUntil(() => app.layout(sheet) !== null);',
        'await app.drop();',
      ]),
      'await app.waitUntil(() => app.layout(sheet) === null);',
      ...(ios ? ['expect(app.layout("id:session-switcher-overlay")).not.toBe(null);'] : []),
      drag('transcript', -92, 25),
      'const grabber = "id:session-switcher-grabber";',
      'await app.waitFor(grabber);',
      'await app.waitFor("text:Switcher detent 0.72");',
      'await app.waitFor("id:projects-task-ses_a");',
      'expect(app.layout("id:projects-home-scroll")).toBe(null);',
      'expect(app.layout("id:projects-task-menu-ses_a")).toBe(null);',
      'await app.press("id:session-switcher-tab-local:first");',
      'await app.waitUntil(() => app.layout("id:projects-task-ses_a") === null);',
      'await app.press("id:session-switcher-tab-local:second");',
      'await app.waitFor("id:projects-task-ses_a");',
      ...(ios || android ? [] : [
        'await app.press("id:projects-task-ses_a");',
        'await app.waitUntil(() => app.layout(sheet) === null);',
        'expect(offset()).toBe(anchor);',
        drag('transcript', -92, 25),
        'await app.waitFor(grabber);',
        'await app.waitFor("text:Switcher detent 0.72");',
      ]),
      drag('"id:session-switcher-grabber"', 0, -190),
      'await app.waitFor("text:Switcher detent 0.98");',
      drag('"id:session-switcher-grabber"', 0, 190),
      'await app.waitFor("text:Switcher detent 0.72");',
      ...(ios || android ? [
        'const tasks = "id:session-switcher-tasks";',
        'for (let index = 0; index < 10; index++) {',
        drag('tasks', 0, -180),
        '}',
        'expect(app.layout(sheet)).not.toBe(null);',
        ...(process.env.NSH_SESSION_SWITCHER_SCREENSHOT ? [`await app.screenshot(${JSON.stringify(process.env.NSH_SESSION_SWITCHER_SCREENSHOT)});`] : []),
      ] : []),
      'await app.press("id:session-switcher-backdrop", {position: {x: 80, y: 115}});',
      'await app.waitUntil(() => app.layout(sheet) === null);',
      'await app.waitFor(transcript);',
      'expect(offset()).toBe(anchor);',
      drag('transcript', -55, 0),
      'await app.waitFor(grabber);',
      'await app.waitFor("text:Switcher detent 0.72");',
      drag('"id:session-switcher-grabber"', 0, 250),
      'await app.waitUntil(() => app.layout(sheet) === null);',
      'expect(offset()).toBe(anchor);',
      ios || android ? drag('transcript', 0, -85) : 'await app.scroll(transcript, 85);',
      'await app.waitUntil(() => offset() > anchor);',
      'expect(app.layout(sheet)).toBe(null);',
      'await app.press("id:session-switcher-interrupt");',
      'await app.waitUntil(() => app.layout(sheet) !== null);',
      'await app.waitUntil(() => app.layout(sheet) === null);',
      ...(ios || android ? [] : [
        drag('transcript', -92, 25),
        'await app.waitFor("text:Switcher detent 0.72");',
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

it('production Chat opens the dedicated switcher from shortcuts and keeps its draft after repeated swipe previews', async () => {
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
      'await app.waitFor("id:session-switcher-search"); await app.waitFor("id:projects-task-context-actual");',
      'await app.press("id:projects-task-context-actual"); await app.waitFor("id:composer");',
      'await app.keyboard.press("mod+p"); await app.waitFor("id:projects-global-search");',
      'await app.type("id:projects-global-search", "Show Session Switcher");',
      'await app.press("id:projects-search-command:toggle-sidebar"); await app.waitFor("id:session-switcher-search");',
      'await app.keyboard.press("mod+b"); await app.waitFor("id:composer");',
      'const sheet = "id:session-switcher-sheet", transcript = "id:transcript";',
      'for (let i = 0; i < 3; i++) {',
      '  await app.drag(transcript, {x: -24, y: 0}, {hold: 0});',
      '  await app.waitUntil(() => app.layout(sheet) === null);',
      '  await app.drag(transcript, {x: -55, y: 0}, {hold: 0});',
      '  await app.waitFor("id:session-switcher-close");',
      '  await app.press("id:session-switcher-backdrop", {position: {x: 100, y: 115}});',
      '  await app.waitUntil(() => app.layout(sheet) === null);',
      '}',
      'await app.type("id:composer", "Still editable after swipe");',
      'expect(app.value("id:composer")).toBe("Still editable after swipe");',
    ].join('\n') });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, (result.stdout + result.stderr).slice(-6500)).toBe(0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 100_000);
