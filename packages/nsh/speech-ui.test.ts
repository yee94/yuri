import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';

test('NSH production assistant action stops, dismisses the menu, resumes and restarts', () => {
  const cwd = path.dirname(fileURLToPath(import.meta.url));
  const fixture = mkdtempSync(path.join(cwd, '.nsh/speech-menu-'));
  try {
    const script = path.join(fixture, 'speech-action.test.ts');
    writeFileSync(script, [
      'import { expect, open, test } from "nsh/test";',
      'test("speech action", async () => {',
      `const app = await open(${JSON.stringify(path.join(cwd, 'speech-test-app.tsx'))}, { platform: 'web' });`,
      'await app.waitFor("id:speech-neutral-message");',
      'await app.waitFor("id:history-copy-neutral-message");',
      'await app.press("id:speech-neutral-message");',
      'await app.waitFor("text:loading");',
      'await app.press("id:speech-neutral-message");',
      'await app.waitFor("text:idle");',
      'await app.press("id:speech-neutral-message");',
      'await app.waitFor("text:Resume playback");',
      'await app.keyboard.press("escape");',
      'expect(app.shows("text:Resume playback")).toBe(false);',
      'expect(app.shows("text:idle")).toBe(true);',
      'await app.press("id:speech-neutral-message");',
      'await app.press("text:Resume playback");',
      'await app.waitFor("id:speech-toast");',
      'expect(app.shows("id:speech-error-neutral-message")).toBe(false);',
      'await app.press("id:speech-neutral-message");',
      'await app.press("text:Restart playback");',
      'await app.waitFor("text:loading");',
      'await app.press("id:speech-hide");',
      'await app.waitFor("text:idle");',
      '});',
    ].join('\n'));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', script, '--web-host', 'speech-host.js'], { cwd, encoding: 'utf8', timeout: 45000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
}, 60000);
