import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { expect, test } from "vitest";
import { prepareInteractionEngineDriver } from './tests/chat-interaction-engine-driver';

const directory = path.dirname(fileURLToPath(import.meta.url));
const cli = process.env.NSH_BIN || "nsh";

function runWithHost(host: string, steps: string[]) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'nsh-chat-ui-'));
  try {
    const fixture = path.join(temporary, 'host.js');
    const bundle = spawnSync('bun', ['build', host, '--target=browser', '--outfile', fixture], { cwd: directory, encoding: 'utf8' });
    expect(bundle.status, bundle.stdout + bundle.stderr).toBe(0);
    const result = spawnSync(cli, ['test', 'App.tsx', '--web-host', fixture], { cwd: directory, input: steps.join('\n'), encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

test('next prompt fills the compact mobile composer without sending', () => {
  runWithHost('tests/next-prompt-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:compact-accept-suggestion");',
    'const text = app.layout("id:compact-suggestion-text"), tag = app.layout("id:compact-accept-suggestion");',
    'expect(Math.abs(tag.x - text.x - text.width - 6)).toBeLessThan(2);',
    'await app.press("id:compact-accept-suggestion");',
    'await app.waitUntil(() => app.value("id:composer") === "Verify the new title");',
    'expect(app.shows("text:Message accepted by native transport")).toBe(false);',
  ]);
}, 60_000);

test('next prompt leaves a normal tap editable and only the check accepts in the expanded composer', () => {
  runWithHost('tests/next-prompt-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:compact-accept-suggestion");',
    'await app.press("id:compact-edit");',
    'await app.waitFor("id:composer-accept-suggestion");',
    'const text = app.layout("id:composer-suggestion-text"), tag = app.layout("id:composer-accept-suggestion");',
    'expect(Math.abs(tag.x - text.x - text.width - 6)).toBeLessThan(2);',
    'expect(tag.width).toBeLessThan(32);',
    'expect(app.value("id:composer")).toBe("");',
    'await app.press("id:composer-accept-suggestion");',
    'await app.waitUntil(() => app.value("id:composer") === "Verify the new title");',
  ]);
}, 60_000);

test('next prompt hides on typing, returns on clearing and accepts Tab while focused', () => {
  runWithHost('tests/next-prompt-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:compact-edit");',
    'await app.press("id:compact-edit");',
    'await app.waitFor("id:composer-accept-suggestion");',
    'await app.type("id:composer", "my own message");',
    'expect(app.shows("id:composer-accept-suggestion")).toBe(false);',
    'await app.clear("id:composer");',
    'await app.waitFor("id:composer-accept-suggestion");',
    'await app.keyboard.press("tab");',
    'await app.waitUntil(() => app.value("id:composer") === "Verify the new title");',
  ]);
}, 60_000);

test('the open chat title updates when the Host publishes a delayed summary', () => {
  runWithHost('tests/session-title-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:chat-header-title");',
    'await app.waitFor("text:Generated conversation title", { timeout: 2500 });',
    'expect(app.shows("text:Native conversation")).toBe(false);',
    'expect(app.shows("text:Hello from the native engine")).toBe(true);',
  ]);
}, 60_000);

