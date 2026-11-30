import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
      'await app.press("id:session-switcher-open"); await app.waitFor("id:project-session-ses_a");',
      'await app.press("id:project-session-ses_a"); await app.waitFor("id:session-switcher-draft");',
      'expect(app.value("id:session-switcher-draft")).toBe("Keep the original Chat draft");',
      'await app.press("id:session-switcher-open"); await app.waitFor("id:project-session-ses_b");',
      'await app.press("id:project-session-ses_b"); await app.waitUntil(() => app.texts().includes("/workspace/second"));',
      'expect(app.value("id:session-switcher-draft")).toBe("");',
      'await app.back(); await app.waitFor("id:session-switcher-draft");',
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
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry, '--release', ...runtime], { cwd: fixture.cwd, encoding: 'utf8', timeout: 110_000, input: [
      'const transcript = "id:session-switcher-transcript", sheet = "id:session-switcher-sheet";',
      'const offset = () => Number(app.accessibility("id:session-switcher-scroll-offset").label);',
      'await app.waitFor(transcript);',
      ...(ios || android ? [drag('"id:session-switcher-horizontal"', -167, 0), 'expect(app.layout(sheet)).toBe(null);'] : []),
      ios || android ? drag('transcript', 0, -140) : 'await app.scroll("id:session-switcher-list", 140);',
      'await app.waitUntil(() => offset() > 0);',
      'expect(app.layout(sheet)).toBe(null);',
      'const anchor = offset();',
      ...(android ? [drag('transcript', -52, 0)] : [
        'await app.dragAndHold(transcript, {x: -52, y: 0}, {hold: 0});',
        'await app.waitUntil(() => app.layout(sheet) !== null);',
        'await app.drop();',
      ]),
      'await app.waitUntil(() => app.layout(sheet) === null);',
      drag('transcript', -167, 0),
      'await app.waitFor("id:session-switcher-grabber");',
      drag('"id:session-switcher-grabber"', 0, -190),
      'await app.waitFor("id:session-switcher-grabber");',
      drag('"id:session-switcher-grabber"', 0, 190),
      'await app.waitFor("id:session-switcher-grabber");',
      'await app.press("id:session-switcher-backdrop", {position: {x: 80, y: 115}});',
      'await app.waitUntil(() => app.layout(sheet) === null);',
      'await app.waitFor(transcript);',
      'expect(offset()).toBe(anchor);',
      drag('transcript', -167, 0),
      'await app.waitFor("id:session-switcher-grabber");',
      drag('"id:session-switcher-grabber"', 0, 250),
      'await app.waitUntil(() => app.layout(sheet) === null);',
      'expect(offset()).toBe(anchor);',
    ].join('\n') });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, (result.stdout + result.stderr).slice(-6500)).toBe(0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 120_000);
