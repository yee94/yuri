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
  'const identity = headerApp.layout("id:assistant-chat-identity");',
  'const content = headerApp.layout("id:workspace-header-content");',
  'expect(page.y).toBe(0);',
  'expect(Math.abs(avatar.y - top - 8)).toBeLessThan(1);',
  'expect(avatar.height).toBe(56);',
  'expect(Math.abs(avatar.x + avatar.width / 2 - (page.x + page.width / 2))).toBeLessThan(1);',
  ...(target === 'ios' ? [
    'expect(headerApp.count("id:assistant-conversation-header >> id:chat-header-back")).toBe(0);',
  ] : [
    'const back = headerApp.layout("id:chat-header-back");',
    'expect(Math.abs(back.x - page.x - left - 16)).toBeLessThan(1);',
    'expect(Math.abs(back.y + back.height / 2 - avatar.y - avatar.height / 2)).toBeLessThan(1);',
    'expect(identity.x).toBeGreaterThan(back.x + back.width);',
  ]),
  'expect(identity.x + identity.width).toBeLessThan(page.x + page.width - right);',
  'expect(Math.abs(content.y - Math.max(10, top) - 112)).toBeLessThan(1);',
  'expect(content.y).toBeGreaterThan(identity.y + identity.height);',
  ...(screenshot ? [screenshot] : []),
  'const inputHeight = headerApp.layout("id:composer").height;',
  'const draft = "Native single-line input ".repeat(4).trim();',
  'await headerApp.type("id:composer", draft);',
  'expect(headerApp.value("id:composer")).toBe(draft);',
  'expect(headerApp.layout("id:composer").height).toBe(inputHeight);',
  'await headerApp.submit("id:composer");',
  'await headerApp.waitFor(`text:${draft}`);',
  'expect(headerApp.value("id:composer")).toBe("");',
  'await headerApp.press("id:assistant-chat-identity");',
  'await headerApp.waitFor("id:workspace-header-settings");',
  'await headerApp.back();',
  'await headerApp.waitFor("id:assistant-header-avatar");',
  target === 'ios' ? 'await headerApp.drag("id:workspace-header-left-edge", { x: 315, y: 0 });'
    : 'await headerApp.press("id:chat-header-back");',
  'await headerApp.waitFor("id:workspace-open-header");',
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
    const animationFrames = target && process.env.NSH_ASSISTANT_WORKSPACE_ANIMATION_FRAMES;
    const script = 'assistant-workspace.test.ts';
    const entry = JSON.stringify(`./${stage.entry}`);
    await writeFile(path.join(stage.cwd, script), [
        'import { expect, open, test } from "nsh/test";',
        ...(ios ? ['session', 'bot'].map(kind => `test("Attachment flight ${kind}", async () => {
          const app = await open(${entry});
          await app.press("id:workspace-open-${kind}-media");
          const caption = ${JSON.stringify(kind === 'session' ? '123456' : 'Attachment caption')};
          await app.paste("id:composer", { text: caption });
          await app.waitUntil(() => app.texts().some(text => /^Editor focused ${process.env.NSH_ASSISTANT_WORKSPACE_SOFT_KEYBOARD ? '[1-9]\\d{2}' : '\\d+'}$/.test(text)));
          const keyboard = app.texts().find(text => text.startsWith("Editor focused "));
          const editor = app.layout("id:composer");
          const inset = app.layout("id:media-inset").height;
          await app.press("id:send");
          await app.waitFor("id:media-flight-started");
          await app.waitFor("text:flight.pdf");
          await app.wait(450);
          expect(app.texts()).toContain(keyboard);
          expect(app.value("id:composer")).toBe("");
          expect(Math.abs(app.layout("id:composer").y - editor.y)).toBeLessThan(2);
          expect(inset - app.layout("id:media-inset").height).toBeGreaterThan(60);
          expect(app.count("text:flight.pdf")).toBe(1);
          expect(app.texts().some(text => text.startsWith(caption))).toBe(true);
          ${kind === 'session' ? 'expect(app.layout("id:attachment-image").height).toBe(96);' : ''}
        });`) : []),
        ...(ios ? [
          'test("Attachment flight survives same-ID Host echo", async () => {',
          `const app = await open(${entry});`,
          'await app.press("id:workspace-open-session-media");',
          'await app.press("id:media-replace-during-send");',
          'await app.paste("id:composer", { text: "Attachment caption" });',
          'await app.press("id:send");',
          'await app.waitFor("id:media-echo-kept-flight");',
          'await app.waitFor("text:Updated");',
          'expect(app.count("text:Updated")).toBe(1);',
          '});',
        ] : []),
        'test("Bot header", async () => {',
        `const headerApp = await open(${entry}${target ? '' : ', { platform: "macos", width: 844, height: 390, safeArea: { top: 59, left: 53, right: 23, bottom: 21 } }'});`,
        ...checkHeader(target ? screenshot(`assistant-header-${target}${landscape ? '-landscape' : ''}`, 'headerApp') : undefined, target, landscape),
        '});',
        'test("Bot replies appear at full height", async () => {',
        `const app = await open(${entry});`,
        'await app.waitFor("id:workspace-open-tail");',
        'await app.press("id:workspace-open-tail");',
        'await app.waitFor("id:workspace-grow-tail");',
        'await app.press("id:workspace-grow-tail");',
        'await app.waitFor("text:回复正在生成。");',
        'expect(app.layout("id:workspace-tail-reply").height).toBeGreaterThan(10);',
        'await app.press("id:workspace-grow-tail");',
        'await app.waitUntil(() => app.layout("id:workspace-tail-reply")?.height > 80, { timeout: 2500 });',
        'await app.wait(450);',
        'expect(app.texts().join(" ")).toContain("这里是最终正文。");',
        'expect(Number(app.texts().find(text => text.startsWith("Reply height samples ")).split(" ").at(-1))).toBeLessThanOrEqual(2);',
        '});',
        'test("Bot short reply stays above the composer when processing ends", async () => {',
        `const app = await open(${entry});`,
        'await app.press("id:workspace-open-tail");',
        'await app.press("id:workspace-short-tail");',
        'await app.press("id:workspace-grow-tail");',
        'await app.waitFor("text:我在，大白老板。");',
        'await app.press("id:workspace-grow-tail");',
        'await app.wait(750);',
        'expect(app.texts()).toContain("我在，大白老板。");',
        'const body = app.layout("id:body-part-reply:text:0");',
        'const transcript = app.layout("id:workspace-tail-history");',
        'expect(body.height).toBeGreaterThan(10);',
        'expect(body.y + body.height).toBeLessThanOrEqual(transcript.y + transcript.height - 96);',
        '});',
        'test("Session send flight and live status", async () => {',
        `const app = await open(${entry});`,
        'await app.press("id:workspace-open-session-flight");',
        ...(process.env.NSH_ASSISTANT_WORKSPACE_LONG_HISTORY ? ['await app.press("id:session-flight-long");'] : []),
        'const prior = app.layout("id:body-part-prior-user:text:0");',
        'await app.press("id:session-flight-send");',
        'expect(app.value("id:session-flight-composer")).toBe("");',
        'await app.waitFor("id:session-flight-started");',
        'const flightFrame = app.layout("id:session-send-flight >> id:session-user-text-bubble");',
        'await app.waitFor("id:session-send-flight", { state: "gone" });',
        // A text row hands its height to the reply motion once the flight poses, so the lock holds at most one height.
        'expect(Number(app.texts().find(text => text.startsWith("Send layout samples ")).split(" ").at(-1))).toBeLessThanOrEqual(1);',
        // In forward reading order, short conversations stay pinned to the top (prior stays fixed);
        // only when longHistory fills the viewport does a new send lift prior rows upward.
        ...(process.env.NSH_ASSISTANT_WORKSPACE_LONG_HISTORY
          ? ['expect(app.layout("id:body-part-prior-user:text:0").y).toBeLessThan(prior.y);']
          : ['expect(Math.abs(app.layout("id:body-part-prior-user:text:0").y - prior.y)).toBeLessThan(1);']),
        'await app.waitFor("text:正在发送消息");',
        'await app.waitFor("id:body-part-flight-user:text:0");',
        'const bubble = app.layout("id:body-part-flight-user:text:0");',
        'if (flightFrame) expect(Math.abs(flightFrame.width - bubble.width - 24)).toBeLessThan(1);',
        'const status = app.layout("id:session-reply-status");',
        'expect(status.y - bubble.y - bubble.height).toBeGreaterThanOrEqual(0);',
        'expect(status.y - bubble.y - bubble.height).toBeLessThan(30);',
        'await app.press("id:session-flight-first-packet");',
        'await app.waitFor("text:正在撰写");',
        'await app.waitUntil(() => app.layout("id:session-flight-row-flight-reply")?.height > 80);',
        'expect(app.layout("id:session-reply-status").height).toBe(status.height);',
        ...(ios && process.env.NSH_ASSISTANT_WORKSPACE_LONG_HISTORY ? [
          'await app.waitUntil(() => app.texts().some(text => text.startsWith("Reply offsets ")));',
          'const offsets = JSON.parse(app.texts().find(text => text.startsWith("Reply offsets ")).slice(14));',
          'expect(Math.max(...offsets)).toBeGreaterThan(70);',
          'expect(new Set(offsets.filter(value => value > 5)).size).toBeGreaterThan(5);',
          'expect(offsets.at(-1)).toBe(0);',
        ] : []),
        'await app.wait(300);',
        'const liftedBubble = app.layout("id:body-part-flight-user:text:0");',
        ...(process.env.NSH_ASSISTANT_WORKSPACE_LONG_HISTORY
          ? ['expect(liftedBubble.y).toBeLessThan(bubble.y - 45);']
          : ['expect(Math.abs(liftedBubble.y - bubble.y)).toBeLessThan(1);']),
        'expect([liftedBubble.x, liftedBubble.width, liftedBubble.height]).toEqual([bubble.x, bubble.width, bubble.height]);',
        'expect(app.count("id:session-reply-status")).toBe(1);',
        'const orb = app.layout("id:session-reply-orb");',
        'expect([orb.width, orb.height]).toEqual([12, 12]);',
        ...(ios ? [screenshot('session-reply-orb')] : []),
        ...(target ? [
          'const elapsed = () => app.texts().find(text => /^(?:[0-9]+m ?)?[0-9]+s$/.test(text));',
          'await app.waitFor("id:session-reply-status-elapsed");',
          'expect(app.texts()).toContain("正在撰写");',
          'await app.press("id:session-flight-change-status");',
          'await app.waitFor("text:正在读取文件");',
          'await app.waitUntil(() => app.texts().some(text => text.startsWith("Status samples ")));',
          'const { opacity, labels } = JSON.parse(app.texts().find(text => text.startsWith("Status samples ")).slice(15));',
          'expect(labels).toEqual(["正在撰写", "正在读取文件"]);',
          'expect(Math.min(...opacity)).toBeLessThan(12);',
          'expect(new Set(opacity.filter(value => value > 12 && value < 88)).size).toBeGreaterThan(8);',
          'expect(opacity.at(-1)).toBe(100);',
          'const readingOrb = app.layout("id:session-reply-orb");',
          'expect([readingOrb.x, readingOrb.width, readingOrb.height]).toEqual([orb.x, orb.width, orb.height]);',
          screenshot(ios ? 'session-live-status-read' : 'session-live-status-read-android'),
          'const previousElapsed = elapsed(); expect(!!previousElapsed).toBe(true);',
          'await app.waitUntil(() => elapsed() !== previousElapsed);',
          'expect(app.texts()).toContain("正在读取文件");',
          'expect(app.count("id:session-reply-status")).toBe(1);',
          screenshot(ios ? 'session-live-status-held' : 'session-live-status-held-android'),
        ] : []),
        'await app.press("id:session-flight-final");',
        'await app.waitFor("id:session-reply-status", { state: "gone" });',
        'expect(app.count("text:已收到消息")).toBe(1);',
        '});',
        'test("Session uses the same native collapsed bubble before and after landing", async () => {',
        `const app = await open(${entry});`,
        'await app.press("id:workspace-open-session-flight");',
        'await app.press("id:session-flight-collapse-draft");',
        'await app.press("id:session-flight-send");',
        'await app.waitFor("id:session-flight-started");',
        'const bubble = "id:turn-body-flight-user >> id:session-user-text-bubble";',
        'const preview = "id:user-text-viewport-flight-user:text:0", more = "id:user-show-more-flight-user:text:0";',
        'const before = app.layout(bubble), viewport = app.layout(preview), disclosure = app.layout(more);',
        'expect(!!before && !!viewport && !!disclosure).toBe(true);',
        'expect(app.viewStyle(bubble).effectiveOpacity).toBe(1);',
        'expect(before.height).toBeGreaterThan(viewport.height + disclosure.height);',
        'expect(disclosure.y + disclosure.height).toBeLessThanOrEqual(before.y + before.height);',
        'await app.waitFor("id:session-send-flight", { state: "gone" });',
        'const after = app.layout(bubble);',
        'expect([after.width, after.height]).toEqual([before.width, before.height]);',
        'expect(app.layout(more).y + disclosure.height).toBeLessThanOrEqual(after.y + after.height);',
        'await app.press(more);',
        'await app.waitFor("id:user-collapse-flight-user:text:0");',
        'expect(app.layout("id:body-part-flight-user:text:0").height).toBeGreaterThan(viewport.height);',
        '});',
        'test("Session keeps the loading, Markdown and completed footer rhythm", async () => {',
        `const app = await open(${entry});`,
        'await app.press("id:workspace-open-session-flight");',
        'await app.press("id:session-flight-measure-spacing");',
        'await app.press("id:session-flight-send");',
        'await app.waitFor("id:session-send-flight", { state: "gone" });',
        'const pending = "id:turn-header-flight-user", header = "id:turn-header-flight-reply", status = "id:session-reply-status";',
        'const markdown = "id:body-part-flight-reply:text:0", footer = "id:session-flight-footer";',
        'const user = "id:body-part-flight-user:text:0", userActions = "id:session-flight-user-actions-flight-user";',
        'const gap = (first, second) => { const a = app.layout(first); return app.layout(second).y - a.y - a.height; };',
        'const near = (value, expected) => expect(Math.abs(value - expected)).toBeLessThan(1);',
        'await app.waitFor(pending);',
        'near(gap(pending, status), 8);',
        'near(gap(userActions, pending), 28);',
        'const userGap = gap(user, pending);',
        'await app.press("id:session-flight-first-packet");',
        'await app.waitFor(markdown); await app.wait(630);',
        'near(gap(header, markdown), 12);',
        'near(gap(userActions, header), 28);',
        'near(gap(user, header), userGap);',
        'near(gap(markdown, status), 6);',
        'const tool = "id:tool-expand-spacing-tool";',
        'const leadTool = "id:tool-expand-spacing-lead-tool";',
        'await app.press("id:session-flight-tool-first"); await app.waitFor(leadTool); await app.wait(630);',
        'near(gap(header, leadTool), 10);',
        'await app.press("id:session-flight-tool-first"); await app.waitFor(markdown); await app.wait(630);',
        'await app.press("id:session-flight-tool"); await app.waitFor(tool); await app.wait(630);',
        'near(app.layout(tool).height, 24); near(gap(tool, status), 6);',
        'await app.press("id:session-flight-tool"); await app.wait(630);',
        'near(app.layout(tool).height, 24); near(gap(tool, status), 6);',
        'await app.press("id:session-flight-grow-reply");',
        'const last = "id:body-part-flight-reply:spacing-text";',
        'await app.waitFor(last); await app.wait(630);',
        'near(gap(tool, last), 8);',
        'near(gap(last, status), 6);',
        'await app.press("id:session-flight-tool"); await app.waitFor(tool, { state: "gone" }); await app.wait(630);',
        'near(gap(last, status), 6);',
        'const live = app.layout(last);',
        'await app.press("id:session-flight-final");',
        'await app.waitFor(footer); await app.waitFor(status, { state: "gone" }); await app.wait(630);',
        'near(gap(last, footer), 6);',
        'const settled = app.layout(last);',
        'expect(Math.abs(settled.y - live.y)).toBeLessThanOrEqual(1); near(settled.height, live.height);',
        '});',
        ...(ios ? [
          'test("Session reply overlaps send flight", async () => {',
          `const app = await open(${entry});`,
          'await app.press("id:workspace-open-session-flight");',
          'await app.press("id:session-flight-long");',
          'await app.press("id:session-flight-reply-during-send");',
          'await app.press("id:session-flight-send");',
          'await app.waitFor("id:session-flight-started");',
          'await app.waitUntil(() => app.texts().some(text => text.startsWith("Reply offsets ")));',
          'const offsets = JSON.parse(app.texts().find(text => text.startsWith("Reply offsets ")).slice(14));',
          'expect(new Set(offsets.filter(value => value > 5)).size).toBeGreaterThan(5);',
          'expect(offsets.at(-1)).toBe(0);',
          'await app.waitFor("id:session-send-flight", { state: "gone" });',
          'expect(app.count("id:body-part-flight-user:text:0")).toBe(1);',
          'expect(app.count("id:session-reply-status")).toBe(1);',
          '});',
        ] : []),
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
        'expect(app.texts()).toContain("00:05");',
        'expect(app.texts()).toContain("16:28");',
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
        ...(animationFrames ? [
          `for (let i = 0; i < 20; i++) await app.screenshot(${JSON.stringify(animationFrames)} + "/" + i + ".png");`,
        ] : []),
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
      ...(landscape ? ['--filter', 'Bot header'] : process.env.NSH_ASSISTANT_WORKSPACE_FILTER ? ['--filter', process.env.NSH_ASSISTANT_WORKSPACE_FILTER] : []),
    ], {
      cwd: stage.cwd, encoding: 'utf8', timeout: 120_000,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    if (process.env.NSH_ASSISTANT_WORKSPACE_FILTER) process.stdout.write(result.stdout);
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { await rm(parent, { recursive: true, force: true }); }
}, 135_000);
