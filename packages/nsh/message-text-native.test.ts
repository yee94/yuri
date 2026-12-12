import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('actual native Markdown paints inline chips, keeps code literal and routes the current skill after replacement', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-text-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.waitFor("id:message-reference-skill");',
      'expect(app.texts().join(" ")).toContain("review");',
      'expect(app.texts().join(" ")).toContain("literal [skill:code]");',
      'await app.press("id:message-reference-skill");',
      'await app.waitFor("text:review");',
      'await app.press("id:replace-reference-text");',
      'await app.waitFor("text:build");',
      'await app.press("id:message-reference-skill");',
      'expect(app.texts().filter(text => text === "build").length).toBe(2);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 65_000);

it('native Markdown lays out both table styles at the message width and clips wide columns inside the table', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-text-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'const reply = app.layout("id:reply-table");',
      'const framed = app.layout("id:framed-table");',
      'const wide = app.layout("id:wide-table");',
      'expect(reply.width).toBe(360);',
      'expect(framed.width).toBe(reply.width);',
      'expect(framed.height).toBeGreaterThan(reply.height);',
      'expect(wide.width).toBe(reply.width);',
      'expect(app.layout("text:Left edge").clipped).toBe(false);',
      'expect(app.layout("text:Right edge").clipped).toBe(true);',
      'await app.press("id:table-theme");',
      'await app.waitFor("text:dark");',
      'expect(app.layout("id:wide-table").height).toBe(wide.height);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 65_000);

it('native Markdown prose and inline code follow light/dark switches across subsequent Host appearance snapshots', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-text-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:theme-snapshot-light");',
      'await app.waitFor("text:snap:light");',
      'await app.press("id:theme-sample-mount");',
      'await app.waitFor("text:ThemeSwitchProse");',
      'expect(app.spanStyle("text:ThemeSwitchProse")?.color).toBe("#4f5964ff");',
      'expect(app.spanStyle("text:ThemeSwitchCode")?.color).toBe("#4f5964ff");',
      'expect(app.spanStyle("text:ThemeSwitchLink")?.color).toBe("#2f9bceff");',
      'await app.press("id:table-theme");',
      'await app.waitFor("text:dark");',
      'expect(app.spanStyle("text:ThemeSwitchProse")?.color).toBe("#ffffffff");',
      'expect(app.spanStyle("text:ThemeSwitchCode")?.color).toBe("#ffffffff");',
      'expect(app.spanStyle("text:ThemeSwitchLink")?.color).toBe("#a0a0a0ff");',
      'await app.press("id:theme-snapshot-dark");',
      'await app.waitFor("text:snap:dark");',
      'expect(app.spanStyle("text:ThemeSwitchProse")?.color).toBe("#ffffffff");',
      'expect(app.spanStyle("text:ThemeSwitchCode")?.color).toBe("#ffffffff");',
      'expect(app.spanStyle("text:ThemeSwitchLink")?.color).toBe("#a0a0a0ff");',
      'await app.press("id:table-theme");',
      'await app.waitFor("text:light");',
      'await app.press("id:theme-snapshot-light");',
      'await app.waitFor("text:snap:light");',
      'expect(app.spanStyle("text:ThemeSwitchProse")?.color).toBe("#4f5964ff");',
      'expect(app.spanStyle("text:ThemeSwitchCode")?.color).toBe("#4f5964ff");',
      'expect(app.spanStyle("text:ThemeSwitchLink")?.color).toBe("#2f9bceff");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 65_000);

it.skipIf(!process.env.NSH_MESSAGE_SELECTION_IOS_DEVICE)('UIKit selects message text and exports its Markdown before clearing the selection', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', '--target', 'ios', '--device', process.env.NSH_MESSAGE_SELECTION_IOS_DEVICE!, 'message-text-fixture.tsx'], {
    cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 240_000,
    input: [
      'await app.drag("id:message-selection-body", { x: 2, y: 0 }, { hold: 750 });',
      'await app.waitFor("id:capture-message-quote");',
      'await app.press("id:capture-message-quote");',
      'await app.waitFor("text:**Selectable**");',
      'expect(app.shows("id:capture-message-quote")).toBe(false);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 245_000);
