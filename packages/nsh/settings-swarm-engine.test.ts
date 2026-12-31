import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const EXTRA_CAPS = ['swarm.fixture.mode', 'swarm.fixture.calls'];

test('mobile SettingsSwarm runs register + one-time recovery key, pending approval, usage/config/knowledge permissions, traffic detail, sync, and YQ config import end to end', () => {
  const result = runSettingsEngineFixture(
    root,
    'settings-swarm-fixture.tsx',
    'tests/settings-swarm-host.js',
    [
      'await app.setViewport(390, 844);',
      'await app.waitFor("id:settings-nav-swarm");',
      'await app.press("id:settings-nav-swarm");',
      'await app.waitFor("id:settings-swarm-auth-account-id");',
      // Verify invalid accountCredential input is gone and optional device name is collapsed by default
      'expect(app.shows("id:settings-swarm-auth-credential")).toBe(false);',
      'expect(app.shows("id:settings-swarm-auth-device-name")).toBe(false);',

      // Validation error when submitting empty accountId
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("text:Enter an account ID.");',

      // Switch to register -> creates account and shows one-time recovery key
      'await app.press("id:settings-swarm-auth-mode-register");',
      'await app.type("id:settings-swarm-auth-account-id", "alice");',
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-recovery-key-value");',
      'expect(app.texts().join("\\n")).toContain("rk_once_fixture_999");',
      'await app.press("id:settings-swarm-recovery-copy-key");',
      'await app.waitUntil(() => app.clipboard() === "rk_once_fixture_999");',
      'await app.press("id:settings-swarm-recovery-confirm");',
      'await app.waitFor("id:settings-swarm-recovery-key-value", { state: "gone" });',

      // Account summary & pending approval loaded via GET /account/pending
      'await app.waitFor("id:settings-swarm-account-summary");',
      'await app.waitFor("text:net-personal");',
      'await app.waitFor("id:settings-swarm-pending-jr-phone-1");',

      // Approve pending device (sends joinRequestId + expectedEpoch)
      'await app.press("id:settings-swarm-approve-jr-phone-1");',
      'await app.waitFor("id:settings-swarm-pending-jr-phone-1", { state: "gone" });',
      'await app.waitFor("id:settings-swarm-device-dev-phone");',

      // Expand Studio Desktop: clipboard is disabled until desktop is granted; turning desktop off also clears clipboard
      'await app.press("id:settings-swarm-device-expand-dev-desk");',
      'await app.waitFor("id:settings-swarm-service-dev-desk-clipboard");',
      'expect(app.accessibility("id:settings-swarm-service-dev-desk-clipboard").disabled).toBe(true);',
      'await app.press("id:settings-swarm-service-dev-desk-desktop");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-service-dev-desk-desktop").checked === "true");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-service-dev-desk-clipboard").disabled !== true);',
      'await app.press("id:settings-swarm-service-dev-desk-clipboard");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-service-dev-desk-clipboard").checked === "true");',
      'await app.press("id:settings-swarm-service-dev-desk-desktop");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-service-dev-desk-desktop").checked === "false" && app.accessibility("id:settings-swarm-service-dev-desk-clipboard").checked === "false");',

      // Toggle usage + config + knowledge without dropping existing future-service
      'await app.waitFor("id:settings-swarm-service-dev-desk-usage");',
      'await app.waitFor("id:settings-swarm-service-dev-desk-config");',
      'await app.waitFor("id:settings-swarm-service-dev-desk-knowledge");',
      'await app.press("id:settings-swarm-service-dev-desk-usage");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-service-dev-desk-usage").checked === "true");',
      'await app.press("id:settings-swarm-service-dev-desk-config");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-service-dev-desk-config").checked === "true");',
      'await app.press("id:settings-swarm-service-dev-desk-knowledge");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-service-dev-desk-knowledge").checked === "true");',
      'await app.waitFor("text:Policy v7");',

      // Legacy migration stays quietly collapsed when unused; expand and run full inventory -> cutover -> rollback -> two-step retire
      'await app.waitFor("id:settings-swarm-migration-collapsed");',
      'expect(app.shows("id:settings-swarm-migration-inventory")).toBe(false);',
      'await app.press("id:settings-swarm-migration-toggle");',
      'await app.waitFor("id:settings-swarm-migration-inventory");',
      // First inventory returns partial failure -> must NOT show success toast, must show retry button
      'await app.press("id:settings-swarm-migration-inventory");',
      'await app.waitFor("id:settings-swarm-migration-inventory-retry");',
      'expect(app.texts().join("\\n")).not.toContain("Legacy inventory scanned");',
      'await app.press("id:settings-swarm-migration-inventory-retry");',
      'await app.waitFor("text:Legacy inventory scanned");',
      'await app.press("id:settings-swarm-migration-enroll");',
      'await app.waitFor("id:settings-swarm-migration-enroll-summary");',
      'await app.press("id:settings-swarm-migration-baseline");',
      'await app.waitFor("id:settings-swarm-migration-baseline-summary");',
      'await app.press("id:settings-swarm-migration-import-preview");',
      'await app.press("id:settings-swarm-migration-import-config");',
      'await app.waitFor("text:Migration import completed");',
      'await app.press("id:settings-swarm-migration-preflight");',
      'await app.waitFor("text:Preflight ready");',
      // Per-service cutover & rollback require explicit dialog confirmation
      'app.onDialog(d => d.buttons[1]);',
      'const dialogsBeforeCutover = app.dialogs().length;',
      'await app.press("id:settings-swarm-migration-cutover-catalog");',
      'await app.waitFor("id:settings-swarm-migration-rollback-catalog");',
      'expect(app.dialogs().length).toBe(dialogsBeforeCutover + 1);',
      'await app.press("id:settings-swarm-migration-rollback-catalog");',
      'await app.waitFor("id:settings-swarm-migration-cutover-catalog");',
      'expect(app.dialogs().length).toBe(dialogsBeforeCutover + 2);',
      // Final retire requires both explicit checkbox acknowledgement AND destructive confirmation dialog
      'expect(app.accessibility("id:settings-swarm-migration-retire-submit").disabled).toBe(true);',
      'await app.press("id:settings-swarm-migration-retire-ack");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-migration-retire-submit").disabled !== true);',
      'await app.press("id:settings-swarm-migration-retire-submit");',
      'await app.waitFor("text:Legacy pairing retired");',
      'expect(app.dialogs().length).toBe(dialogsBeforeCutover + 3);',

      // Switch to Services & Traffic tab (monitor /services + merged /traffic & /provider/traffic detail)
      'await app.press("id:settings-swarm-tab-services");',
      'await app.waitFor("id:settings-swarm-offer-provider-dev-desk");',
      'expect(app.texts().join("\\n")).toContain("r5");',
      'await app.waitFor("id:settings-swarm-traffic-row-call-1");',
      'await app.press("id:settings-swarm-traffic-row-call-1");',
      'await app.waitFor("id:settings-swarm-traffic-detail-call-1");',
      'expect(app.texts().join("\\n")).toContain("First byte: 140 ms");',
      'expect(app.texts().join("\\n")).toContain("providerId: work");',
      'expect(app.texts().join("\\n")).toContain("httpStatus: 200");',

      // Switch to Sync tab: toggle independent relay transit off and trigger sync
      'await app.press("id:settings-swarm-tab-sync");',
      'await app.waitFor("id:settings-swarm-sync-relay-transit-off");',
      'await app.press("id:settings-swarm-sync-relay-transit-off");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-sync-relay-transit-off").checked === "true");',
      'await app.press("id:settings-swarm-sync-now");',
      'await app.waitFor("id:settings-swarm-scope-catalog");',

      // Switch to Config tab: reconcile disk file, store & grant Provider secret without exposing plaintext, and apply OpenCode import
      'await app.press("id:settings-swarm-tab-config");',
      'await app.waitFor("id:settings-swarm-config-reconcile");',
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
      'await app.waitFor("id:settings-swarm-config-import-preview");',
      'await app.press("id:settings-swarm-config-import-preview");',
      'await app.waitFor("id:settings-swarm-import-item-native:provider:work");',
      'await app.press("id:settings-swarm-config-import-apply");',

      // Verify exact API calls recorded by Host
      'await app.press("id:swarm-fixture-audit");',
      'await app.waitUntil(() => app.texts().some(t => t.includes("/api/yuri/swarm/config/native-import/apply")));',
      'const audit = app.texts().find(t => t.includes("/api/yuri/swarm/permissions")) || "";',
      'expect(audit).toContain("/api/yuri/swarm/account/register");',
      'expect(audit).toContain("\\"joinRequestId\\":\\"jr-phone-1\\"");',
      'expect(audit).toContain("\\"expectedEpoch\\":1");',
      'expect(audit).toContain("\\"future-service\\"");',
      'expect(audit).toContain("\\"usage\\"");',
      'expect(audit).toContain("\\"config\\"");',
      'expect(audit).toContain("\\"knowledge\\"");',
      'expect(audit).toContain("\\"clipboard\\"");',
      'expect(audit).toContain("/api/yuri/swarm/traffic");',
      'expect(audit).toContain("/api/yuri/swarm/provider/traffic");',
      'expect(audit).toContain("/api/yuri/swarm/config/file/reconcile");',
      'expect(audit).toContain("/api/yuri/swarm/config/providers");',
      'expect(audit).toContain("/api/yuri/swarm/config/secrets");',
      'expect(audit).toContain("/api/yuri/swarm/config/secrets/grants");',
      'expect(audit).toContain("\\"action\\":\\"revoke\\"");',
      'expect(audit).toContain("/api/yuri/swarm/config/native-import/apply");',
      'expect(audit).toContain("/api/yuri/swarm/migration/inventory");',
      'expect(audit).toContain("/api/yuri/swarm/migration/cutover");',
      'expect(audit).toContain("/api/yuri/swarm/migration/rollback");',
      'expect(audit).toContain("/api/yuri/swarm/migration/retire");',
      'expect(audit).toContain("\\"ownerConfirmed\\":true");',
    ],
    60_000,
    EXTRA_CAPS,
    'ios',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);

test('wide/desktop viewport renders Swarm settings and degrades honestly when backend returns unavailable', () => {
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
      'await app.waitFor("text:Swarm disabled");',
      'await app.press("id:settings-swarm-tab-services");',
      'await app.waitFor("text:Published Services");',
      'expect(app.shows("id:settings-swarm-offer-provider-dev-desk")).toBe(false);',
      'await app.press("id:settings-swarm-tab-sync");',
      'await app.waitFor("text:Folio Sync");',
      'expect(app.shows("id:settings-swarm-sync-now")).toBe(false);',
      'await app.press("id:settings-swarm-tab-config");',
      'await app.waitFor("text:Shared Workspace Config");',
      'expect(app.shows("id:settings-swarm-config-editor")).toBe(false);',
    ],
    60_000,
    EXTRA_CAPS,
    'macos',
  );
  expect(result.error, result.stdout + result.stderr).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 75_000);