test('settled turn Changes keeps its preview on failure, then opens historical diff and confirms undo after reopening', () => {
  runWithHost('tests/turn-changes-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Response interrupted");',
    'const interruptedFooter = "id:history-actions-interrupted-step-assistant";',
    'await app.waitFor(interruptedFooter);',
    'expect(app.layout("text:Response interrupted").y).toBeLessThan(app.layout(interruptedFooter).y);',
    'expect(app.shows("id:history-copy-interrupted-step")).toBe(true);',
    'expect(app.enabled("id:history-copy-interrupted-step")).toBe(false);',
    'expect(app.enabled("id:history-fork-interrupted-step")).toBe(true);',
    'expect(app.shows("text:8.2s")).toBe(true);',
    'expect(app.shows("text:aborted")).toBe(false);',
    'expect(app.enabled("id:history-copy-turn-final")).toBe(true);',
    'await app.waitFor("id:turn-change-file-src/alpha.ts");',
    'await app.wait(250);',
    'expect(app.shows("id:turn-changes-retry")).toBe(false);',
    'expect(app.enabled("id:turn-changes-open")).toBe(false);',
    'const titleOffset = () => app.layout("text:Edited 4 files").y - app.layout("id:turn-changes-open").y;',
    'const pendingTitleOffset = titleOffset();',
    'await app.back();',
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Edited 4 files");',
    'await app.waitUntil(() => app.enabled("id:turn-changes-open"));',
    // The totals slot is reserved while the diff is unread, so arriving totals never move the title.
    'expect(app.shows("text:+4")).toBe(true);',
    'expect(titleOffset()).toBe(pendingTitleOffset);',
    // Re-entry presents the settled card in its final form with the transcript, without a Host read.
    'await app.back();',
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Edited 4 files");',
    'expect(app.enabled("id:turn-changes-open")).toBe(true);',
    'expect(app.shows("text:+4")).toBe(true);',
    'expect(app.shows("id:turn-change-file-src/gamma.ts")).toBe(false);',
    'await app.press("id:turn-changes-expand");',
    'await app.press("id:turn-change-file-src/gamma.ts");',
    'await app.waitFor("text:HISTORICAL_CHANGE");',
    'await app.press("id:changes-close");',
    'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
    'await app.press("id:turn-changes-open");',
    'await app.waitFor("id:native-changes-sheet");',
    'await app.press("id:changes-history-file-src/alpha.ts");',
    'await app.waitFor("text:HISTORICAL_CHANGE");',
    'await app.press("id:changes-close");',
    'await app.waitUntil(() => !app.shows("id:native-changes-sheet"));',
    'app.onDialog(() => "Cancel");',
    'await app.press("id:turn-changes-undo");',
    'expect(app.shows("id:turn-changes-turn-opener")).toBe(true);',
    'app.onDialog(() => "Revert");',
    'await app.press("id:turn-changes-undo");',
    'await app.waitFor("id:history-revert-indicator");',
    'expect(app.shows("id:turn-changes-turn-opener")).toBe(false);',
  ]);
}, 60_000);

