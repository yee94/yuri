import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { newSessionUIEntry, newSessionUIHost, newSessionUIScenarios } from './new-session-ui-steps';
import { prepareNewSessionNativeFixture } from './tests/new-session-native-runner';

const directory = path.dirname(fileURLToPath(import.meta.url));
// The agent picker uses a 500 ms timer started by PressDown. Hold past that deadline on the headless pointer.
const holdAgent = 'await app.drag("id:new-session-agent", { x: 0, y: 0 }, { hold: 650 });';

/** NSH keys headless Storage by web-host path: never reuse a bundle between scenarios. */
function run(entry: string, hostSource: string, steps: readonly string[], platform: 'macos' | 'android' = 'macos') {
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(path.join(parent, 'nsh-new-session-'));
  try {
    const { host, test: engineTest } = prepareNewSessionNativeFixture(directory, temporary, entry, steps, platform);
    const build = spawnSync('bun', ['build', hostSource, '--target=browser', '--outfile', host], { cwd: directory, encoding: 'utf8', timeout: 30_000 });
    expect(build.error, build.stdout + build.stderr).toBeUndefined();
    expect(build.status, build.stdout + build.stderr).toBe(0);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', engineTest, '--web-host', host], {
      cwd: directory, encoding: 'utf8', timeout: 60_000,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

for (const [name, steps] of Object.entries(newSessionUIScenarios)) {
  test(`native new-session page: ${name} (isolated fake Host and Storage)`, () => {
    run(newSessionUIEntry, newSessionUIHost, ['await app.waitFor("id:new-session-fixture-open");',
      ...steps.map(step => step === 'await app.longPress("id:new-session-agent");' ? holdAgent : step)], ['modelAgentVariant', 'agentLongPressRelease', 'favoritePreservesSelection'].includes(name) ? 'android' : 'macos');
  }, 95_000);
}

test('Android remote project picks the Codex terminal default and sends delegation', () => {
  run('new-session-production.fixture.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("id:projects-remote-new-remote-project");',
    'await app.press("id:projects-remote-new-remote-project");',
    'await app.waitFor("id:new-session-composer");',
    holdAgent,
    'await app.waitFor("id:agent-terminal-codex");',
    'await app.press("id:agent-terminal-codex");',
    'await app.waitFor("id:new-session-selection-search", { state: "gone" });',
    'await app.press("id:new-session-model");',
    'await app.waitFor("id:model-yuri-cli-codex-__default__");',
    'await app.press("id:model-yuri-cli-codex-__default__");',
    'await app.waitFor("id:new-session-selection-search", { state: "gone" });',
    'await app.waitFor("text:Codex");',
    'await app.type("id:new-session-composer", "/delegate claude-code,antigravity inspect");',
    'await app.press("id:send");',
    'await app.waitFor("text:complete");',
    'await app.press("id:new-session-production-audit");',
    'await app.waitFor("text:audit:1 writes:0 creates:0 prompts:0 remote codex delegation");',
  ], 'android');
}, 95_000);

test('production remote project picks the target model and agent and sends the first message on that machine', () => {
  run('new-session-production.fixture.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("id:projects-remote-card-remote-project");',
    'await app.waitFor("id:projects-remote-new-remote-project");',
    'await app.press("id:projects-remote-new-remote-project");',
    'await app.waitFor("id:new-session-composer");',
    'await app.press("id:new-session-model");',
    'await app.waitFor("text:Remote model only");',
    'expect(app.shows("text:Claude fixture")).toBe(false);',
    'await app.press("id:model-remote-remote-model >> nth=0");',
    'await app.waitFor("id:new-session-selection-search", { state: "gone" });',
    'await app.waitUntil(() => app.enabled("id:new-session-agent"));',
    holdAgent,
    'await app.waitFor("id:model-agent-plan");',
    'await app.press("id:model-agent-plan");',
    'await app.waitFor("id:new-session-selection-search", { state: "gone" });',
    'await app.type("id:new-session-composer", "Send through the remote project");',
    'await app.press("id:send");',
    'await app.waitFor("text:complete");',
    'await app.press("id:new-session-production-audit");',
    'await app.waitFor("text:audit:1 writes:0 creates:0 prompts:0 remote prompt selected model and agent");',
  ], 'android');
}, 95_000);

