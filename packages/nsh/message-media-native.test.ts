import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const chatLinkDevices = [
  { target: 'ios', device: process.env.NSH_MESSAGE_MEDIA_DEVICE },
  { target: 'android', device: process.env.NSH_MESSAGE_MEDIA_ANDROID_DEVICE },
];
for (const { target, device } of chatLinkDevices) {
  it.skipIf(!device).each([
    { link: 'Open project source', expected: 'Expected source line', content: 'resource-source-editor', close: 'session-resource-close' },
    { link: 'Open worktree source', expected: 'Expected worktree line', content: 'resource-source-editor', close: 'session-resource-close' },
    { link: 'Open temporary screenshot', expected: null, content: 'image-preview-image', close: 'image-preview-close' },
  ])(`${target} opens a file link in the production chat ($link)`, ({ link, expected, content, close }) => {
    const directory = path.dirname(fileURLToPath(import.meta.url));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'tests/message-link-chat-fixture.tsx', '--release', '--target', target, '--device', device!], {
      cwd: directory, encoding: 'utf8', timeout: 60_000,
      input: [
        'await app.waitFor("text:Native conversation");',
        'await app.press("text:Native conversation");',
        `const selector = ${JSON.stringify(`text:${link} >> nth=0`)};`,
        'await app.waitFor(selector);',
        'const surface = app.layout("id:fixture-chat-surface"), link = app.layout(selector);',
        'await app.press("id:fixture-chat-surface", { position: { x: link.x - surface.x + 15, y: link.y - surface.y + link.height / 2 } });',
        `await app.waitFor(${JSON.stringify(`id:${content}`)});`,
        ...(expected ? [`expect(app.texts()).toContain(${JSON.stringify(expected)});`] : ['expect(app.shows("id:session-resource-sheet")).toBe(false);']),
        `await app.press(${JSON.stringify(`id:${close}`)});`,
        `await app.waitFor(${JSON.stringify(`id:${close}`)}, { state: "gone" });`,
      ].join('\n'),
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }, 70_000);
}