test('detached work drives the project spinner, tool shimmer, footer hint, title sheet and grouped chat sheet from live status', () => {
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/background-work-host.js', [
    'await app.waitFor("id:projects-indicator-ses_1-running");',
    'await app.press("text:Native conversation >> nth=0");',
    'await app.waitFor("text:Latest follow-up response");',
    'if (!app.shows("id:tool-session-ses_child") && app.shows("id:body-activity-reply")) await app.press("id:body-activity-reply");',
    'await app.waitFor("id:tool-session-working-ses_child");',
    // Both the latest follow-up message footer and the bottom capsule reflect the still-running background work.
    'await app.waitFor("id:history-background-activity-reply_2");',
    'expect(app.texts()).toContain("2 background task(s) running");',
    'await app.waitFor("label:2 background task(s) running");',
    // Title info sheet shares the same background source, showing both active subagent and background shell.
    'await app.waitFor("id:chat-header-details");',
    'await app.press("id:chat-header-details");',
    'await app.waitFor("id:chat-metadata-close");',
    'await app.waitFor("id:chat-info-subagent-ses_child");',
    'await app.waitFor("id:chat-info-shell-sh_background");',
    'await app.press("id:chat-metadata-close");',
    'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
    'await app.press("id:chat-background-work");',
    'await app.waitFor("id:background-subagent-ses_child");',
    'expect(app.shows("text:Subagents")).toBe(true);',
    'expect(app.shows("text:Background commands")).toBe(true);',
    'expect(app.shows("id:background-shell-sh_background")).toBe(true);',
    'expect(app.shows("id:background-shell-sh_foreground")).toBe(false);',
    'expect(app.shows("id:background-subagent-ses_foreground")).toBe(false);',
    'await app.press("id:background-subagent-ses_child");',
    'await app.waitFor("text:Child response");',
    'await app.waitFor("id:read-only-prompt-banner");',
    'await app.back();',
    // Opening a background session replaces the parent chat, so reopen it to check the cleared live state.
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation >> nth=0");',
    'await app.waitFor("text:Latest follow-up response");',
    'await app.waitUntil(() => !app.shows("id:tool-session-working-ses_child") && !app.shows("id:chat-background-work") && !app.shows("id:history-background-activity-reply_2"));',
    'await app.back();',
    'await app.waitFor("text:Native conversation");',
    'expect(app.shows("id:projects-indicator-ses_1-running")).toBe(false);',
  ], {}, { platform: 'android', width: 390, height: 844 });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test('confirmed subagent chat replaces the entire composer with its read-only execution footer', () => {
  runWithHost('tests/subagent-prompt-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Subagent sessions cannot be prompted.");',
    'await app.waitFor("label:Agent: Explore");',
    'await app.waitFor("label:Model: Second native model");',
    'for (const id of ["chat-composer-chrome", "composer", "composer-attach", "chat-selection", "compact-edit", "chat-queue-shell", "history-draft-recover"]) expect(app.shows(`id:${id}`)).toBe(false);',
    'expect(app.layout("id:read-only-prompt-banner").height).toBeGreaterThan(44);',
    'await app.waitFor("text:Hello from the native engine");',
    'await app.back();',
    'await app.waitFor("text:Native conversation");',
    'await app.press("id:projects-open-search");',
    'await app.type("id:projects-global-search", "chat");',
    'await app.waitFor("id:projects-search-command:settings:chat");',
    'await app.press("id:projects-search-command:settings:chat");',
    'await app.waitFor("id:settings-preference-allowPromptingSubagentSessions");',
    'await app.press("id:settings-preference-allowPromptingSubagentSessions-on");',
    'await app.press("id:settings-preferences-save");',
    'await app.waitUntil(() => !app.enabled("id:settings-preferences-save"));',
    'await app.back();',
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:composer");',
    'await app.type("id:composer", "Allowed subagent prompt");',
    'expect(app.shows("id:read-only-prompt-banner")).toBe(false);',
    'await app.press("id:send");',
    'await app.waitFor("text:Message accepted by native transport");',
  ]);
}, 60_000);

