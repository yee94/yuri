import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { stageNativeApplication } from './scripts/stage-native-application.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
it('keeps the native responder through a slide and releases only the selected intent', async () => {
  const root = await mkdtemp(path.join(directory, '.nsh/chat-voice-'));
  try {
    const stage = await stageNativeApplication({ root: path.join(root, 'source'), entry: 'packages/nsh/tests/chat-hold-to-talk/App.tsx' });
    const ios = process.env.NSH_CHAT_VOICE_IOS_DEVICE;
    const drag = (x: number, captureState: string) => [
      `await app.dragAndHold("id:fixture-voice-hold", { x: ${x}, y: ${x ? -130 : 0} }, { hold: 350 });`,
      'await app.waitFor("id:voice-hold-overlay");',
      'await app.waitFor("text:先总结今天的改动");',
      'expect(app.shows("id:fixture-chat-header")).toBe(false);',
      capture(captureState),
      'await app.drop();',
    ];
    const script = 'hold.test.ts';
    const capture = (state: string) => process.env.NSH_CHAT_VOICE_SCREENSHOTS
      ? `await app.screenshot(${JSON.stringify(path.join(process.env.NSH_CHAT_VOICE_SCREENSHOTS, `nsh-voice-${state}.png`))});` : '';
    await writeFile(path.join(stage.cwd, script), [
      'import { expect, open, test } from "nsh/test";',
      'test("native hold to talk", async () => {',
      `const app = await open(${JSON.stringify(`./${stage.entry}`)});`,
      'await app.waitFor("id:fixture-voice-hold");',
      'await app.waitFor("id:fixture-chat-header");',
      capture('idle'),
      'await app.drag("id:fixture-voice-hold", { x: 0, y: 0 }, { hold: 80 });',
      'await app.waitFor("text:focus:1 cancel:0 impact:");',
      ...drag(-95, 'cancel'),
      'await app.waitFor("text:focus:1 cancel:1 impact:medium");',
      'expect(app.shows("id:voice-hold-overlay")).toBe(false);',
      'await app.waitFor("id:fixture-chat-header");',
      ...drag(95, 'edit'),
      'await app.waitFor("text:edit: 先总结今天的改动。");',
      ...drag(0, 'center'),
      'await app.waitFor("text:send: 先总结今天的改动。");',
      'await app.press("id:fixture-voice-mic");',
      'await app.waitFor("id:voice-inline-bar");',
      'await app.waitFor("id:voice-inline-waveform");',
      'await app.waitFor("id:voice-inline-transcript");',
      'const liveBar = app.layout("id:voice-inline-bar"), liveCaption = app.layout("id:voice-inline-transcript");',
      'expect(liveCaption.y + liveCaption.height < liveBar.y).toBe(true);',
      'expect(app.layout("id:voice-inline-cancel").x < app.layout("id:voice-inline-waveform").x).toBe(true);',
      'expect(app.layout("id:voice-inline-duration").x < app.layout("id:voice-inline-finish").x).toBe(true);',
      capture('inline'),
      'expect(app.shows("id:voice-hold-overlay")).toBe(false);',
      'expect(app.shows("id:fixture-chat-header")).toBe(true);',
      'await app.drag("id:fixture-voice-history", { x: 0, y: -180 });',
      'await app.waitFor("text:Recording after scroll");',
      'await app.drag("id:fixture-voice-history", { x: 0, y: 230 });',
      'await app.waitFor("text:Recording after scroll", { state: "gone" });',
      'await app.waitFor("id:voice-inline-transcript");',
      'await app.press("id:voice-inline-finish");',
      'await app.waitFor("id:voice-inline-bar", { state: "gone" });',
      'await app.waitFor("text:send: 先总结今天的改动。");',
      '});',
    ].join('\n'));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', script, ...(ios ? ['--target', 'ios', '--device', ios] : [])],
      { cwd: stage.cwd, encoding: 'utf8', timeout: 85000, maxBuffer: 8 * 1024 * 1024 });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`.slice(-8500)).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 95000);

async function runProductionVoiceTest(steps: string[]) {
  const root = await mkdtemp(path.join(directory, '.nsh/chat-voice-chat-'));
  try {
    const fixture = path.join(root, 'host.js');
    const built = spawnSync('bun', ['build', 'tests/chat-hold-to-talk/host.js', '--target=browser', '--outfile', fixture], { cwd: directory, encoding: 'utf8' });
    expect(built.status, built.stderr).toBe(0);
    const script = path.join(root, 'production.test.ts');
    await writeFile(script, [
      'import { expect, open, test } from "nsh/test";',
      'test("native voice send", async () => {',
      `const app = await open(${JSON.stringify(path.join(directory, 'App.tsx'))}, { platform: "android" });`,
      ...steps,
      '});',
    ].join('\n'));
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', script, '--web-host', fixture], { cwd: directory, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`.slice(-8500)).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
}

