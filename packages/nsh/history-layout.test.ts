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
      'await app.wait(100);',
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

test.skipIf(process.env.NSH_HISTORY_IOS !== '1' && !process.env.NSH_HISTORY_ANDROID_DEVICE)('native history loading stays silent mid-transcript, stays visible at the older edge and clears after the page is adopted', () => {
  const android = process.env.NSH_HISTORY_ANDROID_DEVICE;
  const device = android || process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-layout-fixture.tsx', '--target', android ? 'android' : 'ios', ...(device ? ['--device', device] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:history-layout-slow");',
      'await app.drag("id:history-layout-list", {x: 0, y: 300});',
      'const loading = "id:history-loading-older";',
      'expect(app.shows(loading)).toBe(false);',
      'expect(app.texts()).toContain("requests:idle");',
      'for (let step = 0; step < 4 && !app.shows(loading); step++) await app.drag("id:history-layout-list", {x: 0, y: 500});',
      'await app.waitFor(loading, {timeout: 1500});',
      'const marker = app.layout(loading);',
      'expect(marker.clipped).toBe(false);',
      'expect(marker.y >= 100).toBe(true);',
      'await app.wait(450);',
      'expect(app.layout(loading)?.y).toBe(marker.y);',
      'expect(app.texts()).toContain("Loading more…");',
      'expect(app.texts()).toContain("adoptions:0");',
      ...(process.env.NSH_HISTORY_LOADING_SCREENSHOT ? [`await app.screenshot(${JSON.stringify(process.env.NSH_HISTORY_LOADING_SCREENSHOT)});`] : []),
      'await app.press("id:history-layout-release");',
      'await app.waitFor("text:adoptions:1");',
      'await app.waitUntil(() => !app.shows(loading));',
      'expect(Number(app.texts().find(text => text.startsWith("drift:")).slice(6)) <= 1.1).toBe(true);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

// NSH 0.4 headless measure() does not reflect UIKit's forward-list maintainVisibleContentPosition scroll compensation.
test.skipIf(process.env.NSH_HISTORY_IOS !== '1')('UIKit history adopts eight delayed pages while preserving a released reading anchor', () => {
  const device = process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-layout-fixture.tsx', '--target', 'ios', ...(device ? ['--device', device] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.scroll("id:history-layout-list", -760);',
      'await app.dragAndHold("id:history-layout-list", {x: 0, y: 500});',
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
      'expect(Number(app.texts().find(text => text.startsWith("drift:")).slice(6)) <= 1.5).toBe(true);',
      '}',
      'expect(app.texts()).toContain("measurements:240");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.skipIf(process.env.NSH_HISTORY_IOS !== '1').each(['gesture', 'in progress'] as const)('an older pull keeps its reading position when pagination is %s and the transcript grows past the viewport', source => {
  const device = process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-layout-fixture.tsx', '--target', 'ios', ...(device ? ['--device', device] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:history-layout-short");',
      'await app.press("id:history-layout-slow");',
      ...(source === 'in progress' ? ['await app.press("id:history-layout-manual");', 'await app.waitFor("text:requests:pending");'] : []),
      'await app.drag("id:history-layout-list", {x: 0, y: 70});',
      source === 'gesture' ? 'await app.waitFor("id:history-loading-older");' : 'expect(app.texts()).toContain("adoptions:0");',
      'await app.press("id:history-layout-release");',
      'await app.waitFor("text:adoptions:1");',
      // In forward reading order, a short list starts at the top (y=136) with blank space below.
      // When an older page prepends and total height exceeds the viewport, UIKit clamps scrollOffset
      // to maxOffset so History 218/219 land cleanly at the bottom of the viewport with History 199
      // immediately above them (no blank space below, no jump to the oldest top).
      'const h218 = app.layout("text:History 218"), h199 = app.layout("text:History 199"), listBox = app.layout("id:history-layout-list");',
      'expect(h218.clipped).toBe(false);',
      'expect(h199.clipped).toBe(false);',
      'expect(h218.y).toBeGreaterThan(h199.y);',
      'expect(h218.y).toBeLessThan(listBox.y + listBox.height);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test.skipIf(process.env.NSH_HISTORY_IOS !== '1' && !process.env.NSH_HISTORY_ANDROID_DEVICE)('a commit that loses the native anchor returns the reader to the same row instead of the newest rows', () => {
  const android = process.env.NSH_HISTORY_ANDROID_DEVICE;
  const device = android || process.env.NSH_HISTORY_IOS_DEVICE;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history-layout-fixture.tsx', '--target', android ? 'android' : 'ios', ...(device ? ['--device', device] : [])], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:history-layout-broken-anchor");',
      'await app.drag("id:history-layout-list", {x: 0, y: 300});',
      'await app.press("id:history-layout-manual");',
      'await app.waitFor("text:adoptions:1", {timeout: 8000});',
      'const restored = app.texts().find(text => text.startsWith("restored:"));',
      'expect(Number(restored.slice(9)) <= 2).toBe(true);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