test('returning to previously visited tabs preserves local UI and loaded content', () => {
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/host.js', [
    'await app.waitFor("text:Native conversation");',
    'const headerRow = app.layout("id:outer-header-row");',
    'const headerHeight = app.layout("id:outer-header").height;',
    'const expectRootHeader = () => { expect(app.layout("id:outer-header-row")).toEqual(headerRow); expect(app.layout("id:outer-header").height).toBe(headerHeight); };',
    'await app.press("label:Settings");',
    'await app.waitFor("id:settings-search");',
    'expectRootHeader();',
    'await app.type("id:settings-search", "provider");',
    'await app.press("label:Automation");',
    'await app.waitFor("id:scheduled-filter-paused");',
    'expectRootHeader();',
    'await app.press("id:scheduled-filter-paused");',
    'await app.press("label:Bots");',
    'await app.waitFor("id:assistant-catalog");',
    'expectRootHeader();',
    'expect(app.texts().some(text => text.startsWith("Native Bot "))).toBe(true);',
    'const botTitle = app.texts().find(text => text.startsWith("Native Bot "));',
    'await app.press("label:Projects");',
    'await app.waitFor("text:Native conversation");',
    'await app.press("label:Settings");',
    'expect(app.value("id:settings-search")).toBe("provider");',
    'await app.press("label:Automation");',
    'expect(app.accessibility("id:scheduled-filter-paused")?.selected).toBe(true);',
    'await app.press("label:Bots");',
    'expect(app.texts()).toContain(botTitle);',
    'await app.press("id:assistants-open-menu");',
    'await app.waitFor("id:assistants-option-create");',
    'await app.press("id:assistants-option-create");',
    'await app.waitFor("id:features-bot-name");',
  ], { countAssistantSnapshots: true });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test('Bot chat grows its composer and preserves the draft through attachment and send', () => {
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("label:Bots");',
    'await app.waitFor("id:assistant-open-bot_1");',
    'await app.press("id:assistant-open-bot_1");',
    'await app.waitFor("id:assistant-chat-identity");',
    'await app.waitFor("id:composer-attach");',
    'const input = app.layout("id:composer"), attachment = app.layout("id:composer-attach");',
    'expect(input.x).toBeGreaterThan(attachment.x + attachment.width);',
    'expect(Math.abs(input.y + input.height / 2 - attachment.y - attachment.height / 2)).toBeLessThan(2);',
    'expect(app.shows("id:chat-composer-compact")).toBe(false);',
    'const draft = "这是一段会随输入框宽度自动换行的消息。".repeat(6);',
    'await app.paste("id:composer", { text: draft });',
    'expect(app.value("id:composer")).toBe(draft);',
    'expect(app.layout("id:composer").height).toBeGreaterThan(input.height);',
    'expect(app.shows("id:chat-selection")).toBe(false);',
    'expect(app.shows("id:chat-agent-selection")).toBe(false);',
    'await app.press("id:composer-attach");',
    'await app.waitFor("id:composer-attach-options");',
    'expect(app.shows("id:composer-attach-photos")).toBe(true);',
    'await app.press("id:composer-attach-files");',
    'await app.waitFor("label:Remove bot-note.txt");',
    'expect(app.value("id:composer")).toBe(draft);',
    'await app.compose("id:composer", "ni");',
    'expect(app.enabled("id:bot-send")).toBe(false);',
    'await app.compose("id:composer", "");',
    'await app.press("id:bot-send");',
    'await app.waitFor("label:Remove bot-note.txt", { state: "gone" });',
    'await app.waitFor("text:bot-note.txt");',
    'await app.waitUntil(() => app.value("id:composer") === "");',
    'await app.waitUntil(() => app.layout("id:composer").height === input.height);',
    'await app.keyboard.press("x");',
    'expect(app.value("id:composer")).toBe("x");',
  ], {}, { platform: 'android', width: 402, height: 874 });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test('a chat draft accepts typing before session metadata and during compaction', () => {
  runWithHost('tests/composer-session-authority-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:composer");',
    'await app.type("id:composer", "a");',
    'expect(app.value("id:composer")).toBe("a");',
    'expect(app.enabled("id:send")).toBe(false);',
    'await app.waitFor("text:Hello from the native engine");',
    'await app.waitFor("text:Compacting");',
    'await app.keyboard.press("b");',
    'expect(app.value("id:composer")).toBe("ab");',
  ]);
}, 60_000);