it('recognizes speech from the production new-session composer', async () => {
  await runProductionVoiceTest([
    'await app.waitFor("text:Native conversation");',
    'await app.press("id:projects-open-menu");',
    'await app.press("id:projects-option-chat");',
    'await app.waitFor("id:new-session-composer");',
    'await app.waitFor("label:Message, hold to talk");',
    'await app.waitFor("id:new-session-voice-hold");',
    'await app.dragAndHold("id:new-session-voice-hold", { x: -95, y: -130 }, { hold: 350 });',
    'await app.waitFor("id:voice-hold-overlay");',
    'await app.waitFor("text:先总结");',
    'await app.drop();',
    'await app.waitFor("id:voice-hold-overlay", { state: "gone" });',
    'expect(app.value("id:new-session-composer")).toBe("");',
    'await app.dragAndHold("id:new-session-voice-hold", { x: 95, y: -130 }, { hold: 350 });',
    'await app.waitFor("text:先总结");',
    'await app.drop();',
    'await app.waitUntil(() => app.value("id:new-session-composer") === "先总结今天的改动。");',
    'expect(app.shows("id:new-session-voice-hold")).toBe(false);',
    'await app.clear("id:new-session-composer");',
    'await app.waitFor("id:send-dictation");',
    'const idleMic = app.layout("id:send-dictation");',
    'expect(app.shows("id:composer-dictation")).toBe(false);',
    'expect(app.shows("id:send")).toBe(false);',
    'await app.press("id:send-dictation");',
    'await app.waitFor("id:voice-inline-bar");',
    'await app.waitFor("text:先总结");',
    'expect(app.shows("id:voice-hold-overlay")).toBe(false);',
    'await app.press("id:voice-inline-edit");',
    'await app.waitUntil(() => app.value("id:new-session-composer") === "先总结今天的改动。");',
    'await app.waitFor("id:send-arrow");',
    'expect(app.layout("id:send")).toEqual(idleMic);',
    'expect(app.shows("id:composer-dictation")).toBe(true);',
    'expect(app.layout("id:composer-dictation").x > app.layout("id:new-session-attach").x).toBe(true);',
    'expect(app.layout("id:composer-dictation").x < app.layout("id:send").x).toBe(true);',
    'await app.clear("id:new-session-composer");',
    'await app.dragAndHold("id:new-session-voice-hold", { x: 0, y: 0 }, { hold: 350 });',
    'await app.waitFor("text:先总结");',
    'await app.drop();',
    'await app.waitFor("text:First voice prompt accepted", { timeout: 10000 });',
  ]);
}, 70000);

