import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { expect, test } from "vitest";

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

test('settled turn Changes retries, expands, opens historical diff and confirms undo', () => {
  runWithHost('tests/turn-changes-host.js', [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("id:turn-changes-retry");',
    'await app.press("id:turn-changes-retry");',
    'await app.waitFor("text:Edited 4 files");',
    'await app.waitUntil(() => app.enabled("id:turn-changes-open"));',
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

test('detached work drives the project spinner, tool shimmer and grouped chat sheet from live status', () => {
  runWithHost('tests/background-work-host.js', [
    'await app.waitFor("id:projects-indicator-ses_1-running");',
    'await app.press("text:Native conversation >> nth=0");',
    'await app.waitFor("text:Parent response");',
    'if (!app.shows("id:tool-session-ses_child") && app.shows("id:body-activity-reply")) await app.press("id:body-activity-reply");',
    'await app.waitFor("id:tool-session-working-ses_child");',
    'await app.waitFor("label:2 background task(s) running");',
    'await app.press("id:chat-background-work");',
    'await app.waitFor("id:chat-background-work-sheet");',
    'expect(app.shows("text:Subagents")).toBe(true);',
    'expect(app.shows("text:Background commands")).toBe(true);',
    'expect(app.shows("id:background-shell-sh_background")).toBe(true);',
    'expect(app.shows("id:background-shell-sh_foreground")).toBe(false);',
    'expect(app.shows("id:background-subagent-ses_foreground")).toBe(false);',
    'await app.press("id:background-subagent-ses_child");',
    'await app.waitFor("text:Child response");',
    'await app.waitFor("id:read-only-prompt-banner");',
    'await app.back();',
    'await app.waitUntil(() => !app.shows("id:tool-session-working-ses_child") && !app.shows("id:chat-background-work"));',
    'await app.back();',
    'await app.waitFor("text:Native conversation");',
    'expect(app.shows("id:projects-indicator-ses_1-running")).toBe(false);',
  ]);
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

test('native chat attachment menu adopts photos and files without losing the draft or signal receiver', () => {
  const steps = [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Hello from the native engine");',
    'await app.type("id:composer", "Keep this attachment draft");',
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
    'expect(app.value("id:composer")).toBe("Keep this attachment draft");',
    'await app.press("id:composer-attach");',
    'await app.press("id:composer-attach-files");',
    'await app.waitFor("text:synthetic-attachment-2.txt");',
    'await app.waitFor("label:Remove synthetic-attachment-2.txt");',
    'expect(app.value("id:composer")).toBe("Keep this attachment draft");',
  ].join('\n');
  const result = spawnSync(cli, ['test', 'App.tsx', '--web-host', 'tests/host.js'], { cwd: directory, input: steps, encoding: 'utf8', timeout: 45_000 });
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);

test("native engine opens a real TSX chat and sends through the native boundary", () => {
  const steps = [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Hello from the native engine");',
    'await app.waitFor("text:Native test model");',
    'expect(app.texts()).not.toContain("Yuri");',
    'await app.type("id:composer", "Hello native Yuri with fifty characters of input now");',
    'await app.press("id:send");',
    'await app.waitFor("text:Message accepted by native transport");',
    'expect(app.value("id:composer")).toBe("");',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected request|Invalid active membership/);',
  ].join("\n");
  const result = spawnSync(
    cli,
    ["test", "App.tsx", "--web-host", "tests/host.js"],
    { cwd: directory, input: steps, encoding: "utf8", timeout: 45_000 },
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 60_000);

test('native model picker restores model, thinking variant and Agent from the authoritative selection', () => {
  const steps = [
    'await app.waitFor("text:Native conversation");',
    'await app.press("text:Native conversation");',
    'await app.waitFor("text:Native test model");',
    'await app.press("id:chat-selection");',
    'await app.waitFor("text:Second native model");',
    'expect(app.texts()).not.toContain("Hidden subagent");',
    'await app.type("id:model-search", "Second");',
    'await app.press("id:model-fixture-second-model");',
    'await app.waitFor("id:composer");',
    'await app.waitFor("text:Second native model");',
    'await app.press("id:chat-selection");',
    'await app.waitFor("id:model-variant-fixture-second-model");',
    'await app.press("id:model-provider-group-fixture >> id:model-variant-fixture-second-model");',
    'await app.press("id:model-provider-group-fixture >> id:model-effort-fixture-second-model-high");',
    'await app.waitFor("id:chat-selection");',
    'await app.waitFor("text:High");',
    'await app.press("id:chat-agent-selection");',
    'await app.waitFor("label:Plan");',
    'expect(app.shows("id:model-agent-plan")).toBe(false);',
    'await app.longPress("id:chat-agent-selection");',
    'await app.waitFor("text:Plan");',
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