test('chat attachment popover adopts photos and files without losing the draft', () => {
  const steps = [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Hello from the native engine");',
    'await app.press("id:compact-edit");',
    'await app.press("id:composer-attach");',
    'await app.waitFor("id:composer-attach-options");',
    'const trigger = app.layout("id:composer-attach"), menu = app.layout("id:composer-attach-options");',
    'expect(Math.abs(menu.x - trigger.x) <= 8).toBe(true);',
    'expect(menu.y + menu.height <= trigger.y).toBe(true);',
    'expect(app.texts()).not.toContain("Add attachment");',
    'await app.keyboard.press("Escape");',
    'await app.waitFor("id:composer-attach-options", { state: "gone" });',
    'await app.press("id:composer-attach");',
    'await app.press("id:composer-attach-photos");',
    'await app.waitFor("label:synthetic-attachment-1.png");',
    'await app.waitFor("label:Remove synthetic-attachment-1.png");',
    'await app.waitFor("label:Remove batch-photo.png");',
    'expect(app.shows("id:send-arrow")).toBe(true);',
    'expect(app.shows("id:composer-dictation")).toBe(false);',
    'const handle = "id:composer-resize-handle", card = "id:composer-glass";',
    'const expectHandleAbovePhoto = (photo) => {',
    '  const bar = app.layout(handle);',
    '  expect(Math.abs(bar.y - app.layout(card).y)).toBeLessThanOrEqual(4);',
    '  expect(bar.y).toBeLessThan(app.layout(`label:${photo}`).y);',
    '};',
    'expectHandleAbovePhoto("synthetic-attachment-1.png");',
    'await app.keyboard.press("x");',
    'expect(app.value("id:composer").trim()).toBe("[\u2003synthetic-attachment-1.png] [\u2003batch-photo.png] x");',
    'await app.press("label:Remove synthetic-attachment-1.png");',
    'expect(app.value("id:composer").trim()).toBe("[\u2003batch-photo.png] x");',
    'const restingHandle = app.layout(handle);',
    'await app.drag(handle, { y: 125 - restingHandle.y });',
    'expect(app.layout(handle).y).toBeLessThan(restingHandle.y - 100);',
    'expectHandleAbovePhoto("batch-photo.png");',
    'await app.press("id:composer-attach");',
    'await app.press("id:composer-attach-files");',
    'await app.waitFor("text:synthetic-attachment-2.txt");',
    'await app.waitFor("label:Remove synthetic-attachment-2.txt");',
    'expect(app.value("id:composer")).toContain("[\u2003synthetic-attachment-2.txt]");',
    'await app.keyboard.press("y");',
    'expect(app.value("id:composer").trim()).toBe("[\u2003batch-photo.png] x [\u2003synthetic-attachment-2.txt] y");',
    'await app.press("label:Remove synthetic-attachment-2.txt");',
    'expect(app.value("id:composer").trim()).toBe("[\u2003batch-photo.png] x y");',
    'await app.drag(handle, { y: restingHandle.y - app.layout(handle).y });',
    'expect(app.layout(handle).y).toBeGreaterThan(restingHandle.y - 50);',
    'expectHandleAbovePhoto("batch-photo.png");',
    'await app.press("id:send");',
    'await app.waitFor("text:Message accepted by native transport");',
    'await app.waitFor("id:user-attachment-grid");',
    'await app.waitUntil(() => app.value("id:composer") === "");',
    'await app.keyboard.press("z");',
    'expect(app.value("id:composer")).toBe("z");',
  ];
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/host.js', steps, {}, { platform: 'android', width: 390, height: 844 });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test("native engine opens a real TSX chat and sends through the native boundary", () => {
  runWithHost('tests/composer-spacing-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Hello from the native engine");',
    'await app.waitFor("id:compact-dictation");',
    'expect(app.shows("id:compact-send")).toBe(false);',
    'expect(app.shows("id:compact-send-ghost")).toBe(false);',
    'await app.drag("id:compact-voice-hold", { x: 0, y: 0 }, { hold: 80 });',
    'await app.waitFor("text:Native test model");',
    'await app.waitFor("id:send-dictation");',
    'const card = app.layout("id:composer-glass"), attach = app.layout("id:composer-attach");',
    'const emptyMic = app.layout("id:send-dictation");',
    'const agent = app.layout("id:chat-agent-selection"), model = app.layout("id:chat-selection");',
    'for (const control of [attach, agent, model]) expect(Math.abs(control.height - 47) <= 1).toBe(true);',
    'expect(Math.round(emptyMic.height)).toBe(44);',
    'expect(Math.round(attach.x - card.x)).toBe(10);',
    'expect(Math.round(card.x + card.width - emptyMic.x - emptyMic.width)).toBe(10);',
    'for (const gap of [model.x - agent.x - agent.width, emptyMic.x - model.x - model.width]) expect(gap >= 6 && gap <= 7).toBe(true);',
    'expect(app.shows("id:composer-dictation")).toBe(false);',
    'expect(app.shows("id:send")).toBe(false);',
    'expect(app.shows("id:send-ghost")).toBe(false);',
    'expect(app.texts()).not.toContain("Yuri");',
    'await app.type("id:composer", "Hello native Yuri with fifty characters of input now");',
    'expect(app.shows("id:composer-dictation")).toBe(true);',
    'expect(app.enabled("id:composer-dictation")).toBe(true);',
    'const mic = app.layout("id:composer-dictation");',
    'expect(Math.abs(mic.height - 47) <= 1).toBe(true);',
    'expect(mic.x - attach.x - attach.width >= 6 && mic.x - attach.x - attach.width <= 7).toBe(true);',
    'expect(app.layout("id:send")).toEqual(emptyMic);',
    'expect(app.enabled("id:send")).toBe(true);',
    'expect(Math.round(app.layout("id:send-disc").width)).toBe(26);',
    'expect(app.shows("id:send-disc")).toBe(true);',
    'expect(app.shows("id:send-arrow")).toBe(true);',
    'await app.compose("id:composer", "ni");',
    'expect(app.enabled("id:send")).toBe(false);',
    'expect(app.shows("id:send-ghost")).toBe(false);',
    'await app.compose("id:composer", "");',
    'await app.press("id:send");',
    'await app.waitFor("text:Message accepted by native transport");',
    'expect(app.value("id:composer")).toBe("");',
    'expect(app.shows("id:composer-dictation")).toBe(false);',
    'await app.keyboard.press("x");',
    'expect(app.value("id:composer")).toBe("x");',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected request|Invalid active membership/);',
  ]);
}, 60_000);

