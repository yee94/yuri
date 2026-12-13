import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
test('binary download updates the ring and percentage without relaying out the preview', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resources-test-app.tsx', '--web-host', 'tests/resources-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: `
      await app.waitFor('text:build.apk');
      await app.press('text:build.apk');
      await app.waitFor('id:resource-preview-unavailable-artwork');
      await app.waitFor('id:resource-preview-unavailable');
      await app.waitFor('id:resource-save');
      expect(app.shows('label:Share')).toBe(false);
      await app.press('id:resource-save');
      await app.waitFor('id:resource-binary-progress');
      const send = percent => app.host.send('resources.progress', { lease: 'apk', percent });
      await send(0);
      const before = app.workCounts();
      for (const percent of [1, 9, 10, 50, 99, 100]) {
        await send(percent);
        expect(app.texts()).toContain(percent + '%');
      }
      expect(app.workCounts().layouts - before.layouts).toBe(0);
      const after = app.workCounts();
      await send(100);
      expect(app.workCounts().ops).toBe(after.ops);
    `,
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('native resources navigate directories and render source and Markdown', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resources-test-app.tsx', '--web-host', 'tests/resources-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("text:sub");',
      'expect(app.shows("text:Project files")).toBe(true);',
      'expect(app.texts()).not.toContain("/fixture/sub");',
      'expect(app.shows("text:1.5 KB")).toBe(true);',
      'await app.press("text:sub");',
      'await app.waitFor("text:note.md");',
      'await app.press("text:note.md");',
      'await app.waitFor("text:Neutral resource fixture");',
      'await app.press("id:resource-preview-refresh");',
      'await app.waitFor("text:Error: Neutral fixture offline; retry available");',
      'expect(app.shows("text:Neutral resource fixture")).toBe(true);',
      'await app.press("id:resource-preview-refresh");',
      'await app.waitFor("text:Neutral resource fixture");',
      'expect(app.texts()).not.toContain("Refresh files");',
      'await app.press("id:session-resource-back");',
      'await app.waitFor("id:resource-parent");',
      'await app.press("id:resource-parent");',
      'await app.waitFor("text:source.ts");',
      'await app.press("text:source.ts");',
       'await app.waitFor("id:resource-source-editor");',
       'await app.waitFor("text:const neutralFixture = 1;");',
       'await app.press("id:session-resource-back");',
       'await app.type("id:resource-search", "source");',
       'await app.waitFor("text:source.ts");',
       'expect(app.shows("text:sub")).toBe(false);',
       'await app.press("text:source.ts");',
       'await app.waitFor("text:const neutralFixture = 1;");',
      'expect(app.texts().join("\\n")).not.toMatch(/Invalid native response|Unexpected resource/);',
       'await app.press("id:open-line-target");',
       'await app.waitFor("id:resource-source-editor");',
       'await app.waitFor("text:641");',
       'expect(app.texts().join("\\n")).toContain("target line");',
     ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
test('contact attachment preview keeps content on refresh failure and exposes a close action after lease expiry', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'resources-test-app.tsx', '--web-host', 'tests/resources-host.js'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:open-contact");',
      'await app.waitFor("text:Contact resource fixture");',
      'await app.press("id:resource-preview-refresh");',
      'await app.waitFor("text:Error: Neutral fixture offline; retry available");',
      'expect(app.shows("text:Contact resource fixture")).toBe(true);',
      'await app.press("id:resource-preview-refresh");',
      'await app.waitFor("text:Contact resource fixture");',
      'await app.press("id:expire-contact");',
      'await app.waitFor("text:This preview has expired. Go back and open the attachment again.");',
      'expect(app.shows("text:Contact resource fixture")).toBe(false);',
      'await app.press("label:Close");',
      'expect(app.shows("text:This preview has expired. Go back and open the attachment again.")).toBe(false);',
      'expect(app.texts().join("\\n")).not.toMatch(/Unexpected contact|Invalid native response/);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
