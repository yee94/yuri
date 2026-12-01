import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

test('streaming updates the last turn without republishing List keys or invalidating settled cells', () => {
  const ios = process.env.NSH_HISTORY_IOS === '1';
  const device = process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-stream-performance-fixture.tsx', '--release',
    ...(ios ? ['--target', 'ios', ...(device ? ['--device', device] : [])] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:stream-bench-start");',
      'await app.waitFor("text:Live message 40");',
      'const result = () => app.accessibility("id:stream-bench-result").name;',
      'await app.waitUntil(() => result().startsWith("BENCH "));',
      'const counts = JSON.parse(result().slice(6));',
      'expect(counts.listUpdates).toBe(0);',
      'expect(counts.historicalReads).toBe(0);',
      'expect(counts.mounts).toBe(0);',
      'await app.press("id:stream-bench-older");',
      'await app.waitFor("id:turn-body-history-399");',
      'await app.press("id:stream-bench-start");',
      'await app.waitUntil(() => result().startsWith("BENCH "));',
      'expect(JSON.parse(result().slice(6)).rowReads).toBe(0);',
      'await app.press("id:stream-bench-latest");',
      'await app.waitFor("text:Live message 80");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.skipIf(process.env.NSH_HISTORY_IOS !== '1' && !process.env.NSH_HISTORY_ANDROID_DEVICE)('native history loading stays visible after a single drag and clears after the page is adopted', () => {
  const android = process.env.NSH_HISTORY_ANDROID_DEVICE;
  const device = android || process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-layout-fixture.tsx', '--target', android ? 'android' : 'ios', ...(device ? ['--device', device] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:history-layout-slow");',
      'await app.drag("id:history-layout-list", {x: 0, y: 300});',
      'const loading = "id:history-loading-older";',
      'await app.waitFor(loading, {timeout: 1500});',
      'const marker = app.layout(loading);',
      'expect(marker.clipped).toBe(false);',
      'expect(marker.y >= 100).toBe(true);',
      'await app.wait(450);',
      'expect(app.layout(loading)?.y).toBe(marker.y);',
      'expect(app.texts()).toContain("Loading more…");',
      'expect(app.texts()).toContain("adoptions:0");',
      ...(process.env.NSH_HISTORY_LOADING_SCREENSHOT ? [`await app.screenshot(${JSON.stringify(process.env.NSH_HISTORY_LOADING_SCREENSHOT)});`] : []),
      'await app.waitFor("text:adoptions:1");',
      'await app.waitUntil(() => !app.shows(loading));',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

// NSH 0.4 headless measure() does not reflect UIKit's inverted-list scroll compensation.
test.skipIf(process.env.NSH_HISTORY_IOS !== '1')('UIKit history adopts eight delayed pages while preserving a released reading anchor', () => {
  const device = process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-layout-fixture.tsx', '--target', 'ios', ...(device ? ['--device', device] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.dragAndHold("id:history-layout-list", {x: 0, y: 300});',
      'await app.waitFor("text:received:1");',
      'expect(app.texts()).toContain("adoptions:0");',
      'await app.drop();',
      'await app.waitFor("text:adoptions:1");',
      'expect(Number(app.texts().find(text => text.startsWith("drift:")).slice(6)) <= 1.1).toBe(true);',
      'for (let page = 2; page <= 8; page++) {',
      'await app.press("id:history-layout-manual");',
      'await app.waitFor("text:adoptions:" + page);',
      'expect(Number(app.texts().find(text => text.startsWith("drift:")).slice(6)) <= 1.1).toBe(true);',
      '}',
      'expect(app.texts()).toContain("measurements:240");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.skipIf(process.env.NSH_HISTORY_IOS !== '1')('UIKit keeps an inner reading anchor when eight pages extend the same assistant group', () => {
  const device = process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-grouped-layout-fixture.tsx', '--target', 'ios', ...(device ? ['--device', device] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.scroll("id:grouped-list", -600);',
      'for (let page = 1; page <= 8; page++) {',
      'await app.press("id:grouped-load-older");',
      'await app.waitFor("text:adoptions:" + page);',
      'expect(Number(app.texts().find(text => text.startsWith("drift:")).slice(6)) <= 1.1).toBe(true);',
      '}',
      'expect(app.texts()).toContain("measurements:240");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