test('Android session composer enlarges the shared toolbar geometry at 320dp', () => {
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/composer-spacing-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.drag("id:compact-voice-hold", { x: 0, y: 0 }, { hold: 80 });',
    'await app.waitFor("id:send-dictation");',
    'await app.waitFor("text:Native test model");',
    'const size = id => { const { width, height } = app.layout(`id:${id}`); return [Math.round(width), Math.round(height)]; };',
    'const [attachWidth, attachHeight] = size("composer-attach");',
    'expect(attachWidth >= 25 && attachWidth <= 26 && attachHeight >= 38 && attachHeight <= 39).toBe(true);',
    'expect(app.shows("id:composer-dictation")).toBe(false);',
    'expect(size("chat-agent-selection")[0] >= 25).toBe(true);',
    'for (const id of ["chat-agent-selection", "chat-selection"]) expect(Math.abs(size(id)[1] - 28) <= 1).toBe(true);',
    'await app.press("id:composer-attach");',
    'await app.waitFor("id:composer-attach-options");',
    'await app.back();',
    'await app.waitFor("id:composer-attach-options", { state: "gone" });',
    'const emptyMic = app.layout("id:send-dictation");',
    'for (const side of size("send-dictation")) expect(Math.abs(side - 34) <= 1).toBe(true);',
    'expect(app.shows("id:send")).toBe(false);',
    'await app.type("id:composer", "Android draft");',
    'expect(app.shows("id:composer-dictation")).toBe(true);',
    'const [micWidth, micHeight] = size("composer-dictation");',
    'expect(micWidth >= 25 && micWidth <= 26 && micHeight >= 38 && micHeight <= 39).toBe(true);',
    'expect(app.layout("id:composer-dictation").x > app.layout("id:composer-attach").x).toBe(true);',
    'const send = app.layout("id:send");',
    'expect(send).toEqual(emptyMic);',
    'expect(app.enabled("id:send")).toBe(true);',
    'for (const side of size("send-disc")) expect(Math.abs(side - 25) <= 1).toBe(true);',
    'expect(send.x + send.width <= 320).toBe(true);',
    'await app.press("id:send");',
    'await app.waitFor("text:Message accepted by native transport");',
  ], {}, { platform: 'android', width: 320, height: 720 });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test('Android remote background work stays visible after closing session info and opens the child on the peer', () => {
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("id:projects-remote-session-remote-project-existing-remote");',
    'await app.press("id:projects-remote-session-remote-project-existing-remote");',
    'await app.waitFor("id:history-background-activity-remote-answer");',
    'await app.waitFor("id:chat-background-work");',
    'await app.press("id:chat-header-details");',
    'await app.waitFor("id:chat-info-subagent-peer-child");',
    'await app.press("id:chat-metadata-close");',
    'await app.waitFor("id:chat-metadata-close", { state: "gone" });',
    'await app.press("id:chat-background-work");',
    'await app.waitFor("id:background-subagent-peer-child");',
    'await app.press("id:background-subagent-peer-child");',
    'await app.waitFor("Remote child reply");',
  ], { backgroundWork: true }, { platform: 'android', width: 390, height: 844 });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test('Android existing remote chat adds a file from its attachment menu', () => {
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("id:projects-remote-session-remote-project-existing-remote");',
    'await app.press("id:projects-remote-session-remote-project-existing-remote");',
    'await app.waitUntil(() => app.enabled("id:compact-attach"));',
    'await app.press("id:compact-attach");',
    'await app.press("id:compact-attach-files");',
    'await app.waitFor("label:Remove fixture-note.txt", { timeout: 2500 });',
    'expect(app.value("id:composer")).toContain("fixture-note.txt");',
  ], {}, { platform: 'android', width: 390, height: 844 });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test('Android Changes card keeps action and file rows compact on a narrow viewport', () => {
  const fixture = prepareInteractionEngineDriver(directory, 'App.tsx', 'tests/turn-changes-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Edited 4 files");',
    'const card = app.layout("id:turn-changes-turn-opener");',
    'for (const [id, height] of [["turn-changes-undo", 30], ["turn-changes-open", 30], ["turn-change-file-src/alpha.ts", 34]]) {',
    '  const row = app.layout(`id:${id}`);',
    '  expect(Math.abs(row.height - height) <= 1).toBe(true);',
    '  expect(row.x >= card.x && row.x + row.width <= card.x + card.width).toBe(true);',
    '}',
    'await app.press("id:turn-changes-expand");',
    'await app.waitFor("id:turn-change-file-src/gamma.ts");',
    'await app.press("id:turn-changes-expand");',
    'expect(app.shows("id:turn-change-file-src/gamma.ts")).toBe(false);',
  ], {}, { platform: 'android', width: 320, height: 720 });
  try {
    const result = spawnSync(cli, ['test', fixture.testFile, '--web-host', fixture.bundleHost()], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { fixture.dispose(); }
}, 60_000);

test('session composer snaps below the header and preserves the draft across drags', () => {
  runWithHost('tests/host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Hello from the native engine");',
    'const handle = "id:composer-resize-handle";',
    'expect(app.shows(handle)).toBe(false);',
    'const preview = app.layout("id:chat-composer-compact");',
    'expect(app.shows("id:compact-send-ghost")).toBe(false);',
    'const idleInset = app.layout("id:transcript-composer-inset").height;',
    'await app.press("id:compact-edit");',
    'await app.waitFor(handle);',
    'const focusedHandle = app.layout(handle);',
    'const focusedInput = app.layout("id:composer");',
    'const focusedSurface = app.layout("id:composer-glass");',
    'expect(focusedSurface.x).toBe(preview.x);',
    'expect(focusedSurface.width).toBe(preview.width);',
    'expect(app.layout("id:transcript-composer-inset").height).toBeGreaterThan(idleInset);',
    'expect(Math.abs(focusedHandle.y - focusedSurface.y)).toBeLessThanOrEqual(4);',
    'expect(focusedHandle.height).toBe(20);',
    'expect(Math.abs(focusedInput.y - focusedSurface.y - 8)).toBeLessThanOrEqual(0.5);',
    'expect(focusedHandle.width).toBe(128);',
    'expect(Math.abs(focusedHandle.x + focusedHandle.width / 2 - focusedInput.x - focusedInput.width / 2)).toBeLessThan(1);',
    'const handleEdge = { x: focusedHandle.width - 20, y: focusedHandle.height - 3 };',
    'await app.touch([{ id: 1, actions: [',
    '  { type: "down", target: handle, position: handleEdge },',
    '  { type: "move", position: { x: handleEdge.x, y: handleEdge.y - 246 } },',
    '  { type: "up" },',
    ']}]);',
    'expect(app.layout("id:composer").height).toBeGreaterThan(focusedInput.height + 100);',
    'expect(app.value("id:composer")).toBe("");',
    'await app.drag(handle, { y: focusedHandle.y - app.layout(handle).y });',
    'expect(app.layout("id:composer").height).toBe(focusedInput.height);',
    'await app.compose("id:composer", "jiu");',
    'expect(app.layout(handle).y).toBe(focusedHandle.y);',
    'await app.compose("id:composer", "");',
    'await app.type("id:composer", "j");',
    'expect(app.layout(handle).y).toBe(focusedHandle.y);',
    'await app.clear("id:composer");',
    'expect(app.layout(handle).y).toBe(focusedHandle.y);',
    'await app.type("id:composer", "Draft before expansion");',
    'expect(app.layout(handle).y).toBe(focusedHandle.y);',
    'const input = app.layout("id:composer"), inset = app.layout("id:transcript-composer-inset").height;',
    'const restingHandle = app.layout(handle), header = app.layout("id:chat-header-title");',
    'await app.drag(handle, { x: 0, y: 0 });',
    'expect(app.layout(handle).y).toBe(restingHandle.y);',
    'await app.drag(handle, { x: 60, y: -3 });',
    'expect(app.layout(handle).y).toBe(restingHandle.y);',
    'const start = { x: restingHandle.width - 10, y: restingHandle.height / 2 };',
    'await app.touch([{ id: 1, actions: [',
    '  { type: "down", target: handle, position: start },',
    '  { type: "move", position: { x: start.x, y: header.y + header.height + 45 - restingHandle.y } },',
    '  { type: "up" },',
    ']}]);',
    'const expanded = app.layout("id:composer");',
    'expect(expanded.height).toBeGreaterThan(input.height + 100);',
    'expect(expanded.y).toBeGreaterThanOrEqual(header.y + header.height);',
    'expect(app.layout("id:transcript-composer-inset").height).toBe(inset);',
    'expect(app.value("id:composer")).toBe("Draft before expansion");',
    'await app.type("id:composer", " and while expanded");',
    'await app.drag(handle, { y: restingHandle.y - app.layout(handle).y });',
    'expect(app.layout("id:composer").height).toBeLessThan(expanded.height);',
    'expect(app.value("id:composer")).toBe("Draft before expansion and while expanded");',
    'await app.drag(handle, { y: header.y + header.height + 45 - app.layout(handle).y });',
    'await app.clear("id:composer");',
    'expect(app.shows(handle)).toBe(true);',
    'expect(app.layout("id:composer").height).toBe(expanded.height);',
    'await app.type("id:composer", "Send from fullscreen");',
    'await app.press("id:send");',
    'await app.waitFor("text:Message accepted by native transport");',
    'expect(app.value("id:composer")).toBe("");',
    'expect(app.layout("id:composer").height).toBe(expanded.height);',
  ]);
}, 60_000);