it('connects the session and assistant composers to their existing send endpoints', async () => {
  await runProductionVoiceTest([
      'await app.waitFor("text:Native conversation");',
      'await app.press("text:Native conversation");',
      'await app.waitFor("id:compact-voice-hold");',
      'expect(app.shows("text:Message, hold to talk")).toBe(true);',
      'const previewSurface = app.layout("id:compact-preview-surface"), attach = app.layout("id:compact-attach"), dictation = app.layout("id:compact-dictation");',
      'expect(app.shows("id:compact-dictation-disc")).toBe(true);',
      'expect(app.shows("id:compact-attach-surface")).toBe(false);',
      'expect(app.shows("id:compact-action-surface")).toBe(false);',
      'expect(attach.x >= previewSurface.x && dictation.x + dictation.width <= previewSurface.x + previewSurface.width).toBe(true);',
      'expect(app.shows("id:compact-send")).toBe(false);',
      'await app.press("id:compact-dictation");',
      'await app.waitFor("id:voice-inline-bar");',
      'await app.waitFor("text:先总结");',
      'expect(Math.abs(app.layout("id:voice-inline-bar").width - previewSurface.width) <= 1).toBe(true);',
      'expect(app.shows("id:voice-hold-overlay")).toBe(false);',
      'await app.press("id:voice-inline-cancel");',
      'await app.waitFor("id:compact-dictation");',
      'expect(app.value("id:composer")).toBe("");',
      'await app.drag("id:compact-voice-hold", { x: 0, y: 0 }, { hold: 80 });',
      'await app.waitUntil(() => app.enabled("id:send-dictation") && (app.viewStyle("id:send-dictation")?.effectiveOpacity ?? 0) > .9 && (app.viewStyle("id:chat-composer-compact")?.effectiveOpacity ?? 0) === 0 && !app.layout("id:send-dictation")?.clipped);',
      'const idleMic = app.layout("id:send-dictation");',
      'expect(app.shows("id:composer-dictation")).toBe(false);',
      'expect(app.shows("id:send")).toBe(false);',
      'await app.press("id:send-dictation");',
      'await app.waitFor("id:voice-inline-bar");',
      'expect(app.shows("id:composer-resize-handle")).toBe(false);',
      'await app.press("id:voice-inline-cancel");',
      'await app.waitFor("id:compact-dictation");',
      'await app.drag("id:compact-voice-hold", { x: 0, y: 0 }, { hold: 80 });',
      'await app.waitFor("id:send-dictation");',
      'await app.paste("id:composer", { text: "已有草稿" });',
      'await app.waitUntil(() => app.enabled("id:composer-dictation") && (app.viewStyle("id:composer-dictation")?.effectiveOpacity ?? 0) > .9 && (app.viewStyle("id:chat-composer-compact")?.effectiveOpacity ?? 0) === 0 && !app.layout("id:composer-dictation")?.clipped);',
      'expect(app.layout("id:send")).toEqual(idleMic);',
      'expect(app.layout("id:composer-dictation").x < idleMic.x);',
      'expect(app.shows("id:send-dictation")).toBe(false);',
      'await app.press("id:composer-dictation");',
      'await app.waitFor("id:voice-inline-bar");',
      'await app.waitFor("text:先总结");',
      'expect(app.shows("id:composer-resize-handle")).toBe(false);',
      'expect(app.value("id:composer")).toBe("已有草稿");',
      'await app.press("id:voice-inline-edit");',
      'await app.waitUntil(() => app.value("id:composer") === "已有草稿 先总结今天的改动。");',
      'await app.waitFor("id:composer-resize-handle");',
      'expect(app.shows("id:compact-dictation")).toBe(false);',
      'expect(app.shows("text:Voice prompt accepted")).toBe(false);',
      'await app.clear("id:composer");',
      'await app.back();',
      'await app.press("text:Native conversation");',
      'await app.waitFor("id:compact-voice-hold");',
      'await app.drag("id:compact-voice-hold", { x: 0, y: 0 }, { hold: 80 });',
      'await app.waitFor("id:composer-resize-handle");',
      'await app.back();',
      'await app.press("text:Native conversation");',
      'await app.waitFor("id:compact-voice-hold");',
      'await app.dragAndHold("id:compact-voice-hold", { x: -95, y: -130 }, { hold: 350 });',
      'await app.waitFor("text:先总结");',
      'await app.drop();',
      'await app.compose("id:composer", "ni");',
      'expect(app.shows("id:composer-voice-hold")).toBe(false);',
      'await app.compose("id:composer", "");',
      'await app.paste("id:composer", { text: "Draft from clipboard" });',
      'expect(app.value("id:composer")).toBe("Draft from clipboard");',
      'await app.back();',
      'await app.press("text:Native conversation");',
      'await app.press("id:compact-edit");',
      'await app.waitUntil(() => app.value("id:composer") === "Draft from clipboard");',
      'expect(app.shows("id:composer-voice-hold")).toBe(false);',
      'expect(app.shows("id:compact-voice-hold")).toBe(false);',
      'await app.drag("id:composer", { x: 0, y: 0 }, { hold: 400 });',
      'expect(app.shows("id:voice-hold-overlay")).toBe(false);',
      'await app.clear("id:composer");',
      'await app.waitFor("id:composer-voice-hold");',
      'await app.dragAndHold("id:composer-voice-hold", { x: -95, y: -130 }, { hold: 350 });',
      'await app.waitFor("text:先总结");',
      'await app.drop();',
      'await app.waitFor("id:composer-voice-hold");',
      'expect(app.shows("text:先总结今天的改动。")).toBe(false);',
      'await app.dragAndHold("id:composer-voice-hold", { x: 0, y: 0 }, { hold: 350 });',
      'await app.waitFor("text:先总结");',
      'await app.drop();',
      'await app.waitFor("text:Voice prompt accepted", { timeout: 10000 });',
      'await app.back();',
      'await app.press("label:Bots");',
      'await app.waitFor("text:Native Bot");',
      'await app.press("text:Native Bot");',
      'await app.waitFor("id:composer-voice-hold");',
      'expect(app.shows("text:Message, hold to talk")).toBe(true);',
      'expect(app.shows("id:bot-send")).toBe(false);',
      'await app.press("id:bot-composer-dictation");',
      'await app.waitFor("id:voice-inline-bar");',
      'await app.waitFor("text:先总结");',
      'expect(app.shows("id:voice-hold-overlay")).toBe(false);',
      'await app.press("id:voice-inline-edit");',
      'await app.waitUntil(() => app.value("id:composer") === "先总结今天的改动。");',
      'await app.waitFor("id:bot-send-arrow");',
      'expect(app.shows("id:bot-composer-dictation")).toBe(false);',
      'expect(app.shows("text:Voice contact accepted")).toBe(false);',
      'await app.clear("id:composer");',
      'await app.press("id:bot-composer-dictation");',
      'await app.waitFor("id:voice-inline-bar");',
      'await app.waitFor("text:先总结");',
      'await app.press("id:voice-inline-finish");',
      'await app.waitFor("text:Voice contact accepted", { timeout: 10000 });',
  ]);
}, 70000);