test('production remote project renders one paged session list across members and worktrees', () => {
  run('new-session-production.fixture.tsx', 'tests/remote-project-flat-host.js', [
    'await app.setViewport(402, 874);',
    'const row = id => "id:projects-remote-session-remote-project-" + id;',
    'await app.waitFor(row("linked"));',
    'await app.waitFor(row("member"));',
    'expect(app.texts().filter(text => text.startsWith("Flat session"))).toEqual(["Flat session linked", "Flat session primary", "Flat session member"]);',
    'expect(app.texts()).toContain("feature-flat · linked-checkout");',
    'for (const title of ["project", "member-directory", "linked-checkout", "empty-checkout"]) expect(app.texts()).not.toContain(title);',
    'await app.press("id:projects-remote-more-remote-project");',
    'await app.waitFor(row("older"));',
    'expect(app.texts().filter(text => text.startsWith("Flat session"))).toEqual(["Flat session linked", "Flat session primary", "Flat session member", "Flat session linked-older", "Flat session older"]);',
    'await app.press("id:projects-remote-fewer-remote-project");',
    'expect(app.shows(row("older"))).toBe(false);',
    'await app.press("id:projects-remote-menu-remote-project");',
    'await app.waitFor("id:native-action-sheet-option-worktrees >> text:Worktrees");',
    'await app.press("id:native-action-sheet-option-worktrees");',
    'await app.waitFor("id:native-action-sheet-option-/linked/empty-checkout >> text:empty-branch · empty-checkout");',
    'await app.press("id:native-action-sheet-option-/linked/empty-checkout");',
    'await app.waitFor("text:empty-branch");',
    'await app.waitFor("id:native-action-sheet-option-delete");',
    'await app.press("id:native-action-sheet-close");',
    'await app.waitFor("id:native-action-sheet", { state: "gone" });',
    'await app.press("id:projects-remote-new-remote-project");',
    'await app.waitFor("id:native-action-sheet-option-/fixture/member-directory");',
    'await app.press("id:native-action-sheet-option-/fixture/member-directory");',
    'await app.waitFor("id:new-session-composer");',
    'await app.waitFor("id:new-session-remote-host");',
    'expect(app.accessibility("id:new-session-project")?.name).toContain("/fixture/member-directory");',
  ], 'android');
}, 95_000);

test('production projects and session switcher follow PC project ordering on the connected Hub', () => {
  run('new-session-production.fixture.tsx', 'tests/remote-project-order-host.js', [
    'await app.setViewport(402, 874);',
    'const first = "Remote draft project";',
    'const second = "Alpha remote project";',
    'const local = "Native draft project";',
    'const order = () => app.texts().filter(text => [first, second, local].includes(text)).join("|");',
    'const waitOrder = async (...names) => await app.waitUntil(() => order() === names.join("|"));',
    'const update = async () => await app.press("id:new-session-production-audit");',
    'await waitOrder(second, local, first);',
    'await update();',
    'await waitOrder(first, second, local);',
    'await update();',
    'await waitOrder(local, first, second);',
    'await update();',
    'await waitOrder(local, second, first);',
    'await update();',
    'await app.waitFor("id:session-switcher-content");',
    'await waitOrder(second, first);',
    'await update();',
    'await waitOrder(first, second);',
  ]);
}, 95_000);

test('production add project browses and registers on the selected machine before opening its draft', () => {
  run('new-session-production.fixture.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("id:projects-open-menu");',
    'await app.press("id:projects-open-menu");',
    'await app.press("id:projects-option-project");',
    'await app.waitFor("id:projects-directory-machine-remote-host");',
    'await app.press("id:projects-directory-machine-remote-host");',
    'await app.waitFor("text:new-project");',
    'await app.press("id:projects-directory-browse:/remote-home/new-project");',
    'await app.press("id:projects-directory-submit");',
    'await app.waitFor("id:new-session-composer");',
    'await app.press("id:new-session-model");',
    'await app.waitFor("text:Remote model only");',
    'await app.press("id:model-remote-remote-model >> nth=0");',
    'await app.waitFor("id:new-session-selection-search", { state: "gone" });',
    'await app.press("id:new-session-production-audit");',
    'await app.waitFor("text:audit:1 writes:0 creates:0 prompts:0 registered on remote machine");',
  ]);
}, 95_000);

