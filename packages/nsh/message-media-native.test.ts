import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('renders slim attachments and Bot Markdown media through the production message and preview components', () => {
  const target = process.env.NSH_MESSAGE_MEDIA_TARGET;
  const device = process.env.NSH_MESSAGE_MEDIA_DEVICE;
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const screenshot = (name: string) => target ? ['await app.wait(500);', `await app.screenshot(${JSON.stringify(path.join(directory, '.nsh', `message-media-${target}-${name}.png`))});`] : [];
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx', ...(target ? ['--target', target] : []), ...(device ? ['--device', device] : [])], {
    cwd: directory, encoding: 'utf8', timeout: target ? 110_000 : 60_000,
    input: [
      'await app.waitFor("text:reads:1");',
      'await app.press("id:media-dark");',
      'const firstImage = "id:user-attachment-grid >> id:attachment-image >> nth=0";',
      'const secondImage = "id:user-attachment-grid >> id:attachment-image >> nth=1";',
      'await app.waitFor(secondImage);',
      'expect(app.accessibility("id:message-reference-image >> nth=1").name).toBe("sample.png");',
      'const a = app.layout(firstImage), b = app.layout(secondImage), bubble = app.layout("id:user-attachments-bubble");',
      'expect(a.width).toBe(96); expect(a.height).toBe(96);',
      'expect(b.x - a.x).toBe(104); expect(a.y).toBe(b.y);',
      'expect(a.x - bubble.x).toBe(12); expect(bubble.y + bubble.height - a.y - a.height).toBe(6);',
      ...screenshot('message'),
      'await app.press("id:message-reference-skill");',
      'await app.waitFor("text:opened:review");',
      'await app.press("id:attachment-file-open");',
      'await app.waitFor("text:opened:notes.txt");',
      'await app.press(firstImage);',
      'await app.waitFor("id:image-preview-close");',
      'expect(app.texts()).toContain("1 / 2");',
      'await app.drag("id:image-preview-pager", { x: -190 });',
      'await app.waitFor("text:2 / 2");',
      ...screenshot('fullscreen'),
      'await app.press("id:image-preview-close");',
      'await app.waitUntil(() => !app.shows("id:image-preview-close"));',
      'await app.press("id:media-renew");',
      'await app.waitFor("text:authority:renewed-authority");',
      'await app.press(secondImage);',
      'await app.waitFor("id:image-preview-close");',
      'expect(app.texts()).toContain("2 / 2");',
      'await app.press("id:image-preview-close");',
      'await app.waitUntil(() => !app.shows("id:image-preview-close"));',
      'expect(app.texts()).toContain("reads:1");',
      'await app.press("id:media-images-only");',
      'const lastImage = "id:user-attachment-grid >> id:attachment-image >> nth=3";',
      'await app.waitFor(lastImage);',
      'const wrapped = app.layout(lastImage), start = app.layout(firstImage);',
      'expect(wrapped.y - start.y).toBe(104);',
      'await app.press("id:media-contact");',
      'await app.waitFor("text:file-reads:1");',
      'await app.waitFor("id:attachment-image");',
      'await app.waitFor("id:message-mermaid");',
      'await app.waitFor("text:invalid diagram");',
      ...screenshot('contact'),
      'await app.press("id:attachment-image >> nth=0");',
      'await app.waitFor("text:1 / 2");',
      'await app.waitFor("id:raster-preview-thumbnail");',
      'await app.drag("id:image-preview-pager", { x: -190 });',
      'await app.waitFor("text:2 / 2");',
      'await app.press("id:image-preview-close");',
      'await app.waitFor("id:image-preview-close", { state: "gone" });',
      'await app.press("id:message-mermaid");',
      'await app.waitFor("id:image-preview-close");',
      ...screenshot('mermaid'),
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 120_000);

it('renders remote body and task media with a live synthetic Hub scope and zero local bridge calls', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx'], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:media-remote");',
      'await app.waitFor("text:remote-markdown-file");',
      'await app.waitFor("text:remote-attachment.png");',
      'expect(app.shows("id:attachment-image")).toBe(true);',
      'expect(app.shows("text:Local card mounted")).toBe(false);',
      'await app.press("id:message-reference-skill");',
      'expect(app.texts()).toContain("opened:");',
      'await app.press("id:media-remote-tool");',
      'await app.waitFor("id:tool-session-child");',
      'await app.press("id:tool-session-child");',
      'await app.waitFor("text:Remote task output");',
      'await app.waitFor("text:remote-task-file");',
      'expect(app.texts()).toContain("opened:");',
      'expect(app.texts()).toContain("remote-calls:0");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

it.skipIf(!process.env.NSH_MESSAGE_MEDIA_DEVICE)('UIKit opens a Markdown source link at its line and a Bot photo link in the native preview', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx', '--target', 'ios', '--device', process.env.NSH_MESSAGE_MEDIA_DEVICE!], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:media-dark");',
      'await app.press("id:media-links");',
      'const surface = app.layout("id:media-link-surface");',
      'const tapLink = async text => {',
      '  const link = app.layout("text:" + text + " >> nth=0");',
      '  await app.press("id:media-link-surface", { position: { x: link.x - surface.x + 18, y: link.y - surface.y + link.height / 2 } });',
      '};',
      'await tapLink("Open source");',
      'await app.waitFor("id:resource-line-2");',
      'expect(app.texts()).toContain("Focused source line");',
      'await app.press("id:session-resource-close");',
      'await app.waitFor("id:session-resource-close", { state: "gone" });',
      'await tapLink("Open photo");',
      'await app.waitFor("text:my image.png");',
      'await app.waitFor("id:resource-raster-thumbnail");',
      'await app.press("id:resource-raster-thumbnail");',
      'await app.waitFor("id:image-preview-close");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 70_000);
