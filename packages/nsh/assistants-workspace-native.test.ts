import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { stageNativeApplication } from './scripts/stage-native-application.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));

const checkHeader = (screenshot: string | undefined, target: string | undefined, landscape: boolean) => [
  'await headerApp.waitFor("id:workspace-open-header");',
  'await headerApp.press("id:workspace-open-header");',
  'await headerApp.waitFor("id:assistant-header-avatar");',
  'await headerApp.waitUntil(() => headerApp.texts().some(text => text.startsWith("Insets ") && text !== "Insets 0/0/0"));',
  'const [top, left, right] = headerApp.texts().find(text => text.startsWith("Insets ")).slice(7).split("/").map(Number);',
  ...(!target ? ['expect([top, left, right]).toEqual([59, 53, 23]);'] : []),
  'const page = headerApp.layout("id:workspace-header-page");',
  ...(landscape ? ['expect(page.width).toBeGreaterThan(page.height);'] : []),
  'const avatar = headerApp.layout("id:assistant-header-avatar");',
  'const back = headerApp.layout("id:chat-header-back");',
  'const identity = headerApp.layout("id:assistant-chat-identity");',
  'const content = headerApp.layout("id:workspace-header-content");',
  'expect(page.y).toBe(0);',
  'expect(Math.abs(avatar.y - top - 8)).toBeLessThan(1);',
  'expect(avatar.height).toBe(56);',
  'expect(Math.abs(avatar.x + avatar.width / 2 - (page.x + page.width / 2))).toBeLessThan(1);',
  'expect(Math.abs(back.y + back.height / 2 - (avatar.y + avatar.height / 2))).toBeLessThan(1);',
  'expect(Math.abs(back.x - page.x - left - 16)).toBeLessThan(1);',
  'expect(identity.x).toBeGreaterThan(back.x + back.width);',
  'expect(identity.x + identity.width).toBeLessThan(page.x + page.width - right);',
  'expect(content.y).toBeGreaterThan(identity.y + identity.height);',
  ...(screenshot ? [screenshot] : []),
  'await headerApp.press("id:assistant-chat-identity");',
  'await headerApp.waitFor("id:workspace-header-settings");',
  'await headerApp.back();',
  'await headerApp.waitFor("id:assistant-header-avatar");',
  'await headerApp.press("id:chat-header-back");',
  'await headerApp.waitFor("id:workspace-open-header");',
  ...(target === 'ios' || target === 'android' ? [
    'await headerApp.press("id:workspace-open-header");',
    'await headerApp.waitFor("id:assistant-header-avatar");',
    target === 'ios' ? 'await headerApp.drag("id:workspace-header-left-edge", { x: 315, y: 0 });' : 'await headerApp.back();',
    'await headerApp.waitFor("id:workspace-open-header");',
  ] : []),
];

it('renders the Bot header and conversation using production components', async () => {
  const ios = process.env.NSH_ASSISTANT_WORKSPACE_IOS === '1';
  const target = ios ? 'ios' : process.env.NSH_ASSISTANT_WORKSPACE_TARGET;
  const landscape = process.env.NSH_ASSISTANT_WORKSPACE_LANDSCAPE === '1';
  const parent = await mkdtemp(path.join(directory, '.nsh/assistant-workspace-'));
  try {
    const stage = await stageNativeApplication({ root: path.join(parent, 'source'), entry: 'packages/nsh/assistants-workspace-fixture.tsx' });
    const screenshot = (name: string, app = 'app') => `await ${app}.screenshot(${JSON.stringify(path.join(directory, '.nsh', name + '.png'))});`;
    const device = process.env.NSH_ASSISTANT_WORKSPACE_DEVICE;
    const script = 'assistant-workspace.test.ts';
    const entry = JSON.stringify(`./${stage.entry}`);
    await writeFile(path.join(stage.cwd, script), [
        'import { expect, open, test } from "nsh/test";',
        'test("Bot header", async () => {',
        `const headerApp = await open(${entry}${target ? '' : ', { width: 844, height: 390, safeArea: { top: 59, left: 53, right: 23, bottom: 21 } }'});`,
        ...checkHeader(target ? screenshot(`assistant-header-${target}${landscape ? '-landscape' : ''}`, 'headerApp') : undefined, target, landscape),
        '});',
        'test("Bot conversation", async () => {',
        `const app = await open(${entry});`,
        'await app.waitFor("text:Magpie 助理");',
        'expect(app.shows("id:assistant-wallpaper")).toBe(true);',
        ...(ios ? [screenshot('assistant-catalog-light')] : []),
        'await app.press("id:assistant-open-artwork-fixture");',
        'await app.waitFor("id:body-part-question:text:0");',
        'expect(app.texts().some(text => text.startsWith("帮我整理一下今天的进展。"))).toBe(true);',
        'await app.waitFor("id:assistant-reply-origin-answer:text:1");',
        'await app.waitFor("id:assistant-contact-queued");',
        'expect(app.texts().filter(text => text === "排队中").length).toBe(1);',
        'expect(app.texts()).not.toContain("Internal trace");',
        'expect(app.texts()).not.toContain("yuri.settle.completed");',
        'expect(app.shows("id:body-activity-answer")).toBe(false);',
        'await app.waitFor("id:assistant-bubble-time");',
        'expect(app.texts().join(" ")).toContain("验证手机上的布局和交互。");',
        ...(ios ? [screenshot('assistant-conversation-light')] : []),
        'await app.press("id:workspace-replace");',
        'await app.waitFor("text:内容已更新，原文保留。");',
        'expect(app.shows("id:assistant-reply-origin-answer:text:1")).toBe(true);',
        'await app.press("id:workspace-settle");',
        'await app.waitFor("id:assistant-contact-queued", {state:"gone"});',
        'await app.press("id:workspace-theme");',
        'expect(app.texts().join(" ")).toContain("核心功能已完成。");',
        ...(ios ? [screenshot('assistant-conversation-dark')] : []),
        'await app.press("id:workspace-send");',
        'expect(app.value("id:workspace-draft")).toBe("");',
        'await app.waitFor("id:workspace-flight-started");',
        'await app.waitFor("id:assistant-send-flight", { state: "gone" });',
        'await app.waitFor("id:body-part-sent:text:0");',
        'await app.press("id:assistant-chat-identity");',
        'await app.waitFor("text:Settings opened");',
        'await app.waitFor("id:assistant-contact-card-session");',
        'await app.waitFor("text:review-branch");',
        'expect(app.texts()).toContain("+2");',
        'await app.scroll("id:workspace-card-scroll", 150);',
        'await app.waitFor("text:magpie/solver");',
        'await app.scroll("id:workspace-card-scroll", 220);',
        'await app.waitFor("text:09:30");',
        ...(ios ? [screenshot('assistant-contact-cards')] : []),
        '});',
      ].join('\n'));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', script,
      ...(target ? ['--target', target, ...(device ? ['--device', device] : [])] : []),
      ...(landscape ? ['--filter', 'Bot header'] : []),
    ], {
      cwd: stage.cwd, encoding: 'utf8', timeout: 120_000,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { await rm(parent, { recursive: true, force: true }); }
}, 135_000);
