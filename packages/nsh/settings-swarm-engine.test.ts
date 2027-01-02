import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const EXTRA_CAPS = ['swarm.fixture.mode', 'swarm.fixture.calls', 'desktop.remoteDesktop.status', 'desktop.ssh.saved', 'desktop.ssh.deploy'];
const FIXTURE_RECOVERY_BUNDLE =
  'YR1:alice:net-personal:1:a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const FIXTURE_INVITE = `yuri://login?issuer=${'a'.repeat(64)}&ticket=${'c'.repeat(64)}`;

test('a fresh computer can retry with a self-hosted URL after trial registration fails', () => {
  const result = runSettingsEngineFixture(root, 'settings-swarm-fixture.tsx', 'tests/settings-swarm-host.js', [
    'await app.setViewport(1180, 820);',
    'await app.press("id:swarm-fixture-mode-fresh");',
    'await app.press("id:swarm-fixture-open-wide");',
    'await app.waitFor("id:swarm-sync-trial");',
    'expect(app.texts()).toContain("One private network, no central device");',
    'expect(app.texts().some(text => text.includes("share model settings") && text.includes("assign tasks"))).toBe(true);',
    'await app.press("id:swarm-sync-trial");',
    'await app.waitFor("id:settings-swarm-feedback");',
    'expect(app.shows("id:swarm-copy-enrollment")).toBe(false);',
    'await app.type("id:settings-swarm-auth-invite", "https://tandem.example.test/profile.json");',
    'await app.press("id:settings-swarm-auth-submit");',
    'await app.waitFor("id:swarm-copy-enrollment");',
  ], 40000, EXTRA_CAPS, 'macos');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 45000);

test('the free node opens a compact dialog and copying closes it without another confirmation', () => {
  const result = runSettingsEngineFixture(root, 'settings-swarm-fixture.tsx', 'tests/settings-swarm-host.js', [
    'await app.setViewport(1180, 820);',
    'await app.press("id:swarm-fixture-open-wide");',
    'await app.waitFor("id:swarm-sync-trial");',
    'await app.press("id:swarm-sync-trial");',
    'await app.waitFor("id:swarm-copy-enrollment");',
    'expect(app.layout("id:swarm-enrollment-receipt").width).toBeLessThanOrEqual(400);',
    'expect(app.shows("id:swarm-enrollment-done")).toBe(false);',
    'expect(app.shows("id:swarm-copy-backup")).toBe(false);',
    'const credential = app.value("id:swarm-copy-enrollment-input");',
    'await app.press("id:swarm-copy-enrollment");',
    'await app.waitUntil(() => app.clipboard().startsWith("https://tandem.example.test "));',
    'expect(app.clipboard().endsWith(" net-" + "d".repeat(32))).toBe(true);',
    'expect(credential === app.clipboard()).toBe(true);',
    'await app.waitFor("id:swarm-enrollment-receipt", {state:"gone"});',
    'await app.waitFor("id:settings-swarm-account-summary");',
    'expect(app.shows("id:swarm-copy-enrollment")).toBe(false);',
    'expect(app.shows("id:swarm-sync-trial")).toBe(false);',
  ], 40000, EXTRA_CAPS, 'macos');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 45000);

test('desktop adds a device by invitation or explicit SSH deployment from a saved host', () => {
  const result = runSettingsEngineFixture(root, 'settings-swarm-fixture.tsx', 'tests/settings-swarm-host.js', [
    'await app.setViewport(1100, 850);',
    'await app.press("id:swarm-fixture-open-wide");',
    'await app.waitFor("id:settings-swarm-auth-invite");',
    'expect(app.shows("id:swarm-device-add")).toBe(false);',
    `await app.type("id:settings-swarm-auth-invite", ${JSON.stringify(FIXTURE_INVITE)});`,
    'await app.press("id:settings-swarm-auth-submit");',
    'await app.waitFor("id:swarm-device-add");',
    'expect(app.shows("id:swarm-add-ssh")).toBe(false);',
    'await app.press("id:swarm-device-add");',
    'await app.waitFor("id:swarm-add-ssh");',
    'expect(app.shows("id:settings-swarm-invite-create")).toBe(true);',
    'await app.press("id:swarm-add-ssh");',
    'await app.waitFor("id:swarm-ssh-saved-0");',
    'expect(app.enabled("id:swarm-deploy")).toBe(false);',
    'await app.press("id:swarm-ssh-saved-0");',
    'expect(app.value("id:swarm-ssh-host")).toBe("build.example.test");',
    'await app.press("id:swarm-ssh-advanced");',
    'await app.waitFor("id:swarm-ssh-port");',
    'expect(app.value("id:swarm-ssh-port")).toBe("2222");',
    'await app.clear("id:swarm-ssh-port");',
    'await app.type("id:swarm-ssh-port", "99999");',
    'expect(app.enabled("id:swarm-deploy")).toBe(false);',
    'await app.clear("id:swarm-ssh-port");',
    'await app.type("id:swarm-ssh-port", "2200");',
    'await app.press("id:swarm-deploy");',
    'await app.waitFor("id:swarm-ssh-dialog", {state:"gone"});',
    'await app.press("id:swarm-device-add");',
    'await app.waitFor("id:settings-swarm-invite-create");',
    'await app.press("id:settings-swarm-invite-create");',
    'await app.waitFor("id:settings-swarm-invite-qr");',
  ], 45000, EXTRA_CAPS, 'macos');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 55000);

test('desktop checks node versions and waits for each restart before updating the next available node', () => {
  const result = runSettingsEngineFixture(root,'settings-swarm-fixture.tsx','tests/settings-swarm-host.js',[
    'await app.setViewport(1180, 900);',
    'await app.press("id:swarm-fixture-open-wide");',
    'await app.waitFor("id:settings-swarm-auth-invite");',
    'const input = app.layout("id:settings-swarm-auth-invite");',
    'const free = app.layout("id:swarm-sync-trial");',
    'const submit = app.layout("id:settings-swarm-auth-submit");',
    'expect(Math.abs(input.y + input.height / 2 - submit.y - submit.height / 2)).toBeLessThanOrEqual(1);',
    'expect(Math.abs(free.y + free.height / 2 - submit.y - submit.height / 2)).toBeLessThanOrEqual(1);',
    'expect(free.x).toBeGreaterThanOrEqual(input.x + input.width);',
    'expect(submit.x).toBeGreaterThanOrEqual(free.x + free.width);',
    'expect(submit.x - free.x - free.width).toBeLessThanOrEqual(10);',
    'expect(app.layout("id:swarm-sync-self-host").y).toBeGreaterThanOrEqual(input.y + input.height);',
    `await app.type("id:settings-swarm-auth-invite", ${JSON.stringify(FIXTURE_INVITE)});`,
    'await app.press("id:settings-swarm-auth-submit");',
    'await app.waitFor("id:settings-swarm-device-dev-self");',
    'expect(app.texts()).not.toContain("wss://relay.example.test/v1/relay/service-v1");',
    'await app.waitFor("id:swarm-update-tag-dev-desk");',
    'await app.waitFor("id:swarm-update-tag-dev-linux");',
    'expect(app.shows("id:swarm-tab-updates")).toBe(false);',
    'expect(app.shows("id:swarm-check")).toBe(false);',
    'expect(app.shows("id:swarm-update-tag-dev-self")).toBe(false);',
    'expect(app.shows("id:swarm-update-tag-dev-offline")).toBe(false);',
    'expect(app.shows("id:swarm-update-tag-dev-current")).toBe(false);',
    'expect(app.texts().filter(t => t === "Update available")).toHaveLength(2);',
    'await app.press("id:settings-swarm-device-expand-dev-self");',
    'await app.waitFor("id:settings-swarm-local-access");',
    'await app.press("id:settings-swarm-local-access");',
    'await app.waitFor("text:Read-only");',
    'await app.press("text:Read-only");',
    'await app.waitFor("text:Permissions saved");',
    'await app.waitFor("id:desktop-remote-desktop-enable-switch");',
    'expect(app.shows("id:desktop-remote-desktop-lock-switch")).toBe(true);',
    'await app.press("id:settings-swarm-device-expand-dev-desk");',
    'expect(app.shows("id:desktop-remote-desktop-enable-switch")).toBe(false);',
    'await app.waitFor("id:swarm-desktop-dev-desk-inst-desk");',
    'expect(app.shows("id:swarm-desktop-dev-desk-disabled")).toBe(false);',
    'expect(app.shows("id:swarm-desktop-dev-linux-inst-linux")).toBe(false);',
    'await app.press("id:settings-swarm-device-expand-dev-desk");',
    'await app.press("id:swarm-update");',
    'await app.waitFor("id:swarm-update", { state: "gone" });',
    'expect(app.shows("id:swarm-update-tag-dev-desk")).toBe(false);',
    'expect(app.shows("id:swarm-update-tag-dev-linux")).toBe(false);',
    'expect(app.shows("id:settings-swarm-device-dev-self")).toBe(true);',
    'await app.press("id:swarm-fixture-audit");',
    'await app.waitUntil(() => app.texts().some(t => t.includes("/nodes/update")));',
    'const rows = JSON.parse(app.texts().find(t => t.includes("/nodes/update"))).calls.filter(c=>c.path.includes("/nodes/")).map(c=>[c.path.split("/").pop(),c.body.targets.length,c.body.targets[0].deviceId]);',
    'expect(rows).toEqual([["check",3,"dev-desk"],["update",1,"dev-desk"],["check",1,"dev-desk"],["update",1,"dev-linux"],["check",1,"dev-linux"]]);',
  ],60_000,EXTRA_CAPS,'macos');
  expect(result.status,result.stdout + result.stderr).toBe(0);
},75_000);

test('SettingsSwarm single-page account & devices flow, invite/recovery isolation, on-demand secondary views, and honest sync state', () => {
  const result = runSettingsEngineFixture(
    root,
    'settings-swarm-fixture.tsx',
    'tests/settings-swarm-host.js',
    [
      'await app.setViewport(390, 844);',
      'await app.waitFor("id:settings-nav-swarm");',
      'await app.press("id:settings-nav-swarm");',

      'await app.waitFor("id:settings-swarm-auth-invite");',
      'expect(app.layout("id:swarm-sync-art").width).toBeGreaterThan(260);',
      'expect(app.shows("id:swarm-sync-security")).toBe(true);',
      'expect(app.shows("id:settings-swarm-auth-mode-register")).toBe(false);',
      `await app.type("id:settings-swarm-auth-invite", ${JSON.stringify(FIXTURE_RECOVERY_BUNDLE)});`,
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("text:Invalid login credential. Check that you copied it in full.");',
      'await app.clear("id:settings-swarm-auth-invite");',
      `await app.type("id:settings-swarm-auth-invite", ${JSON.stringify(FIXTURE_INVITE)});`,
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-join-pending-card");',
      'expect(app.shows("id:settings-swarm-claim-decision")).toBe(false);',
      'expect(app.shows("id:settings-swarm-join-pending-cancel")).toBe(false);',

      // Signed-in main page: concise account row + Copy invite, no raw internal IDs, no raw service list
      'await app.waitFor("id:settings-swarm-account-summary");',
      'expect(app.shows("id:swarm-sync-art")).toBe(false);',
      'await app.waitFor("id:settings-swarm-invite-create");',
      'const mainTexts = app.texts().join("\\n");',
      'expect(mainTexts).toContain("alice");',
      'expect(app.shows("id:settings-swarm-tab-sync")).toBe(false);',
      'expect(app.shows("id:settings-swarm-tab-config")).toBe(false);',
      'expect(mainTexts).toContain("Network monitor");',
      'expect(mainTexts).toContain("https://tandem.example.test");',
      'expect(mainTexts).not.toContain("Relay address");',
      'expect(mainTexts).not.toContain("wss://relay.example.test/v1/relay/service-v1");',
      'expect(app.texts()).not.toContain("Add device");',
      'expect(mainTexts).not.toContain("net-personal");',
      'expect(mainTexts).not.toContain("dev-self");',
      'expect(mainTexts).not.toContain("inst-self");',
      'expect(mainTexts).not.toContain("jr-phone-1");',
      'expect(mainTexts).not.toContain("issuer-tandem");',
      'expect(mainTexts).not.toContain("future-service");',

      // On-demand loading: entering Account & Devices has NOT fetched services/traffic/sync/config yet
      'await app.press("id:swarm-fixture-audit");',
      'await app.waitUntil(() => app.texts().some(t => t.includes("/api/yuri/swarm/account/pending")));',
      'const initialAudit = app.texts().find(t => t.includes("/api/yuri/swarm/status")) || "";',
      'expect(initialAudit).not.toContain("/api/yuri/swarm/services");',
      'expect(initialAudit).not.toContain("/api/yuri/swarm/traffic");',
      'expect(initialAudit).not.toContain("/api/yuri/swarm/sync/status");',
      'expect(initialAudit).not.toContain("/api/yuri/swarm/config");',

      // Approve pending device shown by display name only
      'await app.waitFor("id:settings-swarm-pending-jr-phone-1");',
      'await app.press("id:settings-swarm-approve-jr-phone-1");',
      'await app.waitFor("id:settings-swarm-pending-jr-phone-1", { state: "gone" });',
      'await app.waitFor("id:settings-swarm-device-dev-phone");',

      // Signed-in login invitation: create one-time QR, copy yuri://login link, expire -> copy disabled, refresh -> new ticket
      'await app.press("id:swarm-fixture-short-ttl");',
      'await app.waitFor("id:settings-swarm-invite-create");',
      'await app.press("id:settings-swarm-invite-create");',
      'await app.waitFor("id:settings-swarm-invite-qr");',
      'await app.waitFor("id:swarm-mobile-download");',
      'await app.waitFor("id:swarm-mobile-app-icon");',
      'await app.waitFor("id:swarm-mobile-download-qr");',
      'expect(app.layout("id:swarm-mobile-download-qr").width).toBeLessThan(app.layout("id:settings-swarm-invite-qr").width);',
      'expect(app.texts()).toContain("iOS");',
      'expect(app.texts()).toContain("Android");',
      'expect(app.shows("id:settings-swarm-invite-refresh")).toBe(false);',
      'expect(app.layout("id:swarm-mobile-download").height).toBeLessThan(90);',
      'await app.press("id:settings-swarm-invite-copy");',
      'await app.waitUntil(() => app.clipboard().startsWith("yuri://login?issuer="));',
      'const firstLoginLink = app.clipboard();',
      'expect(app.value("id:settings-swarm-invite-copy-input") === firstLoginLink).toBe(true);',
      'await app.waitFor("id:settings-swarm-invite-expired");',
      'expect(app.shows("id:settings-swarm-invite-copy")).toBe(false);',
      'await app.press("id:settings-swarm-invite-refresh");',
      'await app.waitFor("id:settings-swarm-invite-qr");',
      'await app.press("id:settings-swarm-invite-copy");',
      'await app.waitUntil(() => app.clipboard().startsWith("yuri://login?issuer=") && app.clipboard() !== firstLoginLink);',
      'await app.press("id:swarm-invite-close");',
      'await app.waitFor("id:settings-swarm-invite-qr", {state:"gone"});',

      'await app.press("id:swarm-profile-dev-desk");',
      'await app.waitFor("id:swarm-profile-dialog");',
      'expect(app.shows("id:settings-swarm-service-dev-desk-clipboard")).toBe(false);',
      'await app.type("id:swarm-profile-name", "GPU Studio");',
      'await app.type("id:swarm-profile-description", "CUDA build machine");',
      'await app.press("id:swarm-profile-save");',
      'await app.waitFor("text:GPU Studio");',
      'await app.waitFor("id:swarm-profile-save", {state:"gone"});',
      'await app.press("id:swarm-profile-dev-desk");',
      'await app.waitFor("id:swarm-profile-description");',
      'expect(app.value("id:swarm-profile-description")).toBe("CUDA build machine");',
      'await app.clear("id:swarm-profile-name");',
      'await app.press("id:swarm-profile-cancel");',
      'await app.waitFor("id:swarm-profile-dialog", {state:"gone"});',
      'expect(app.texts()).toContain("GPU Studio");',
      'await app.press("id:swarm-profile-dev-desk");',
      'await app.waitFor("id:swarm-profile-close");',
      'await app.press("id:swarm-profile-close");',
      'await app.press("id:settings-swarm-device-expand-dev-desk");',
      'await app.waitFor("id:settings-swarm-revoke-dev-desk");',
      'expect(app.shows("id:settings-swarm-service-dev-desk-clipboard")).toBe(false);',
      'expect(app.shows("id:settings-swarm-access-dev-desk")).toBe(false);',
      'expect(app.shows("id:settings-swarm-local-access")).toBe(false);',

      // Secondary view: Services & Traffic (on-demand refreshSection("services")) + back to account
      'await app.press("id:settings-swarm-tab-services");',
      'await app.waitFor("id:settings-swarm-tab-account");',
      'await app.waitFor("id:swarm-network-rates");',
      'expect(app.shows("id:settings-swarm-offer-provider-dev-desk")).toBe(false);',
      'await app.waitFor("text:9.4 KB/s");',
      'await app.waitFor("text:2.0 KB/s");',
      'expect(app.texts().join("\\n")).toContain("Source changed");',
      'expect(app.texts().join("\\n")).toContain("Gaps 2");',
      'expect(app.texts().join("\\n")).toContain("Staged 4.0 KB");',
      'await app.press("id:swarm-toggle-timeline");',
      'expect(app.texts().filter(t => t.startsWith("#1.1") || t.startsWith("#2.2")).map(t => t.split(" · ")[1])).toEqual(["+110 ms", "+150 ms", "+220 ms", "+350 ms", "+180 ms"]);',
      'expect(app.texts().join("\\n")).toContain("Source disconnected");',
      'expect(app.texts().join("\\n")).toContain("Waiting for the other device to confirm");',
      'expect(app.texts().join("\\n")).not.toContain("private_wait");',
      'await app.press("id:swarm-toggle-timeline");',
      'await app.press("id:swarm-copy-diagnostics");',
      'await app.waitUntil(() => app.clipboard().includes("yuri.swarm.diagnostics/1"));',
      'expect(JSON.parse(app.clipboard()).timeline[0].gaps).toBe(2);',
      'await app.press("id:swarm-network-filter-relay");',
      'expect(app.shows("id:settings-swarm-traffic-row-call-1")).toBe(false);',
      'await app.press("id:swarm-network-filter-direct");',
      'await app.press("id:swarm-network-services");',
      'await app.waitFor("id:settings-swarm-offer-provider-dev-desk");',
      'expect(app.texts()).not.toContain("provider");',
      'await app.waitFor("id:settings-swarm-traffic-row-call-1");',
      'await app.press("id:settings-swarm-traffic-row-call-1");',
      'await app.waitFor("id:settings-swarm-traffic-detail-call-1");',
      'expect(app.texts().join("\\n")).toContain("First byte: 140 ms");',
      'expect(app.texts().join("\\n")).toContain("Route changed");',
      'expect(app.texts().join("\\n")).toContain("RTT 31 ms");',
      'expect(app.texts().join("\\n")).toContain("Stale sample");',
      'const routes = app.texts().join("\\n");',
      'for (const label of ["Lower latency", "High confidence", "No relay exit available", "Switch threshold not met"]) expect(routes).toContain(label);',
      'for (const code of ["lower_rtt", "no_exit", "hold_down", "private_reason", "private_decision", "private_confidence"]) expect(routes).not.toContain(code);',
      'await app.press("id:settings-swarm-tab-account");',
      'await app.waitFor("id:settings-swarm-account-summary");',

      // Secondary view: Sync (honest error/incomplete state: never shows Up to date or raw error code)
      'await app.press("id:settings-swarm-device-expand-dev-self");',
      'expect(app.shows("id:settings-swarm-local-access")).toBe(false);',
      'await app.press("id:settings-swarm-tab-sync");',
      'await app.waitFor("id:settings-swarm-sync-now");',
      'await app.waitFor("id:settings-swarm-scope-config");',
      'const syncErrorTexts = app.texts().join("\\n");',
      'expect(syncErrorTexts).not.toContain("Up to date");',
      'expect(syncErrorTexts).not.toContain("E_SYNC_PEER_UNREACHABLE");',
      'await app.waitFor("id:settings-swarm-sync-relay-transit-off");',
      'await app.press("id:settings-swarm-sync-relay-transit-off");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-sync-relay-transit-off").checked === "true");',
      'await app.press("id:settings-swarm-sync-now");',
      'await app.waitFor("text:Up to date");',
      'await app.press("id:settings-swarm-tab-account");',
      'await app.waitFor("id:settings-swarm-account-summary");',

      // Secondary view: Shared Config (JSONC editor hidden until settings-swarm-config-edit is pressed)
      'await app.press("id:settings-swarm-tab-config");',
      'await app.waitFor("id:swarm-config-file");',
      'expect(app.shows("id:settings-swarm-config-edit")).toBe(false);',
      'await app.press("id:swarm-config-file");',
      'await app.waitFor("id:settings-swarm-config-edit");',
      'expect(app.shows("id:settings-swarm-config-editor")).toBe(false);',
      'await app.press("id:settings-swarm-config-edit");',
      'await app.waitFor("id:settings-swarm-config-editor");',
      'await app.press("id:settings-swarm-config-reconcile");',
      'await app.waitFor("id:settings-swarm-secret-provider-work");',
      'expect(app.accessibility("id:settings-swarm-secret-grant-provider-work-dev-desk").disabled).toBe(true);',
      'await app.type("id:settings-swarm-secret-input-provider-work", "sk-fixture-secret-hidden");',
      'await app.press("id:settings-swarm-secret-save-provider-work");',
      'await app.waitFor("text:Stored v1");',
      'expect(app.texts().join("\\n")).not.toContain("sk-fixture-secret-hidden");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-secret-grant-provider-work-dev-desk").disabled !== true);',
      'await app.press("id:settings-swarm-secret-grant-provider-work-dev-desk");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-secret-grant-provider-work-dev-desk").checked === "true");',
      'await app.press("id:settings-swarm-secret-grant-provider-work-dev-desk");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-secret-grant-provider-work-dev-desk").checked === "false");',
      'await app.press("id:settings-swarm-config-import-preview");',
      'await app.waitFor("id:settings-swarm-import-item-native:provider:work");',
      'await app.press("id:settings-swarm-config-import-apply");',
      'await app.press("id:settings-swarm-tab-account");',
      'await app.waitFor("id:settings-swarm-sign-out");',

      'app.onDialog(d => d.buttons[1]);',
      'await app.press("id:settings-swarm-sign-out");',
      'await app.waitFor("id:settings-swarm-auth-invite");',
      'expect(app.value("id:settings-swarm-auth-invite")).toBe("");',

      // Verify exact API calls recorded by Host
      'await app.press("id:swarm-fixture-audit");',
      'await app.waitUntil(() => app.texts().some(t => t.includes("/api/yuri/swarm/account/claimDecision")));',
      'const audit = app.texts().find(t => t.includes("/api/yuri/swarm/account/claimDecision")) || "";',
      'expect(audit).not.toContain("/api/yuri/swarm/account/register");',
      'expect(audit).toContain("/api/yuri/swarm/account/redeemLoginTicket");',
      'expect(audit).not.toContain("/api/yuri/swarm/account/recover");',
      'expect(audit).toContain("\\"joinRequestId\\":\\"jr-phone-1\\"");',
      'expect(audit).toContain("\\"expectedEpoch\\":2");',
      'expect(audit).not.toContain("/api/yuri/swarm/permissions");',
      'expect(audit).toContain("/api/yuri/swarm/traffic");',
      'expect(audit).toContain("/api/yuri/swarm/provider/traffic");',
      'expect(audit).toContain("/api/yuri/swarm/config/file/reconcile");',
      'expect(audit).toContain("/api/yuri/swarm/config/providers");',
      'expect(audit).toContain("/api/yuri/swarm/config/secrets");',
      'expect(audit).toContain("/api/yuri/swarm/config/secrets/grants");',
      'expect(audit).toContain("\\"action\\":\\"revoke\\"");',
      'expect(audit).toContain("/api/yuri/swarm/config/native-import/apply");',
      'expect(audit).not.toContain("/api/yuri/swarm/migration");',
    ],
    60_000,
    EXTRA_CAPS,
    'ios',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('wide/desktop viewport renders clean unavailable state without empty secondary entries', () => {
  const result = runSettingsEngineFixture(
    root,
    'settings-swarm-fixture.tsx',
    'tests/settings-swarm-host.js',
    [
      'await app.setViewport(1180, 820);',
      'await app.press("id:swarm-fixture-mode-unavailable");',
      'await app.press("id:swarm-fixture-open-wide");',
      'await app.waitFor("id:wide-settings-nav-swarm");',
      'await app.waitFor("text:Unavailable");',
      'await app.waitFor("id:swarm-sync-self-host");',
      'expect(app.shows("id:settings-swarm-auth-invite")).toBe(false);',
      'expect(app.texts()).not.toContain("Swarm disabled");',
      'expect(app.shows("id:settings-swarm-tab-services")).toBe(false);',
      'expect(app.shows("id:settings-swarm-tab-sync")).toBe(false);',
      'expect(app.shows("id:settings-swarm-tab-config")).toBe(false);',
    ],
    60_000,
    EXTRA_CAPS,
    'macos',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('signed-out SettingsSwarm validates pasted login link, submits once without an intermediate dialog, and enters pending approval flow', () => {
  const validLoginLink = `yuri://login?issuer=${'a'.repeat(64)}&ticket=${'c'.repeat(64)}`;
  const result = runSettingsEngineFixture(
    root,
    'settings-swarm-fixture.tsx',
    'tests/settings-swarm-host.js',
    [
      'await app.setViewport(1180, 820);',
      'await app.press("id:swarm-fixture-open-wide");',
      'await app.waitFor("id:settings-swarm-auth-invite");',

      // Rejects legacy yuri://connect link cleanly without calling redeemLoginTicket
      'expect(app.shows("id:swarm-sync-trial")).toBe(true);',
      'expect(app.shows("id:swarm-sync-help")).toBe(false);',
      'expect(app.shows("id:swarm-sync-self-host")).toBe(true);',
      'expect(app.texts().join(" ")).toContain("your own public node");',
      'await app.type("id:settings-swarm-auth-invite", "https://directory.example.test?password=invalid");',
      'expect(app.enabled("id:swarm-sync-trial")).toBe(false);',
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("text:Invalid login credential. Check that you copied it in full.");',
      'await app.type("id:settings-swarm-auth-invite", "yuri://connect?v=2&p=legacy");',
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("text:Invalid login credential. Check that you copied it in full.");',
      'expect(app.shows("id:settings-swarm-login-confirm-card")).toBe(false);',

      // Verify ZERO redeemLoginTicket requests after invalid input
      'await app.press("id:swarm-fixture-audit");',
      'await app.waitUntil(() => app.texts().some(t => t.includes("/api/yuri/swarm/status")));',
      'const beforeAudit = app.texts().find(t => t.includes("/api/yuri/swarm/status")) || "";',
      'expect(beforeAudit).not.toContain("/api/yuri/swarm/account/redeemLoginTicket");',

      // Valid yuri://login link goes directly to approval on submit
      'await app.clear("id:settings-swarm-auth-invite");',
      `await app.type("id:settings-swarm-auth-invite", ${JSON.stringify(validLoginLink)});`,
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-join-pending-card");',
      'expect(app.shows("text:jr-ticket-join")).toBe(false);',
      'expect(app.shows("id:settings-swarm-claim-decision")).toBe(false);',
      'await app.waitFor("id:settings-swarm-account-summary");',
    ],
    60_000,
    EXTRA_CAPS,
    'macos',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

function applyHostConfigSteps(payload: Record<string, unknown>): string[] {
  return [
    'await app.clear("id:swarm-fixture-config");',
    `await app.type("id:swarm-fixture-config", ${JSON.stringify(JSON.stringify(payload))});`,
    'await app.press("id:swarm-fixture-apply");',
  ];
}

test('desktop keeps login hidden during offline recovery and restores account details automatically', () => {
  const result = runSettingsEngineFixture(root, 'settings-swarm-fixture.tsx', 'tests/settings-swarm-host.js', [
    'await app.setViewport(1180, 820);',
    ...applyHostConfigSteps({ accountState: 'offline' }),
    'await app.press("id:swarm-fixture-open-wide");',
    'await app.waitFor("text:Reconnecting");',
    'expect(app.shows("id:settings-swarm-auth-invite")).toBe(false);',
    'expect(app.shows("id:swarm-sync-trial")).toBe(false);',
    ...applyHostConfigSteps({ accountState: 'active' }),
    'await app.waitFor("id:settings-swarm-account-summary", { timeout: 8000 });',
    'expect(app.shows("id:settings-swarm-auth-invite")).toBe(false);',
  ], 60_000, EXTRA_CAPS, 'macos');
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('desktop restores pending approval from /status, keeps Back to sign in steady across claim polling, preserves request on cancel failure, and returns to login on success', () => {
  const result = runSettingsEngineFixture(
    root,
    'settings-swarm-fixture.tsx',
    'tests/settings-swarm-host.js',
    [
      'await app.setViewport(1180, 820);',
      ...applyHostConfigSteps({
        accountState: 'pending',
        pendingJoinRequestId: 'jr-restored-secret',
        claimBehavior: 'pending',
        cancelJoinBehavior: 'fail',
      }),
      'await app.press("id:swarm-fixture-open-wide");',
      'await app.waitFor("id:settings-swarm-join-pending-card");',
      'await app.waitFor("id:settings-swarm-join-pending-cancel");',
      'expect(app.shows("id:settings-swarm-auth-invite")).toBe(false);',
      'expect(app.texts().join("\\n")).not.toContain("jr-restored-secret");',
      'expect(app.texts().join("\\n")).toContain("Waiting for approval");',
      'expect(app.texts().join("\\n")).toContain("Back to sign in");',
      'const pendingRow = app.layout("id:settings-swarm-join-pending-card");',
      'const cancelBtn = app.layout("id:settings-swarm-join-pending-cancel");',
      'expect(cancelBtn.x).toBeGreaterThan(pendingRow.x);',
      'expect(Math.abs(cancelBtn.y + cancelBtn.height / 2 - (pendingRow.y + pendingRow.height / 2))).toBeLessThanOrEqual(8);',

      // Wait for at least one background claimDecision poll and verify Back to sign in stays enabled (no polling flicker)
      'await app.waitUntil(async () => { await app.press("id:swarm-fixture-audit"); return app.texts().some(t => t.includes("/api/yuri/swarm/account/claimDecision")); }, { timeout: 6000 });',
      'expect(app.shows("id:settings-swarm-join-pending-card")).toBe(true);',
      'expect(app.enabled("id:settings-swarm-join-pending-cancel")).toBe(true);',

      // Cancel failure preserves pending join request
      'await app.press("id:settings-swarm-join-pending-cancel");',
      'await app.waitFor("id:settings-swarm-feedback");',
      'expect(app.shows("id:settings-swarm-join-pending-card")).toBe(true);',
      'expect(app.shows("id:settings-swarm-auth-invite")).toBe(false);',

      // Cancel success clears pending state and returns to login form
      ...applyHostConfigSteps({ cancelJoinBehavior: 'ok' }),
      'await app.press("id:settings-swarm-join-pending-cancel");',
      'await app.waitFor("id:settings-swarm-auth-invite");',
      'expect(app.shows("id:settings-swarm-join-pending-card")).toBe(false);',
      'await app.press("id:swarm-fixture-audit");',
      'await app.waitUntil(() => app.texts().some(t => t.includes("/api/yuri/swarm/account/cancelJoin")));',
      'const cancelAudit = app.texts().find(t => t.includes("/api/yuri/swarm/account/cancelJoin")) || "";',
      'expect(cancelAudit).toContain("\\"joinRequestId\\":\\"jr-restored-secret\\"");',
    ],
    60_000,
    EXTRA_CAPS,
    'macos',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('SettingsSwarm shows mirrorReady merging on self and peer devices, keeps pause/error visible, never fakes sync success, and refreshes automatically when ready', () => {
  const result = runSettingsEngineFixture(
    root,
    'settings-swarm-fixture.tsx',
    'tests/settings-swarm-host.js',
    [
      'await app.setViewport(1180, 860);',
      ...applyHostConfigSteps({
        accountState: 'active',
        pendingRequests: [],
        selfMirrorReady: false,
        peerMirrorReady: { 'dev-desk': false },
        triggerBehavior: 'fakeSyncedNotReady',
        syncOverride: {
          state: 'paused',
          paused: true,
          mirrorReady: false,
          missingSources: [],
          scopes: [{ scope: 'catalog', label: 'Catalog', state: 'synced', appliedEntries: 10, totalEntries: 10 }],
        },
      }),
      'await app.press("id:swarm-fixture-open-wide");',
      'await app.waitFor("id:settings-swarm-device-dev-self");',
      'await app.waitFor("id:settings-swarm-device-syncing-dev-self");',
      'await app.waitFor("id:settings-swarm-device-syncing-dev-desk");',
      'expect(app.shows("id:settings-swarm-device-syncing-dev-linux")).toBe(false);',
      'expect(app.shows("id:settings-swarm-device-syncing-dev-offline")).toBe(false);',
      'expect(app.texts().join("\\n")).toContain("Merging projects and sessions");',

      // Expand self device and open Sync page
      'await app.press("id:settings-swarm-device-expand-dev-self");',
      'await app.waitFor("id:settings-swarm-tab-sync");',
      'await app.press("id:settings-swarm-tab-sync");',
      'await app.waitFor("id:settings-swarm-sync-status-pill");',

      // Paused must remain visible even when mirrorReady === false
      'expect(app.texts().join("\\n")).toContain("Paused");',
      'expect(app.texts().join("\\n")).not.toContain("Up to date");',

      // Resume into an error scope with mirrorReady === false -> Error must remain visible
      ...applyHostConfigSteps({
        syncOverride: {
          state: 'syncing',
          paused: false,
          mirrorReady: false,
          missingSources: [],
          scopes: [{ scope: 'config', label: 'Config', state: 'error', appliedEntries: 1, totalEntries: 2 }],
        },
      }),
      'await app.press("id:settings-swarm-sync-pause");',
      'await app.waitUntil(() => app.texts().join("\\n").includes("Error"));',
      'expect(app.texts().join("\\n")).not.toContain("Up to date");',

      // Clear scope error while still mirrorReady === false -> Syncing, never Up to date, and Sync now never claims Sync completed
      ...applyHostConfigSteps({
        triggerBehavior: 'joining',
        syncOverride: {
          state: 'idle',
          paused: false,
          mirrorReady: false,
          missingSources: [],
          scopes: [{ scope: 'catalog', label: 'Catalog', state: 'synced', appliedEntries: 10, totalEntries: 10 }],
        },
      }),
      'await app.press("id:settings-swarm-sync-now");',
      'await app.waitFor("id:settings-swarm-feedback");',
      'const joiningTexts = app.texts().join("\\n");',
      'expect(joiningTexts).toContain("Merging projects and sessions");',
      'expect(joiningTexts).not.toContain("Sync completed");',
      'expect(joiningTexts).not.toContain("Up to date");',
      'expect(joiningTexts).not.toContain("Synced");',

      // Mirror finishes merging in background -> Sync page automatically updates to Up to date
      ...applyHostConfigSteps({
        selfMirrorReady: true,
        peerMirrorReady: { 'dev-desk': true },
        syncOverride: {
          state: 'idle',
          paused: false,
          mirrorReady: true,
          missingSources: [],
          scopes: [{ scope: 'catalog', label: 'Catalog', state: 'synced', appliedEntries: 10, totalEntries: 10 }],
        },
      }),
      'await app.waitUntil(() => app.texts().join("\\n").includes("Up to date"), { timeout: 6000 });',

      // Return to account page -> self and peer syncing pills automatically clear
      'await app.press("id:settings-swarm-tab-account");',
      'await app.waitFor("id:settings-swarm-device-dev-self");',
      'await app.waitUntil(() => !app.shows("id:settings-swarm-device-syncing-dev-self") && !app.shows("id:settings-swarm-device-syncing-dev-desk"), { timeout: 6000 });',
    ],
    60_000,
    EXTRA_CAPS,
    'macos',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('approver on Swarm settings page automatically sees incoming join request from pasted credentials without opening invite dialog', () => {
  const result = runSettingsEngineFixture(
    root,
    'settings-swarm-fixture.tsx',
    'tests/settings-swarm-host.js',
    [
      'await app.setViewport(1180, 820);',
      ...applyHostConfigSteps({
        accountState: 'active',
        pendingRequests: [],
        selfMirrorReady: true,
      }),
      'await app.press("id:swarm-fixture-open-wide");',
      'await app.waitFor("id:settings-swarm-account-summary");',
      'expect(app.shows("id:settings-swarm-pending-jr-pasted-1")).toBe(false);',
      'expect(app.shows("id:settings-swarm-invite-qr")).toBe(false);',

      // Another device submits a join request via pasted credentials while approver stays on the settings page
      ...applyHostConfigSteps({
        addPendingRequest: {
          requestId: 'jr-pasted-1',
          appId: 'yuri',
          networkId: 'net-personal',
          deviceIdentity: 'dev-pasted-linux',
          displayName: 'Linux Laptop',
          expiresAt: 1900000000000,
        },
      }),
      'await app.waitFor("id:settings-swarm-pending-jr-pasted-1", { timeout: 7000 });',
      'expect(app.texts().join("\\n")).toContain("Linux Laptop");',
    ],
    60_000,
    EXTRA_CAPS,
    'macos',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