it.each([
  { mode: 'media-read-image', name: 'embedded', fills: 0 },
  { mode: 'media-read-image-remote', name: 'remote slim history', fills: 1 },
  { mode: 'media-read-image-path', name: 'path-only', fills: 0 },
])('opens images from Read rows outside the session directory ($name)', ({ mode, fills }) => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const target = process.env.NSH_READ_IMAGE_TARGET;
  const device = target ? process.env.NSH_READ_IMAGE_DEVICE : undefined;
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx', ...(target ? ['--target', target] : []), ...(device ? ['--device', device] : [])], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    input: [
      `await app.press(${JSON.stringify(`id:${mode}`)});`,
      'await app.press("id:body-process:tool-image-reply:read-screenshot");',
      'await app.press("id:tool-expand-read-screenshot");',
      'await app.waitFor("id:image-preview-image");',
      'expect(app.shows("id:session-resource-sheet")).toBe(false);',
      'await app.press("id:image-preview-close");',
      'await app.waitFor("id:image-preview-close", { state: "gone" });',
      ...(mode === 'media-read-image-path' ? [
        'await app.waitUntil(() => app.texts().some(text => /^image-leases:0\\/[1-9]\\d*$/.test(text)));',
      ] : ['expect(app.texts()).toContain("image-leases:0/0");']),
      `expect(app.texts()).toContain("fills:${fills}");`,
      'expect(app.texts()).toContain("opened:");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 70_000);

it('renders slim attachments and Bot Markdown media through the production message and preview components', () => {
  const target = process.env.NSH_MESSAGE_MEDIA_TARGET;
  const device = target ? process.env.NSH_MESSAGE_MEDIA_DEVICE : undefined;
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
      // The fixture's native density scales the 12pt and 6pt padding before layout rounding.
      'expect(Math.abs(a.x - bubble.x - 12)).toBeLessThanOrEqual(1); expect(Math.abs(bubble.y + bubble.height - a.y - a.height - 6)).toBeLessThanOrEqual(1);',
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

it('renders a remote assistant HTML image through the peer resource reader instead of displaying markup', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx'], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:media-remote-html");',
      'await app.waitFor("text:实际运行效果");',
      'expect(app.texts().join(" ")).not.toContain("<img");',
      'await app.waitFor("id:attachment-image");',
      'await app.waitFor("text:remote-reads:1");',
      'await app.press("id:media-stream-toggle");',
      'await app.waitFor("text:Streaming");',
      'expect(app.texts().join(" ")).not.toContain("<img");',
      'await app.waitFor("id:attachment-image");',
      'await app.press("id:media-stream-toggle");',
      'await app.waitFor("text:Settled");',
      'await app.press("id:attachment-image");',
      'await app.waitFor("id:image-preview-image");',
      'expect(app.texts()).toContain("remote-calls:0");',
    ].join('\n'),
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 70_000);

it('renders remote body and task media with a live synthetic Hub scope and zero local bridge calls', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx'], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:media-remote");',
      'await app.waitFor("text:remote-reads:3");',
      'expect(app.shows("id:attachment-file-open")).toBe(false);',
      'expect(app.shows("id:attachment-image")).toBe(true);',
      'expect(app.shows("text:Local card mounted")).toBe(false);',
      'expect(app.shows("id:message-reference-skill")).toBe(true);',
      'expect(app.texts()).toContain("opened:");',
      'await app.press("id:media-remote-tool");',
      'await app.waitFor("id:tool-session-child");',
      'await app.press("id:tool-session-child");',
      'await app.waitFor("text:opened:child");',
      'await app.press("id:tool-details-task");',
      'await app.waitFor("text:Remote task output");',
      'await app.waitFor("text:remote-reads:4");',
      'expect(app.texts()).toContain("opened:child");',
      'expect(app.texts()).toContain("remote-calls:0");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

it('keeps the image frame during pending, retry and successful decode', () => {
  const target = process.env.NSH_IMAGE_LOADING_TARGET;
  const device = target ? process.env.NSH_IMAGE_LOADING_DEVICE : undefined;
  const screenshotDir = process.env.NSH_IMAGE_LOADING_SCREENSHOTS;
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const screenshot = (name: string) => target && screenshotDir
    ? `await app.screenshot(${JSON.stringify(path.join(screenshotDir, `${target}-${name}.png`))});` : '';
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx', '--release', ...(target ? ['--target', target] : []), ...(device ? ['--device', device] : [])], {
    cwd: directory, encoding: 'utf8', timeout: 80_000,
    input: [
      'await app.press("id:media-hold-image");',
      'const image = "id:attachment-image >> nth=0";',
      'const placeholder = image + " >> id:image-loading-placeholder";',
      'await app.waitFor("text:file-reads:1");',
      'await app.waitFor(placeholder);',
      'const frame = app.layout(image);',
      'expect(frame.height).toBe(160);',
      ...(target && screenshotDir ? ['await app.wait(400);', screenshot('pending'), 'await app.wait(700);', screenshot('drift')] : []),
      'await app.press("id:media-fail-image");',
      'await app.waitFor(placeholder, { state: "gone" });',
      'await app.press("id:attachment-preview-retry");',
      'await app.waitFor("text:file-reads:2");',
      'await app.waitFor(placeholder);',
      'await app.press("id:media-complete-image");',
      // The headless NSH host lays out Image but does not perform native bitmap decode.
      ...(target ? ['await app.waitFor(placeholder, { state: "gone" });'] : []),
      // The 120x80 fixture picture narrows the frame at the same height.
      'expect(app.layout(image).height).toBe(frame.height);',
      'expect(app.layout(image).width).toBe(240);',
      screenshot('loaded'),
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 90_000);

it.skipIf(!process.env.NSH_MESSAGE_MEDIA_DEVICE)('UIKit opens source, media and photo previews from Markdown chat links', () => {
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
      'await app.waitFor("id:resource-source-editor");',
      'await app.waitFor("text:641");',
      'expect(app.texts().join(" ").replace(/\\s+/g, " ")).toContain("Focused source line");',
      'await app.press("id:session-resource-close");',
      'await app.waitFor("id:session-resource-close", { state: "gone" });',
      'await tapLink("Open MP4");',
      'await app.waitFor("text:presented:fixture:/work/clip.mp4");',
      'expect(app.shows("id:session-resource-sheet")).toBe(false);',
      'await tapLink("Open MP3");',
      'await app.waitFor("text:presented:fixture:/work/song.mp3");',
      'expect(app.shows("id:session-resource-sheet")).toBe(false);',
      'await tapLink("Open photo");',
      'await app.waitFor("id:image-preview-close");',
      'expect(app.shows("id:session-resource-sheet")).toBe(false);',
      'await app.press("id:image-preview-close");',
      'await app.waitFor("id:image-preview-close", { state: "gone" });',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 70_000);

it.skipIf(!process.env.NSH_MESSAGE_MEDIA_DEVICE)('UIKit opens media links inside a Markdown file relative to the file or at their HTTPS URL', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx', '--target', 'ios', '--device', process.env.NSH_MESSAGE_MEDIA_DEVICE!], {
    cwd: directory, encoding: 'utf8', timeout: 60_000,
    input: [
      'await app.press("id:media-markdown-file");',
      'const tapLink = async text => {',
      '  await app.waitFor("text:" + text);',
      '  const surface = app.layout("id:media-markdown-surface"), link = app.layout("text:" + text + " >> nth=0");',
      '  await app.press("id:media-markdown-surface", { position: { x: link.x - surface.x + 18, y: link.y - surface.y + link.height / 2 } });',
      '};',
      'await tapLink("Relative MP4");',
      'await app.waitFor("text:presented:fixture:/work/docs/clip.mp4");',
      'await tapLink("HTTPS MP3");',
      'await app.waitFor("text:presented:fixture:https-mp3");',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 70_000);

it('bounds broken inline Markdown images inside a user bubble to the bubble content width instead of window width', () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'message-media-fixture.tsx', '--release'], {
    cwd: directory, encoding: 'utf8', timeout: 80_000,
    input: [
      'await app.press("id:media-broken-inline");',
      'await app.waitFor("id:media-broken-inline-col >> id:attachment-preview-retry");',
      'const img = app.layout("id:media-broken-inline-col >> id:attachment-image");',
      'const art = app.layout("id:media-broken-inline-col >> id:attachment-preview-artwork");',
      'const retry = app.layout("id:media-broken-inline-col >> id:attachment-preview-retry");',
      // Bubble max width for a 260pt column is (260 - 24) * 0.85 = 200.6pt; inner max width is 176pt.
      'expect(img.width).toBeLessThanOrEqual(176);',
      'expect(img.height).toBe(160);',
      'expect(img.clipped).toBe(false);',
      'expect(art.clipped).toBe(false);',
      'expect(art.y + art.height).toBeLessThan(retry.y);',
      'expect(Math.abs(art.x + art.width / 2 - img.x - img.width / 2)).toBeLessThan(1);',
      'expect(Math.abs(retry.x + retry.width / 2 - img.x - img.width / 2)).toBeLessThan(1);',
      'expect(retry.width).toBeLessThanOrEqual(img.width);',
      'expect(retry.clipped).toBe(false);',
    ].join('\n'),
  });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 90_000);
