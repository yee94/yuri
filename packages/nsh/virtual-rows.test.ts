import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const directory = path.dirname(fileURLToPath(import.meta.url));

function run(steps: string[]) {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'virtual-rows-fixture.tsx', '--web-host', 'tests/host.js'], { cwd: directory, encoding: 'utf8', timeout: 60_000, input: steps.join('\n') });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

test('2,000 rows inside one List row mount only near the viewport, reach the last row and collapse again', () => {
  run([
    'const mounted = () => app.texts().filter(text => text.startsWith("file-")).length;',
    'await app.waitFor("id:file-0");',
    'expect(mounted()).toBe(3);',
    'await app.press("id:toggle");',
    'await app.waitFor("id:file-10");',
    'expect(mounted()).toBeGreaterThan(10);',
    'expect(mounted()).toBeLessThan(150);',
    'await app.scroll("id:outer", 1200);',
    'await app.waitFor("id:file-45");',
    'expect(mounted()).toBeLessThan(150);',
    'await app.press("id:turn");',
    'await app.waitFor("id:file-1999");',
    'expect(mounted()).toBeLessThan(150);',
    'await app.press("id:start");',
    'await app.waitFor("id:file-0");',
    'await app.press("id:toggle");',
    'await app.waitUntil(() => app.texts().filter(text => text.startsWith("file-")).length === 3);',
    'expect(app.shows("id:files-end")).toBe(true);',
  ]);
}, 75_000);

test('a long activity mounts near the viewport and keeps group and tool disclosure after scrolling away', () => {
  run([
    'const steps = () => app.texts().filter(text => text.startsWith("STEP ")).length;',
    'await app.waitFor("id:body-activity-step-0");',
    'await app.press("id:body-activity-step-0");',
    'await app.waitFor("text:STEP 0");',
    'expect(steps()).toBeLessThan(60);',
    'await app.press("id:body-process:step-0:call-0");',
    'await app.waitFor("id:tool-expand-call-0");',
    'await app.press("id:tool-expand-call-0");',
    'await app.waitFor("text:OUTPUT 0");',
    'await app.press("id:end");',
    'await app.waitFor("text:FINAL TEXT");',
    'await app.waitUntil(() => !app.shows("text:OUTPUT 0"));',
    'expect(steps()).toBeLessThan(60);',
    'await app.press("id:start");',
    'await app.waitFor("text:OUTPUT 0");',
    'expect(app.shows("id:tool-expand-call-0")).toBe(true);',
  ]);
}, 75_000);
