import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('switches a literal fence to a native report and back without changing the message', () => {
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'openui-fixture.tsx'], {
    cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8', timeout: 60_000,
    input: `
      expect(app.texts().includes("75%")).toBe(false);
      await app.press("id:enable");
      await app.waitFor("id:openui-line");
      expect(app.texts()).toContain("75%");
      expect(app.layout("id:openui-line").width).toBeGreaterThan(200);
      await app.press("样本数量");
      await app.waitFor("text:训练集");
      await app.press("id:enable");
      expect(app.texts().includes("75%")).toBe(false);
      await app.press("id:html");
      expect(app.shows("id:html-preview-toggle")).toBe(false);
      await app.press("id:enable");
      await app.waitFor("id:html-preview-toggle");
      expect(app.shows("id:html-preview-frame")).toBe(false);
      await app.press("id:html-preview-toggle");
      await app.waitFor("id:html-preview-frame");
      await app.press("id:html-preview-toggle");
      expect(app.shows("id:html-preview-frame")).toBe(false);
    `,
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 65_000);