test('production new-session project picker adds a brand new project and switches the draft to it', () => {
  run('new-session-production.fixture.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("text:Native draft project");',
    'await app.press("id:projects-menu-fixture-project");',
    'await app.waitFor("id:projects-option-newSession");',
    'await app.press("id:projects-option-newSession");',
    'await app.waitFor("id:new-session-composer");',
    'await app.press("id:new-session-project");',
    'await app.waitFor("id:new-session-add-project");',
    'await app.waitUntil(() => app.enabled("id:new-session-add-project"));',
    'await app.press("id:new-session-add-project");',
    'await app.waitFor("id:projects-directory-machine-remote-host");',
    // The headless sheet reports onClose only after its entrance has finished.
    'await app.wait(1000);',
    'await app.press("id:projects-directory-machine-remote-host");',
    'await app.waitFor("text:new-project");',
    'await app.press("id:projects-directory-browse:/remote-home/new-project");',
    'await app.press("id:projects-directory-submit");',
    'await app.waitFor("id:projects-directory-submit", { state: "gone" });',
    'await app.waitFor("id:new-session-remote-host");',
    'await app.press("id:new-session-model");',
    'await app.waitFor("text:Remote model only");',
  ], 'android');
}, 95_000);

test('production model picker writes the existing session selection to the target machine', () => {
  run('new-session-production.fixture.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("id:projects-remote-session-remote-project-existing-remote");',
    'await app.press("id:projects-remote-session-remote-project-existing-remote");',
    'await app.waitFor("text:Remote model only");',
    'await app.press("id:model-remote-remote-model >> nth=0");',
    'await app.waitFor("id:projects-remote-card-remote-project");',
    'await app.press("id:new-session-production-audit");',
    'await app.waitFor("text:audit:1 writes:0 creates:0 prompts:0 existing remote session changed model");',
  ]);
}, 95_000);

test('production Projects opens a local new-session page without POST and Back/reopen preserves its draft', () => {
  run('new-session-production.fixture.tsx', 'tests/new-session-production-host.js', [
    'await app.waitFor("text:Native draft project");',
    'await app.press("id:projects-menu-fixture-project");',
    'await app.waitFor("id:projects-option-newSession");',
    'await app.press("id:projects-option-newSession");',
    'await app.waitFor("id:new-session-composer");',
    'await app.press("id:new-session-production-audit");',
    'await app.waitFor("text:audit:1 writes:0 creates:0 prompts:0");',
    'await app.type("id:new-session-composer", "Production Projects draft survives Back");',
    'await app.back();',
    'await app.waitFor("id:projects-menu-fixture-project");',
    'await app.press("id:projects-menu-fixture-project");',
    'await app.waitFor("id:projects-option-newSession");',
    'await app.press("id:projects-option-newSession");',
    'await app.waitFor("id:new-session-composer");',
    'await app.waitUntil(() => app.value("id:new-session-composer") === "Production Projects draft survives Back");',
    'await app.press("id:new-session-production-audit");',
    'await app.waitUntil(() => app.texts().some(value => value === "audit:2 writes:0 creates:0 prompts:0"));',
    'expect(app.texts().join("\\n")).not.toMatch(/Unexpected new-session|Invalid session|Invalid worktree/);',
  ], 'android');
}, 95_000);

test('wide iPad remote project rows hide the Expand subsessions button to match PC', () => {
  run('new-session-production.fixture.tsx', 'tests/new-session-production-host.js', [
    'await app.setViewport(402, 874);',
    'await app.waitFor("id:projects-remote-session-remote-project-existing-remote");',
    'expect(app.texts()).toContain("Expand subsessions");',
    'await app.setViewport(1180, 820);',
    'await app.waitUntil(() => !app.texts().includes("Expand subsessions"));',
    'expect(app.shows("id:projects-remote-session-remote-project-existing-remote")).toBe(true);',
  ]);
}, 95_000);
