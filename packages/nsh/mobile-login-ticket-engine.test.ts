import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { resolveNshBinSync } from './scripts/nsh-toolchain.mjs';
import { stageIsolatedNshRoot } from './tests/isolated-nsh-fixture.mjs';

const nshRoot = path.dirname(fileURLToPath(import.meta.url));
const cli = resolveNshBinSync();
const TRUSTED_ISSUER = '1'.repeat(64);
const UNTRUSTED_ISSUER = '9'.repeat(64);
const TICKET_ONE = 'a'.repeat(64);
const TICKET_TWO = 'b'.repeat(64);
const TICKET_THREE = 'c'.repeat(64);

function runLoginEngineScenario(options: {
  initialDeepLink?: string;
  preview?: 'first-launch' | 'saved';
  holdApproval?: boolean;
  dismissedOnPreviousLaunch?: boolean;
  unconfigured?: boolean;
  canScan?: boolean;
  steps: readonly string[];
}) {
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const temp = mkdtempSync(path.join(parent, 'nsh-mobile-login-ticket-'));
  try {
    const appDir = stageIsolatedNshRoot(nshRoot, temp);
    const baseManifest = JSON.parse(readFileSync(path.join(nshRoot, 'nsh.json'), 'utf8')) as {
      capabilities?: { host?: string[]; [key: string]: unknown };
      [key: string]: unknown;
    };
    const hostCapabilities = Array.from(
      new Set([
        ...((baseManifest.capabilities?.host as string[] | undefined) ?? []),
        'swarm.account.redeemLoginTicket',
        'test.control',
        'test.audit',
      ]),
    );
    writeFileSync(
      path.join(appDir, 'nsh.json'),
      JSON.stringify(
        {
          ...baseManifest,
          id: 'example.yuri.mobile.login.test',
          web: { host: './mobile-login-host.js' },
          capabilities: {
            ...(baseManifest.capabilities ?? {}),
            host: hostCapabilities,
          },
        },
        null,
        2,
      ),
    );

    const hostPath = path.join(appDir, 'mobile-login-host.js');
    writeFileSync(
      hostPath,
      `
      export function createHost(player) {
        const trustedIssuer = ${JSON.stringify(TRUSTED_ISSUER)};
        let activeIssuer = ${options.unconfigured ? "''" : 'trustedIssuer'};
        let accountState = activeIssuer ? 'signed_out' : 'unconfigured';
        let connected = false;
        let pendingJoinRequestId = ${options.dismissedOnPreviousLaunch ? "'dismissed-on-phone'" : 'null'};
        if (pendingJoinRequestId) accountState = 'pending';
        let approved = false;
        let nextScanValue = ${JSON.stringify(options.preview ? `yuri://login?issuer=${TRUSTED_ISSUER}&ticket=${TICKET_ONE}` : null)};
        const redeemCalls = [];
        const claimCalls = [];
        const connectCalls = [];
        const configureCalls = [];
        let initialDeepLink = ${JSON.stringify(options.initialDeepLink ?? null)};
        const selfIdentity = () => ({
          issuerId: activeIssuer,
          accountId: 'acc-login-1',
          networkId: 'net-login-1',
          appId: 'yuri',
          deviceId: 'dev-phone-1',
          instanceId: 'inst-phone-1',
        });
        const catalogRoute = {
          offer: {
            id: 'offer-cat-1',
            service: 'catalog',
            instanceId: 'gw-mac-1',
            deviceId: 'dev-mac-1',
            revision: '1',
            expiresAt: Date.now() + 3600000,
            major: 1,
            metadata: { mirrorReady: true },
          },
          path: 'lan',
          endpoint: 'http://127.0.0.1/catalog',
          observedAt: Date.now(),
          expiresAt: Date.now() + 3600000,
        };
        let networkTicks = 0;
        const statusSnapshot = () => {
          const self = selfIdentity();
          return {
            available: !!activeIssuer,
            connected,
            accountState,
            issuerId: activeIssuer,
            hasBuiltInProfile: ${!options.unconfigured},
            usingBuiltInProfile: activeIssuer === trustedIssuer,
            ...(pendingJoinRequestId ? { pendingJoinRequestId, accountId: 'Studio' } : {}),
            ...(connected ? {
              self,
              accountId: self.accountId,
              networkId: self.networkId,
              deviceId: self.deviceId,
              instanceId: self.instanceId,
              membershipEpoch: 1,
              devices: [
                { deviceId: 'dev-phone-1', name: 'Yuri iOS', online: true, services: [] },
                { deviceId: 'dev-mac-1', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
              ],
            } : { devices: [] }),
            vpnFree: true,
          };
        };

        return {
          async call(name, input) {
            if (name === 'authorization.cache.ready') return { owner: 'login-test', tickets: [] };
            if (name === 'authorization.cache.list') return [];
            if (name === 'connection.list') return { selected: null, connections: ${JSON.stringify(options.holdApproval || options.preview === 'saved' ? [
              { id: 'office', label: 'MacBook Pro', url: 'https://office.example.test', lastUsedAt: 100 },
              { id: 'mini', label: 'Mac mini', url: 'https://mini.example.test', lastUsedAt: 90 },
            ] : [])} };
            if (name === 'connection.select') {
              connectCalls.push(input.id);
              throw new Error('fixture-offline');
            }
            if (name === 'connection.connect') {
              connectCalls.push(input || {});
              throw new Error('legacy_connect_forbidden');
            }
            if (name === 'camera.canScan') return ${JSON.stringify(options.canScan ?? true)};
            if (name === 'camera.scan') {
              if (!nextScanValue) throw new Error('camera_cancelled');
              const val = nextScanValue;
              nextScanValue = null;
              return val;
            }
            if (name === 'deepLink.ready') {
              if (initialDeepLink) {
                const url = initialDeepLink;
                initialDeepLink = null;
                queueMicrotask(() => player.hostEvent('navigation.link', { url }));
              }
              return true;
            }
            if (name === 'appearance.reset') return { revision: 1 };
            if (name === 'appearance.apply') return { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] };
            if (name === 'feedback.layout') return { top: 0 };
            if (name === 'native.diagnostics.status') return { schemaVersion: 2, mode: 'event-recorder', enabled: false, recordingLease: null, eventCount: 0, maxEntries: 0, maxBytes: 0 };
            if (name === 'swarm.status') return statusSnapshot();
            if (name === 'swarm.observe') {
              if (!input.sample) return { events: [{ service: 'catalog', path: 'lan', reason: 'http_200', appBytesTx: 400, appBytesRx: 624, durationMs: 500, atMs: 12345 }] };
              networkTicks++;
              return { epoch: 'mobile', at: networkTicks * 1000, active: 1, sent: 3072 * networkTicks, received: 4096 * networkTicks };
            }
            if (name === 'swarm.network.state') {
              return { online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true, offlineDirectAllowed: false, externalVpnActive: false };
            }
            if (name === 'swarm.configure') {
              configureCalls.push(input || {});
              if (input && input.useBuiltIn === true) {
                activeIssuer = trustedIssuer;
              } else if (input && typeof input.issuerId === 'string' && /^[0-9a-f]{64}$/i.test(input.issuerId)) {
                activeIssuer = input.issuerId.toLowerCase();
                accountState = 'signed_out';
              }
              return statusSnapshot();
            }
            if (name === 'swarm.watch') {
              return { routes: connected ? [catalogRoute] : [] };
            }
            if (name === 'swarm.stream.open') {
              player.hostEvent('swarm.stream.event', { streamId: String((input && input.streamId) || ''), ready: true });
              return { ok: true };
            }
            if (name === 'swarm.stream.close') return { ok: true };
            if (name === 'swarm.request') {
              if (!connected) return { status: 403, headers: {}, body: { error: { code: 'denied' } } };
              const collection = input && input.body ? input.body.collection : '';
              if (collection === 'projects') {
                return {
                  status: 200,
                  headers: {},
                  body: {
                    requestId: 'req-proj',
                    servingInstance: { deviceId: 'dev-mac-1', gatewayId: 'gw-mac-1', runtimeId: 'default' },
                    revision: 'rev-1',
                    coverage: { shared: 1 },
                    complete: true,
                    missingScopes: [],
                    data: {
                      items: [{
                        projectId: 'proj-login-1',
                        name: 'Yuri Login Project',
                        archivedAt: 0,
                        locations: [{
                          locationId: 'loc-1',
                          projectId: 'proj-login-1',
                          workspaceRef: '/workspace/yuri-login',
                          sourceDeviceName: 'Mac Studio',
                          instance: { deviceId: 'dev-mac-1', gatewayId: 'gw-mac-1', runtimeId: 'default' },
                        }],
                      }],
                    },
                  },
                };
              }
              return {
                status: 200,
                headers: {},
                body: {
                  requestId: 'req-empty',
                  servingInstance: { deviceId: 'dev-mac-1', gatewayId: 'gw-mac-1', runtimeId: 'default' },
                  revision: 'rev-1',
                  coverage: { shared: 1 },
                  complete: true,
                  missingScopes: [],
                  data: { items: [] },
                },
              };
            }
            if (name === 'swarm.account.signIn') {
              if (input.accountId !== 'acc-login-1' || input.networkId !== 'net-' + 'c'.repeat(32) || Object.keys(input).length !== 2) throw new Error('invalid enrollment');
              accountState = 'pending';
              pendingJoinRequestId = 'jr-enrollment';
              return { state: 'pending', pendingJoinRequestId };
            }
            if (name === 'swarm.account.redeemLoginTicket') {
              redeemCalls.push(input || {});
              if (connected || accountState === 'active') {
                throw new Error('already_signed_in');
              }
              if (!input || input.issuerId !== activeIssuer) {
                throw new Error('issuer_mismatch');
              }
              const self = selfIdentity();
              accountState = 'pending';
              pendingJoinRequestId = 'jr-ticket-' + redeemCalls.length;
              return {
                state: 'pending',
                accountId: self.accountId,
                networkId: self.networkId,
                joinRequest: {
                  requestId: pendingJoinRequestId,
                  appId: 'yuri',
                  networkId: self.networkId,
                  deviceIdentity: 'dev-phone-1',
                },
              };
            }
            if (name === 'swarm.account.claimDecision') {
              claimCalls.push(input || {});
              if (!approved) {
                approved = ${!options.holdApproval};
                return { state: 'pending' };
              }
              accountState = 'active';
              connected = true;
              pendingJoinRequestId = null;
              return {
                state: 'active',
                self: selfIdentity(),
                membershipEpoch: 1,
              };
            }
            if (name === 'test.control') {
              if (input.kind === 'approve') approved = true;
              if (input.kind === 'setScan') nextScanValue = input.value;
              if (input.kind === 'emitNavLink') player.hostEvent('navigation.link', { url: input.url });
              if (input.kind === 'emitConnLink') player.hostEvent('connection.link', { url: input.url });
              return { ok: true };
            }
            if (name === 'test.audit') {
              return {
                networkTicks,
                accountState,
                connected,
                pendingJoinRequestId,
                redeemCalls,
                claimCalls,
                connectCalls,
                configureCalls,
              };
            }
            return {};
          },
        };
      }
      `,
    );

    const entryPath = path.join(appDir, 'mobile-login-entry.tsx');
    writeFileSync(
      entryPath,
      `
      import { host, mount, Overlay, signal, Storage, Text, View } from 'nsh';
      import { Button, Input } from 'nsh/base';
      import { YuriNativeApp } from './application';
      import { language } from './i18n';
      import { nav } from './app-navigation';

      language.set('${options.preview ? 'zh-CN' : 'en'}');
      function LoginHarness() {
        const auditJson = signal('');
        const cmdJson = signal('');
        let auditSeq = 0;
        let cmdSeq = 0;
        const cmdAck = signal('');
        return (
          <View class="flex-1 bg-background">
            <YuriNativeApp />
            <Overlay margin={0} style={{ position: 'absolute', top: 2, right: 2, width: 220, height: 52, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Input testID="harness-cmd-input" value={cmdJson()} onChange={e => cmdJson.set(e.value)} style={{ width: 60, height: 24 }} />
              <Button testID="harness-cmd-btn" style={{ width: 44, height: 24 }} onPress={() => {
                const payload = JSON.parse(cmdJson());
                if (payload.kind === 'devices') nav.push({ kind: 'connect', initialPanel: 'devices' });
                if (payload.kind === 'network') nav.push({ kind: 'settings', route: { page: 'swarm' } });
                void host.call('test.control', payload).then(() => {
                  cmdAck.set('CMD:' + (++cmdSeq));
                });
              }}><Text>RunCmd</Text></Button>
              <Text testID="harness-cmd-ack">{cmdAck()}</Text>
              <Button testID="harness-audit-btn" style={{ width: 44, height: 24 }} onPress={() => {
                void host.call('test.audit', {}).then(data => {
                  auditJson.set('AUDIT:' + JSON.stringify({ seq: ++auditSeq, ...data, routes: nav.routes() }));
                });
              }}><Text>Audit</Text></Button>
              <Text testID="harness-audit-out">{auditJson()}</Text>
            </Overlay>
          </View>
        );
      }
      void Storage.setItem('language', '${options.preview ? 'zh-CN' : 'en'}').then(async () => {
        ${options.dismissedOnPreviousLaunch ? `await Storage.setItem('yuri.swarm.dismissedJoin', '${createHash('sha256').update(`${TRUSTED_ISSUER}:dismissed-on-phone`).digest('hex')}');` : ''}
        mount(${options.preview ? 'YuriNativeApp' : 'LoginHarness'});
      });
      `,
    );

    const driverPath = path.join(appDir, 'mobile-login.test.tsx');
    writeFileSync(
      driverPath,
      [
        'import { expect, open, test } from "nsh/test";',
        'test("mobile login ticket headless engine", async () => {',
        options.preview ? '  const app = await open("./mobile-login-entry.tsx"); await app.setViewport(390, 844);' : '  const app = await open("./mobile-login-entry.tsx", { platform: "ios", locale: "en-US", width: 402, height: 874, safeArea: { top: 62, bottom: 34, left: 0, right: 0 } });',
        '  let lastSeq = 0;',
        '  let lastCmd = 0;',
        '  const sendControl = async (payload) => {',
        '    await app.clear("id:harness-cmd-input");',
        '    await app.type("id:harness-cmd-input", JSON.stringify(payload));',
        '    await app.press("id:harness-cmd-btn");',
        '    const target = "CMD:" + (++lastCmd);',
        '    await app.waitUntil(() => app.texts().includes(target));',
        '  };',
        '  const readAudit = async () => {',
        '    await app.press("id:harness-audit-btn");',
        '    await app.waitUntil(() => {',
        '      const line = app.texts().find(t => t.startsWith("AUDIT:"));',
        '      return Boolean(line && JSON.parse(line.slice("AUDIT:".length)).seq > lastSeq);',
        '    });',
        '    const line = app.texts().find(t => t.startsWith("AUDIT:"));',
        '    const parsed = JSON.parse(line.slice("AUDIT:".length));',
        '    lastSeq = parsed.seq;',
        '    return parsed;',
        '  };',
        '  try {',
        ...options.steps,
        '  } finally {',
        '    app.dispose();',
        '  }',
        '});',
      ].join('\n'),
    );

    const result = spawnSync(cli, ['test', driverPath, ...(options.preview ? ['--target', 'web'] : ['--web-host', hostPath])], {
      cwd: appDir,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: 60_000,
    });
    const output = result.stdout + result.stderr;
    expect(result.error, output).toBeUndefined();
    expect(result.status, output).toBe(0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

describe('Mobile NSH Tandem login ticket real headless engine E2E', () => {
  const shots = process.env.SWARM_SCREENSHOT_DIR;
  if (shots) test('scan-first mobile preview', () => {
    mkdirSync(shots, { recursive: true });
    runLoginEngineScenario({ preview: 'first-launch', steps: [
      'await app.waitFor("id:welcome-scan-qr");',
      'await app.waitFor("id:welcome-hint");',
      'await app.wait(250);',
      `await app.screenshot(${JSON.stringify(path.join(shots, 'welcome.png'))});`,
      'await app.press("id:welcome-more-options");',
      'await app.wait(350);',
      `await app.screenshot(${JSON.stringify(path.join(shots, 'options.png'))});`,
      'await app.back();',
      'await app.waitFor("id:welcome-options-sheet", { state: "gone" });',
      'await app.setViewport(320, 568);',
      'await app.wait(250);',
      `await app.screenshot(${JSON.stringify(path.join(shots, 'welcome-small.png'))});`,
    ] });
    runLoginEngineScenario({ preview: 'saved', steps: [
      'await app.waitFor("id:welcome-scan-qr");',
      'await app.press("id:welcome-scan-qr");',
      'await app.waitFor("id:swarm-pending-view");',
      'await app.wait(250);',
      `await app.screenshot(${JSON.stringify(path.join(shots, 'pending.png'))});`,
      'await app.waitFor("text:项目");',
    ] });
  }, 60000);
  test('cold deep link requires a sign-in tap, reuses pending approval, enters ProjectsHome, and protects active account from implicit switch', () => {
    const coldUrl = `yuri://login?issuer=${TRUSTED_ISSUER}&ticket=${TICKET_ONE}`;
    const secondUrl = `yuri://login?issuer=${TRUSTED_ISSUER}&ticket=${TICKET_TWO}`;
    runLoginEngineScenario({
      initialDeepLink: coldUrl,
      steps: [
        // Cold launch deep link waits for startup readiness and opens the masked login form.
        'await app.waitFor("id:welcome-pairing-submit");',
        'expect(app.shows("id:native-confirm-dialog")).toBe(false);',
        // Cancel must NOT redeem the ticket.
        'await app.back();',
        'await app.waitFor("id:welcome-options-sheet", { state: "gone" });',
        'const afterCancel = await readAudit();',
        'expect(afterCancel.redeemCalls).toEqual([]);',
        'expect(afterCancel.connectCalls).toEqual([]);',
        'expect(JSON.stringify(afterCancel.routes)).not.toContain(' + JSON.stringify(TICKET_ONE) + ');',

        // Warm deep link -> Sign in -> redeemLoginTicket -> pending approval -> zero projects before approval.
        'await sendControl({ kind: "emitNavLink", url: ' + JSON.stringify(coldUrl) + ' });',
        'await app.waitFor("id:welcome-pairing-submit");',
        'await app.press("id:welcome-pairing-submit");',
        'await app.waitFor("id:swarm-pending-view");',
        'expect(app.texts().join(" ")).not.toContain("jr-ticket-1");',
        'expect(app.texts().join(" ")).not.toContain("Yuri Login Project");',

        'expect(app.shows("id:swarm-claim-btn")).toBe(false);',
        'expect(app.shows("id:swarm-pending-cancel")).toBe(false);',
        'await app.waitFor("text:Yuri Login Project");',
        'const afterApprove = await readAudit();',
        'expect(afterApprove.connected).toBe(true);',
        'expect(afterApprove.redeemCalls).toHaveLength(1);',
        'expect(afterApprove.redeemCalls[0]).toEqual({ ticket: ' + JSON.stringify(TICKET_ONE) + ', issuerId: ' + JSON.stringify(TRUSTED_ISSUER) + ' });',
        'expect(afterApprove.claimCalls).toHaveLength(2);',
        'expect(afterApprove.connectCalls).toEqual([]);',

        // Account switch protection: warm login deep link while signed in refuses cleanly without confirm or redeem.
        'await sendControl({ kind: "emitNavLink", url: ' + JSON.stringify(secondUrl) + ' });',
        'await app.waitFor("id:app-login-toast");',
        'expect(app.texts().join(" ")).toContain("Sign out before joining another account.");',
        'expect(app.shows("id:native-confirm-dialog")).toBe(false);',
        'const afterSwitchBlock = await readAudit();',
        'expect(afterSwitchBlock.redeemCalls).toHaveLength(1);',
        'expect(app.shows("text:Yuri Login Project")).toBe(true);',
        'await sendControl({ kind: "network" });',
        'await app.waitFor("id:settings-swarm-tab-services");',
        'await app.press("id:settings-swarm-tab-services");',
        'await app.waitFor("text:3.0 KB/s");',
        'await app.waitFor("text:4.0 KB/s");',
        'await app.waitFor("text:2.0 KB/s");',
        'await app.back();',
        'await app.waitFor("text:Yuri Login Project");',
        'const stoppedAt = (await readAudit()).networkTicks;',
        'expect(stoppedAt).toBeGreaterThanOrEqual(2);',
        'await app.wait(1200);',
        'expect((await readAudit()).networkTicks).toBe(stoppedAt);',
        'await sendControl({ kind: "devices" });',
        'await app.waitFor("id:welcome-device-dev-mac-1");',
        'expect(app.shows("id:welcome-device-dev-phone-1")).toBe(false);',
        'expect(app.layout("id:welcome-device-row-dev-mac-1").width).toBe(402);',
        'await app.press("id:welcome-manage-dev-mac-1");',
        'await app.press("id:welcome-device-rename");',
        'await app.clear("id:welcome-device-name");',
        'await app.type("id:welcome-device-name", "Office");',
        'await app.press("id:welcome-device-save");',
        'await app.waitFor("text:Office");',
        'await app.press("id:welcome-device-dev-mac-1");',
        'await app.waitFor("id:welcome-history", { state: "gone" });',
        'await sendControl({ kind: "devices" });',
        'await app.waitFor("text:Office");',
        'await app.press("id:welcome-manage-dev-mac-1");',
        'await app.press("id:welcome-device-remove");',
        'await app.press("id:welcome-device-confirm");',
        'await app.waitFor("id:welcome-empty-devices");',
      ],
    });
  }, 90_000);

  test('unapproved login ignores saved devices and leaves navigation and scanning available', () => {
    const link = `yuri://login?issuer=${TRUSTED_ISSUER}&ticket=${TICKET_ONE}`;
    runLoginEngineScenario({ holdApproval: true, steps: [
      'await app.waitFor("id:welcome-scan-qr");',
      `await sendControl({ kind: "setScan", value: ${JSON.stringify(link)} });`,
      'await app.press("id:welcome-scan-qr");',
      'await app.waitFor("id:swarm-pending-view");',
      'expect(app.shows("id:welcome-history-row-office")).toBe(false);',
      'await app.wait(3300);',
      'expect(app.shows("id:swarm-pending-view")).toBe(true);',
      'expect(app.shows("text:Yuri Login Project")).toBe(false);',
      'await app.press("id:welcome-history-back");',
      'await app.waitFor("id:welcome-history", { state: "gone" });',
      'const before = await readAudit();',
      'expect(before.connectCalls).toEqual([]);',
      'expect(before.claimCalls.length >= 1).toBe(true);',
      'await app.wait(1800);',
      'expect((await readAudit()).claimCalls.length).toBeGreaterThan(before.claimCalls.length);',
      'await app.press("id:welcome-more-options");',
      'await app.press("id:welcome-open-history");',
      'await app.waitFor("id:swarm-pending-view");',
      'await app.wait(400);',
      'await app.press("id:welcome-history-scan");',
      'await app.wait(150);',
      'expect(app.shows("id:swarm-pending-view")).toBe(true);',
      'expect(app.accessibility("id:welcome-remove-pending").label).toBe("Cancel");',
      'expect(app.layout("id:welcome-cancel-pill").height).toBe(34);',
      'expect(app.layout("id:welcome-remove-pending").height >= 44).toBe(true);',
      'await app.press("id:welcome-remove-pending");',
      'expect(app.shows("id:native-confirm-dialog")).toBe(false);',
      'await app.waitFor("id:swarm-pending-view", { state: "gone" });',
      'expect(app.shows("id:welcome-history-row-mini")).toBe(false);',
      'await app.press("id:welcome-history-back");',
      'await app.waitFor("id:welcome-history", { state: "gone" });',
      'const afterCancel = await readAudit();',
      'await app.wait(1800);',
      'expect((await readAudit()).claimCalls.length).toBe(afterCancel.claimCalls.length);',
    ] });
  }, 60000);

  test('cold launch does not claim a locally dismissed application retained by the native bridge', () => {
    runLoginEngineScenario({ dismissedOnPreviousLaunch: true, steps: [
      'await app.waitFor("id:welcome-scan-qr");',
      'await app.wait(2000);',
      'expect(app.shows("id:swarm-pending-view")).toBe(false);',
      'expect((await readAudit()).claimCalls).toEqual([]);',
    ] });
  }, 60000);

  test('approval enters ProjectsHome after leaving the pending device list', () => {
    const link = `yuri://login?issuer=${TRUSTED_ISSUER}&ticket=${TICKET_ONE}`;
    runLoginEngineScenario({ holdApproval: true, steps: [
      'await app.waitFor("id:welcome-scan-qr");',
      `await sendControl({ kind: "setScan", value: ${JSON.stringify(link)} });`,
      'await app.press("id:welcome-scan-qr");',
      'await app.waitFor("id:swarm-pending-view");',
      'await app.press("id:welcome-history-back");',
      'await app.waitFor("id:welcome-history", { state: "gone" });',
      'await sendControl({ kind: "approve" });',
      'await app.waitFor("text:Yuri Login Project");',
      'expect((await readAudit()).pendingJoinRequestId).toBe(null);',
    ] });
  }, 60000);

  test('QR scan and paste reject legacy connect/plain URLs/untrusted issuer, redeem valid ticket, and land in ProjectsHome', () => {
    const untrustedUrl = `yuri://login?issuer=${UNTRUSTED_ISSUER}&ticket=${TICKET_TWO}`;
    const validScanUrl = `yuri://login?issuer=${TRUSTED_ISSUER}&ticket=${TICKET_THREE}`;
    runLoginEngineScenario({
      canScan: true,
      steps: [
        'await app.waitFor("id:welcome-scan-qr");',

        // Legacy yuri://connect QR is rejected.
        'await sendControl({ kind: "setScan", value: "yuri://connect?v=2&p=legacy" });',
        'await app.press("id:welcome-scan-qr");',
        'await app.waitFor("id:welcome-error");',
        'expect(app.texts().join(" ")).toContain("This login link is invalid or has expired.");',

        // Plain URL QR is rejected.
        'await sendControl({ kind: "setScan", value: "https://host.example:2606" });',
        'await app.press("id:welcome-scan-qr");',
        'await app.waitFor("id:welcome-error");',

        // Untrusted issuerId QR is rejected before confirmation and before redeemLoginTicket.
        'await sendControl({ kind: "setScan", value: ' + JSON.stringify(untrustedUrl) + ' });',
        'await app.press("id:welcome-scan-qr");',
        'await app.waitFor("id:welcome-error");',
        'expect(app.shows("id:native-confirm-dialog")).toBe(false);',
        'const beforeValid = await readAudit();',
        'expect(beforeValid.redeemCalls).toEqual([]);',
        'expect(beforeValid.connectCalls).toEqual([]);',

        // Valid QR -> redeem -> pending approval -> approve -> ProjectsHome.
        'await sendControl({ kind: "setScan", value: ' + JSON.stringify(validScanUrl) + ' });',
        'await app.press("id:welcome-scan-qr");',
        'expect(app.shows("id:native-confirm-dialog")).toBe(false);',
        'await app.waitFor("id:swarm-pending-view");',
        'expect(app.shows("id:swarm-claim-btn")).toBe(false);',
        'expect(app.shows("id:welcome-history-scan")).toBe(true);',
        'await app.waitFor("text:Yuri Login Project");',
        'const finalAudit = await readAudit();',
        'expect(finalAudit.redeemCalls).toHaveLength(1);',
        'expect(finalAudit.redeemCalls[0].ticket).toBe(' + JSON.stringify(TICKET_THREE) + ');',
        'expect(finalAudit.connectCalls).toEqual([]);',
      ],
    });
  }, 90_000);

  test.each([false, true])('pasting a saved enrollment requests approval and configures only a fresh phone (unconfigured=%s)', unconfigured => {
    const line = `https://directory.example.test ${TRUSTED_ISSUER} acc-login-1 net-${'c'.repeat(32)}`;
    runLoginEngineScenario({ canScan: false, unconfigured, steps: [
      'await app.waitFor("id:welcome-use-link");',
      'await app.press("id:welcome-use-link");',
      'await app.waitFor("id:welcome-pairing-link");',
      `await app.type("id:welcome-pairing-link", ${JSON.stringify(line)});`,
      'await app.press("id:welcome-pairing-submit");',
      'await app.waitFor("id:swarm-pending-view");',
      'expect(app.shows("text:Yuri Login Project")).toBe(false);',
      'await app.waitFor("text:Yuri Login Project");',
      'const audit = await readAudit();',
      `expect(audit.configureCalls).toHaveLength(${unconfigured ? 1 : 0});`,
      'expect(audit.redeemCalls).toHaveLength(0);',
    ] });
  }, 60000);

  test('paste login link in the sign-in form rejects legacy connect, submits directly, wipes ticket, and completes approval', () => {
    const validPasteUrl = `yuri://login?issuer=${TRUSTED_ISSUER}&ticket=${TICKET_TWO}`;
    runLoginEngineScenario({
      canScan: false,
      steps: [
        'await app.waitFor("id:welcome-use-link");',
        'await app.press("id:welcome-use-link");',
        'await app.waitFor("id:welcome-pairing-link");',
        'await app.type("id:welcome-pairing-link", "yuri://connect?v=2&p=old");',
        'await app.press("id:welcome-pairing-submit");',
        'await app.waitFor("id:welcome-sheet-error");',
        'expect(app.texts().join(" ")).toContain("This login link is invalid or has expired.");',

        'await app.clear("id:welcome-pairing-link");',
        'await app.type("id:welcome-pairing-link", ' + JSON.stringify(validPasteUrl) + ');',
        'await app.press("id:welcome-pairing-submit");',
        'expect(app.shows("id:native-confirm-dialog")).toBe(false);',
        'await app.waitFor("id:swarm-pending-view");',
        'expect(app.shows("id:swarm-claim-btn")).toBe(false);',
        'expect(app.shows("id:welcome-history-use-link")).toBe(true);',
        'await app.waitFor("text:Yuri Login Project");',
        'const pastedAudit = await readAudit();',
        'expect(pastedAudit.redeemCalls).toHaveLength(1);',
        'expect(pastedAudit.redeemCalls[0]).toEqual({ ticket: ' + JSON.stringify(TICKET_TWO) + ', issuerId: ' + JSON.stringify(TRUSTED_ISSUER) + ' });',
        'expect(pastedAudit.connectCalls).toEqual([]);',
      ],
    });
  }, 90_000);

  test('More options never configures an issuer and opens the empty device list', () => {
    runLoginEngineScenario({ canScan: true, steps: [
      'await sendControl({ kind: "emitConnLink", url: "yuri://connect?v=2&p=old" });',
      'await app.waitFor("id:app-login-toast");',
      'await app.press("id:welcome-more-options");',
      'expect(app.shows("id:welcome-open-swarm-directory")).toBe(false);',
      'await app.press("id:welcome-open-history");',
      'await app.waitFor("id:welcome-empty-devices");',
      'await app.press("id:welcome-history-back");',
      'await app.waitFor("id:welcome-history-motion", { state: "gone" });',
      'expect((await readAudit()).configureCalls).toEqual([]);',
    ] });
  }, 90_000);
});
