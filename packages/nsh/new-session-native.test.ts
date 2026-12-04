import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { newSessionUIEntry, newSessionUIHost, newSessionUIScenarios } from './new-session-ui-steps';
import { prepareNewSessionNativeFixture } from './tests/new-session-native-runner';

const directory = path.dirname(fileURLToPath(import.meta.url));

/** NSH keys headless Storage by web-host path: never reuse a bundle between scenarios. */
function run(entry: string, hostSource: string, steps: readonly string[]) {
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(path.join(parent, 'nsh-new-session-'));
  try {
    const { host, test: engineTest } = prepareNewSessionNativeFixture(directory, temporary, entry, steps);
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
    run(newSessionUIEntry, newSessionUIHost, ['await app.waitFor("id:new-session-fixture-open");', ...steps]);
  }, 95_000);
}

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
    'await app.longPress("id:new-session-agent");',
    'await app.waitFor("id:model-agent-plan");',
    'await app.press("id:model-agent-plan");',
    'await app.waitFor("id:new-session-selection-search", { state: "gone" });',
    'await app.type("id:new-session-composer", "Send through the remote project");',
    'await app.press("id:send");',
    'await app.waitFor("text:complete");',
    'await app.press("id:new-session-production-audit");',
    'await app.waitFor("text:audit:1 writes:0 creates:0 prompts:0 remote prompt selected model and agent");',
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
  ]);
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
  ]);
}, 95_000);
