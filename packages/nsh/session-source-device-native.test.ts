import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveNshBinSync } from './scripts/nsh-toolchain.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const nshBin = resolveNshBinSync();

describe('desktop and mobile session list source device rendering (NSH headless)', () => {
  it('renders compact source device names on desktop task cards and session rows without repeating machines inside project groups or changing row heights', () => {
    const steps = [
      // Plain local project header shows no host badge; Swarm local project header shows matching local tag with identical height.
      'await app.waitFor("id:desktop-project-row-proj_plain");',
      'expect(app.shows("id:desktop-local-project-host-proj_plain")).toBe(false);',
      'await app.waitFor("id:desktop-local-project-host-proj_swarm_local");',
      'await app.waitFor("id:desktop-remote-project-host-proj_remote");',
      'expect(app.shows("id:wrap-proj-local-swarm >> text:本机")).toBe(true);',
      'expect(app.shows("id:wrap-proj-remote >> text:build-box")).toBe(true);',
      'expect(app.layout("id:desktop-local-project-host-proj_swarm_local").width).toBeGreaterThan(0);',
      'expect(Math.abs(app.layout("id:wrap-proj-local-swarm").height - app.layout("id:wrap-proj-plain").height)).toBeLessThanOrEqual(1);',
      'expect(Math.abs(app.layout("id:wrap-proj-local-swarm").height - app.layout("id:wrap-proj-remote").height)).toBeLessThanOrEqual(1);',
      // Tasks always show a machine, while nested sessions inherit the project header.
      'await app.waitFor("id:desktop-session-row-local_plain");',
      'await app.waitFor("id:desktop-task-source-device-local_plain");',
      'await app.waitFor("id:desktop-session-source-device-pin_plain");',
      'expect(app.shows("id:desktop-session-source-device-tree_plain")).toBe(false);',
      // Cross-device Swarm and Remote task cards show compact source device names.
      'await app.waitFor("id:desktop-task-source-device-swarm_task");',
      'await app.waitFor("id:desktop-task-source-device-rem_task");',
      'expect(app.shows("id:wrap-task-swarm >> text:Mac Studio")).toBe(false);',
      'expect(app.shows("id:wrap-task-swarm >> text:This device") || app.shows("id:wrap-task-swarm >> text:本机")).toBe(true);',
      'expect(app.shows("id:wrap-task-remote >> text:build-box")).toBe(true);',
      'expect(app.layout("id:desktop-task-source-device-swarm_task").width).toBeGreaterThan(0);',
      'expect(app.layout("id:desktop-task-source-device-rem_task").width).toBeGreaterThan(0);',
      // Row heights stay unchanged compared to plain single-machine rows.
      'const hLocalTask = app.layout("id:wrap-task-local").height;',
      'expect(Math.abs(app.layout("id:wrap-task-swarm").height - hLocalTask)).toBeLessThanOrEqual(1);',
      'expect(Math.abs(app.layout("id:wrap-task-remote").height - hLocalTask)).toBeLessThanOrEqual(1);',
      // Pinned remote row shows compact source device name with identical height.
      'await app.waitFor("id:desktop-session-source-device-pin_rem");',
      'expect(app.shows("id:wrap-pin-remote >> text:build-box")).toBe(true);',
      'expect(Math.abs(app.layout("id:wrap-pin-remote").height - app.layout("id:wrap-pin-local").height)).toBeLessThanOrEqual(1);',
      // Project rows reserve the title and branch lines for session details.
      'expect(app.shows("id:desktop-session-source-device-tree_swarm")).toBe(false);',
      'expect(app.shows("id:wrap-tree-swarm >> text:Mac Studio")).toBe(false);',
      'expect(Math.abs(app.layout("id:wrap-tree-swarm").height - app.layout("id:wrap-tree-local").height)).toBeLessThanOrEqual(1);',
      'expect(app.shows("id:desktop-session-source-device-tree_swarm_branch")).toBe(false);',
      'expect(app.shows("id:wrap-tree-swarm-branch >> text:Linux Dev")).toBe(false);',
      // Existing click interaction still opens the session cleanly.
      'await app.press("id:desktop-session-row-swarm_task");',
      'await app.waitFor("text:swarm_task");',
    ].join('\n');

    const result = spawnSync(nshBin, ['test', 'session-source-device-desktop.fixture.tsx'], {
      cwd: directory,
      input: steps,
      encoding: 'utf8',
      timeout: 45000,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, (result.stdout + result.stderr).slice(-6000)).toBe(0);
  }, 60000);

  it('renders compact source device names on mobile/wide task cards, pinned subtitles, and remote cards with consistent device labels and preserved heights', () => {
    const steps = [
      // Single-machine tasks retain the same label placement.
      'await app.waitFor("id:projects-task-mob_plain");',
      'await app.waitFor("id:projects-task-source-device-mob_plain");',
      'await app.waitFor("id:projects-task-source-device-wide_plain");',
      'await app.waitFor("id:projects-pinned-session-source-device-pin_loc");',
      // Cross-device Swarm & remote mobile task cards show compact source device names with identical height.
      'await app.waitFor("id:projects-task-source-device-mob_swarm");',
      'await app.waitFor("id:projects-task-source-device-mob_rem");',
      'expect(app.shows("id:wrap-mob-swarm >> text:Mac Studio")).toBe(false);',
      'expect(app.shows("id:wrap-mob-swarm >> text:This device") || app.shows("id:wrap-mob-swarm >> text:本机")).toBe(true);',
      'expect(app.shows("id:wrap-mob-rem >> text:Svrkit C++")).toBe(true);',
      'const hMobPlain = app.layout("id:wrap-mob-plain").height;',
      'expect(Math.abs(app.layout("id:wrap-mob-swarm").height - hMobPlain)).toBeLessThanOrEqual(1);',
      'expect(Math.abs(app.layout("id:wrap-mob-rem").height - hMobPlain)).toBeLessThanOrEqual(1);',
      // Deduplicates when legacy project label already includes "· Svrkit C++".
      'await app.waitFor("id:projects-task-source-device-mob_dedup");',
      // Wide-sidebar compact task card shows compact source device name with identical height.
      'await app.waitFor("id:projects-task-source-device-wide_swarm");',
      'expect(app.shows("id:wrap-wide-swarm >> text:Linux Dev")).toBe(false);',
      'expect(app.shows("id:wrap-wide-swarm >> text:This device") || app.shows("id:wrap-wide-swarm >> text:本机")).toBe(true);',
      'expect(Math.abs(app.layout("id:wrap-wide-swarm").height - app.layout("id:wrap-wide-plain").height)).toBeLessThanOrEqual(1);',
      // Pinned subtitle shows compact source device name without increasing line height.
      'await app.waitFor("id:projects-pinned-session-source-device-pin_swarm");',
      'expect(app.shows("id:wrap-pin-sub-swarm >> text:This device") || app.shows("id:wrap-pin-sub-swarm >> text:本机")).toBe(true);',
      'expect(Math.abs(app.layout("id:wrap-pin-sub-swarm").height - app.layout("id:wrap-pin-sub-plain").height)).toBeLessThanOrEqual(1);',
      // Remote pinned row shows compacted SSH host name.
      'await app.waitFor("id:projects-pinned-session-source-device-rem_pin_1");',
      'expect(app.shows("id:wrap-rem-pinned >> text:build-box")).toBe(true);',
      // The remote project header owns the machine label.
      'await app.waitFor("id:projects-remote-session-rp1-rem_tree_same");',
      'expect(app.shows("id:projects-remote-session-source-device-rp1-rem_tree_same")).toBe(false);',
      'expect(app.shows("id:projects-remote-session-source-device-rp1-rem_tree_diff")).toBe(false);',
      'expect(app.shows("id:wrap-rem-tree >> text:GPU Box")).toBe(false);',
      // Tap interaction on cross-device mobile task card remains intact.
      'await app.press("id:projects-task-mob_swarm");',
      'await app.waitFor("text:mob_swarm");',
    ].join('\n');

    const result = spawnSync(nshBin, ['test', 'session-source-device-mobile.fixture.tsx'], {
      cwd: directory,
      input: steps,
      encoding: 'utf8',
      timeout: 45000,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, (result.stdout + result.stderr).slice(-6000)).toBe(0);
  }, 60000);
});