test('native model picker restores model, thinking variant and Agent from the authoritative selection', () => {
  const steps = [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Native test model");',
    'await app.press("id:compact-edit");',
    'await app.press("id:chat-selection");',
    'await app.waitFor("text:Second native model");',
    'expect(app.texts()).not.toContain("Hidden subagent");',
    'await app.type("id:model-search", "Second");',
    'await app.press("id:model-fixture-second-model");',
    'await app.waitFor("id:composer");',
    'await app.waitFor("text:Second native model");',
    'if (app.shows("id:compact-edit")) await app.press("id:compact-edit");',
    'await app.press("id:chat-selection");',
    'await app.waitFor("id:model-variant-fixture-second-model");',
    'await app.press("id:model-provider-group-fixture >> id:model-variant-fixture-second-model");',
    'await app.press("id:model-provider-group-fixture >> id:model-effort-fixture-second-model-high");',
    'await app.waitFor("id:chat-selection");',
    'await app.waitFor("text:High");',
    'if (app.shows("id:compact-edit")) await app.press("id:compact-edit");',
    'await app.press("id:chat-agent-selection");',
    'await app.waitFor("label:plan");',
    'expect(app.shows("id:model-agent-plan")).toBe(false);',
    'await app.waitUntil(() => app.enabled("id:chat-agent-selection"));',
    'await app.drag("id:chat-agent-selection", { x: 0, y: 0 }, { hold: 650 });',
    'await app.waitFor("id:model-agent-build");',
    'expect(app.texts()).not.toContain("Hidden subagent");',
    'expect(app.shows("id:model-search")).toBe(false);',
    'await app.press("id:model-agent-build");',
    'await app.waitFor("id:chat-selection");',
    'await app.waitFor("label:build");',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected request|HTTP 4/);',
  ].join('\n');
  const result = spawnSync(cli, ['test', 'App.tsx', '--web-host', 'tests/host.js'], { cwd: directory, input: steps, encoding: 'utf8', timeout: 45_000 });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);
