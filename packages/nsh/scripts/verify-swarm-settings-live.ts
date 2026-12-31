import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveNshBinSync } from './nsh-toolchain.mjs';
import { stageIsolatedNshRoot } from '../tests/isolated-nsh-fixture.mjs';
import { createSwarmSettingsController } from '../settings-swarm-core.ts';
import { formatSwarmRecovery } from '../swarm-account-input.ts';
import { formatTandemEnrollment } from '../../ui/src/lib/tandemLogin.ts';
import { settingsDict } from '../../ui/src/lib/i18n/messages/zh-CN.settings.ts';

const waitForLabel = (key: keyof typeof settingsDict) => `await app.waitFor(${JSON.stringify(`text:${settingsDict[key]}`)});`;

function requireEnvFile(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable ${name}. Provide SDK paths explicitly via environment variables.`);
  }
  const resolved = path.resolve(value);
  if (!existsSync(resolved)) {
    throw new Error(`Environment variable ${name} points to missing path: ${resolved}`);
  }
  return resolved;
}

const tandemSdkPath = requireEnvFile('YURI_TANDEM_SDK_PATH');
const tandemNativeLib = requireEnvFile('YURI_TANDEM_NATIVE_LIB');
const folioSdkPath = requireEnvFile('YURI_FOLIO_SDK_PATH');
const folioLibPath = requireEnvFile('YURI_FOLIO_LIB_PATH');
const tandemServerPath = process.env.YURI_TANDEM_SERVER_PATH?.trim()
  ? requireEnvFile('YURI_TANDEM_SERVER_PATH')
  : path.join(path.dirname(tandemSdkPath), 'server.ts');
if (!existsSync(tandemServerPath)) {
  throw new Error(`Tandem directory server module not found at ${tandemServerPath}. Set YURI_TANDEM_SERVER_PATH if located elsewhere.`);
}

const screenshotDir = process.env.SWARM_SCREENSHOT_DIR?.trim()
  ? path.resolve(process.env.SWARM_SCREENSHOT_DIR.trim())
  : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}

const nshRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const yuriRoot = path.resolve(nshRoot, '../..');
const nshBin = process.env.NSH_BIN || resolveNshBinSync();

const root = await mkdtemp(path.join(tmpdir(), 'swarm-ui-live-'));
const teardown: Array<() => Promise<void>> = [];

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
};

/**
 * Transparent 1:1 HTTP pass-through proxy adding CORS headers so Chromium (`nsh test --target web`)
 * can talk directly to the real Gateway HTTP server without mocking any endpoint.
 */
function startCorsPassThrough(targetPort: number) {
  const seenPaths = new Set<string>();
  let registration: { accountRecoveryKey: string; membershipEpoch: number; networkId: string } | null = null;
  let lastCreatedLoginTicket: { issuerId: string; ticket: string; expiresAt: number } | null = null;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      const incomingUrl = new URL(req.url);
      const upstreamUrl = `http://127.0.0.1:${targetPort}${incomingUrl.pathname}${incomingUrl.search}`;
      const headers = new Headers();
      const auth = req.headers.get('authorization');
      if (auth) headers.set('authorization', auth);
      const ct = req.headers.get('content-type');
      if (ct) headers.set('content-type', ct);
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
      const upstream = await fetch(upstreamUrl, { method: req.method, headers, body });
      const resBody = await upstream.arrayBuffer();
      seenPaths.add(`${req.method} ${incomingUrl.pathname}:${upstream.status}`);
      if (incomingUrl.pathname === '/api/yuri/swarm/account/register' && upstream.ok) {
        registration = JSON.parse(new TextDecoder().decode(resBody));
      }
      if (
        req.method === 'POST' &&
        incomingUrl.pathname === '/api/yuri/swarm/account/createLoginTicket' &&
        upstream.status === 200
      ) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(resBody)) as {
            issuerId?: string;
            ticket?: string;
            expiresAt?: number;
          };
          if (parsed.issuerId && parsed.ticket && typeof parsed.expiresAt === 'number') {
            lastCreatedLoginTicket = {
              issuerId: parsed.issuerId,
              ticket: parsed.ticket,
              expiresAt: parsed.expiresAt,
            };
          }
        } catch {
          // ignore
        }
      }
      console.log(`  [proxy:${targetPort}] ${req.method} ${incomingUrl.pathname} -> ${upstream.status} (${resBody.byteLength}B)`);
      const resHeaders = new Headers({
        'content-type': upstream.headers.get('content-type') || 'application/json',
        ...CORS_HEADERS,
      });
      return new Response(resBody, { status: upstream.status, headers: resHeaders });
    },
  });
  teardown.push(async () => { server.stop(true); });
  return {
    port: server.port,
    seenPaths,
    takeRegistration: () => {
      const value = registration;
      registration = null;
      return value;
    },
    takeLastLoginTicket: () => {
      const value = lastCreatedLoginTicket;
      lastCreatedLoginTicket = null;
      return value;
    },
  };
}

async function runRealNshUiAgainstGateway(opts: {
  label: string;
  proxyPort: number;
  token: string;
  surface: 'wide' | 'mobile' | 'tour';
  scanLink?: string;
  locale?: string;
  steps: string[];
}) {
  const tempDir = path.join(root, `nsh-${opts.label}-${randomUUID().slice(0, 8)}`);
  const driverDir = path.join(nshRoot, 'tests', `.live-swarm-${randomUUID().slice(0, 8)}`);
  await mkdir(tempDir, { recursive: true });
  await mkdir(driverDir, { recursive: true });
  try {
    const appDir = stageIsolatedNshRoot(nshRoot, tempDir);
    const hostFile = path.join(appDir, 'live-gateway-host.js');
    await writeFile(
      path.join(appDir, 'nsh.json'),
      JSON.stringify({
        name: `Yuri Swarm Settings (${opts.label})`,
        id: `example.yuri.swarm.live.${opts.label.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
        version: '0.1.0',
        build: 1,
        theme: path.join(appDir, 'theme.json'),
        web: { host: './live-gateway-host.js' },
        capabilities: {
          clipboard: true,
          host: ['connection.list', 'runtime.request', 'settings.fixture.scope', 'settings.fixture.scopeAudit', 'camera.canScan', 'camera.scan', 'desktop.ssh.saved'],
        },
      }),
    );
    await writeFile(
      path.join(appDir, 'tsconfig.json'),
      JSON.stringify({ extends: path.join(nshRoot, 'tsconfig.json'), include: ['*.tsx', '*.ts'] }),
    );

    // Pure production surface wrapper (no test chrome buttons) so real NSH Chromium renders exact user UI.
    const appEntry =
      opts.surface === 'tour'
        ? `import { mount } from 'nsh';
import { DesktopSetupTour } from './desktop-setup-tour';
import { language } from './i18n';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
language.set('zh-CN');
function Tour() {
  const boot = settingsEngineFixtureBoot();
  return <If when={boot.mounted()}><DesktopSetupTour firstRun initialStep={3} /></If>;
}
mount(Tour);`
        : opts.surface === 'wide'
        ? `import { mount } from 'nsh';
import { createNavStack, NavStack } from 'nsh/base';
import { language } from './i18n';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
import { WideSettingsPage } from './wide-settings';

language.set(${JSON.stringify(opts.locale ?? 'zh-CN')});
function LiveWideApp() {
  const boot = settingsEngineFixtureBoot();
  const nav = createNavStack([{ page: 'wide' as const }]);
  return (
    <If when={boot.mounted()}>
      <NavStack state={nav} class="flex-1">
        {() => (
          <WideSettingsPage
            initialRoute={{ page: 'swarm' }}
            active={boot.active()}
            onClose={() => undefined}
            onConnect={() => undefined}
          />
        )}
      </NavStack>
    </If>
  );
}
mount(LiveWideApp);
`
        : `import { mount } from 'nsh';
import { createNavStack, NavPage, NavStack } from 'nsh/base';
import { language } from './i18n';
import { SettingsHome, SettingsPage, type SettingsRoute } from './settings';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';

language.set(${JSON.stringify(opts.locale ?? 'zh-CN')});
type Route = { page: 'home' } | SettingsRoute;
function LiveMobileApp() {
  const boot = settingsEngineFixtureBoot();
  const nav = createNavStack<Route>([{ page: 'home' }]);
  const callbacks = {
    onOpen: (route: SettingsRoute) => nav.push(route),
    onBack: () => nav.pop(),
    onConnect: () => undefined,
  };
  return (
    <If when={boot.mounted()}>
      <NavStack state={nav} class="flex-1">
        {route => {
          if (route.page === 'home') {
            return (
              <NavPage title="Settings" headerBackTitle="" class="flex-1">
                <SettingsHome {...callbacks} showTitle={false} active={boot.active() && nav.routes().at(-1) === route} />
              </NavPage>
            );
          }
          return (
            <SettingsPage
              {...callbacks}
              {...route}
              active={boot.active() && nav.routes().at(-1) === route}
            />
          );
        }}
      </NavStack>
    </If>
  );
}
mount(LiveMobileApp);
`;
    await writeFile(path.join(appDir, 'App.tsx'), appEntry);

    await writeFile(
      hostFile,
      `export function createHost() {
  const baseUrl = ${JSON.stringify(`http://127.0.0.1:${opts.proxyPort}`)};
  const token = ${JSON.stringify(opts.token)};
  const hostID = 'local';
  const lease = 'live-gateway-lease-1';
  const runtimeScope = { hostID, lease };
  return {
    async call(name, input) {
      if (name === 'camera.canScan') return ${opts.surface === 'mobile'};
      if (name === 'desktop.ssh.saved') return { hosts: [], partial: false };
      if (name === 'camera.scan') return ${JSON.stringify(opts.scanLink ?? '')};
      if (name === 'connection.list') {
        return {
          connections: [{ id: hostID, label: 'Workstation', url: baseUrl, authorizationID: 'live-auth', transportID: 'live-http', lastUsedAt: 0 }],
          selected: hostID,
          runtimeScope,
        };
      }
      if (name === 'settings.fixture.scope') return true;
      if (name === 'settings.fixture.scopeAudit') return { lists: 1, admitted: 0, rejected: 0, selected: hostID, runtimeScope };
      if (name !== 'runtime.request') throw new Error('Unexpected native call: ' + name);
      const method = (input.method || 'GET').toUpperCase();
      const headers = { authorization: 'Bearer ' + token };
      let body;
      if (input.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(input.body);
      }
      const res = await fetch(baseUrl + input.path, { method, headers, body });
      const text = await res.text();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); } catch { parsed = text; }
      }
      return { status: res.status, body: parsed };
    },
  };
}
`,
    );

    const driverFile = path.join(driverDir, 'live-swarm.test.tsx');
    await writeFile(
      driverFile,
      [
        'import { expect, open, test } from "nsh/test";',
        `test(${JSON.stringify(`live NSH UI -> real Gateway ${opts.label}`)}, async () => {`,
        `  const app = await open(${JSON.stringify(path.join(appDir, 'App.tsx'))});`,
        '  try {',
        ...opts.steps.map(s => `    ${s}`),
        '  } finally { app.dispose(); }',
        '});',
      ].join('\n'),
    );

    const proc = Bun.spawn([nshBin, 'test', driverFile, '--target', 'web'], {
      cwd: appDir,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      const diagnostic = `${stdout}\n${stderr}`.replace(/Y[IR]1:\S+|[a-f0-9]{64,}/gi, '[redacted]');
      throw new Error(`NSH live UI test [${opts.label}] failed (exit ${exitCode}):\n${diagnostic}`);
    }
    return `${stdout}\n${stderr}`;
  } finally {
    await rm(driverDir, { recursive: true, force: true });
    await rm(tempDir, { recursive: true, force: true });
  }
}

try {
  const xdgConfig = path.join(root, 'config');
  await mkdir(path.join(xdgConfig, 'opencode'), { recursive: true });
  await writeFile(
    path.join(xdgConfig, 'opencode', 'opencode.jsonc'),
    JSON.stringify(
      {
        provider: {
          liveImported: {
            options: {
              baseURL: 'http://127.0.0.1:4321',
              apiKey: 'sk-should-be-stripped-by-gateway',
            },
          },
        },
      },
      null,
      2,
    ),
  );

  // Propagate only env-provided SDK paths (no hardcoded sibling repository locations).
  Object.assign(process.env, {
    HOME: root,
    XDG_CONFIG_HOME: xdgConfig,
    YURI_TANDEM_SDK_PATH: tandemSdkPath,
    YURI_TANDEM_NATIVE_LIB: tandemNativeLib,
    TANDEM_SDK_LIB_PATH: tandemNativeLib,
    YURI_FOLIO_SDK_PATH: folioSdkPath,
    YURI_FOLIO_LIB_PATH: folioLibPath,
  });

  const { TandemDirectoryServer } = await import(tandemServerPath);
  const authority = await TandemDirectoryServer.start({
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(root, 'authority'),
    allowSelfRegistration: true,
  });
  teardown.push(async () => {
    await (authority.stop ?? authority.close).call(authority);
  });

  Object.assign(process.env, {
    YURI_TANDEM_DIRECTORY_URL: authority.directoryUrl,
    YURI_TANDEM_RELAY_URL: authority.relayUrl,
    YURI_TANDEM_ISSUER_ID: authority.issuerId,
  });

  const { startGatewayServer } = await import(path.join(yuriRoot, 'packages/gateway/src/server.ts'));

  async function openGateway(name: string) {
    const gateway = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      runtime: 'test',
      dataDir: path.join(root, `gw-${name}`),
      attachSignals: false,
      opencodeMode: 'builtin',
      opencodeWorkspaceDir: root,
      messageQueueDispatchIntervalMs: 0,
    });
    teardown.push(() => gateway.stop());
    const token = await gateway.ensureDesktopLocalClientToken();
    const port = gateway.getPort();
    const proxy = startCorsPassThrough(port);

    async function http(subPath: string, method = 'GET', body?: unknown) {
      const res = await fetch(`http://127.0.0.1:${port}/api/yuri/swarm/${subPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    }

    async function controllerRequest(reqPath: string, method = 'GET', body?: unknown): Promise<unknown> {
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => null);
      if (res.status >= 200 && res.status < 300) return json;
      throw Object.assign(
        new Error(json?.error?.message || json?.error || `HTTP ${res.status}`),
        { status: res.status, code: json?.code, error: json?.error },
      );
    }

    const status = await http('status');
    assert.equal(status.status, 200, `${name} status failed`);
    assert.equal(status.body?.available, true, `${name} Tandem unavailable: ${status.body?.reason}`);
    return { port, proxy, token, http, controllerRequest, stop: () => gateway.stop() };
  }

  const gwA = await openGateway('A');
  const gwB = await openGateway('B');
  console.log(`[1/6] Started real TandemDirectoryServer + Gateway A (:${gwA.port}) + Gateway B (:${gwB.port})`);

  await runRealNshUiAgainstGateway({
    label: 'A-trial', proxyPort: gwA.proxy.port, token: gwA.token, surface: 'wide', locale: 'zh-CN',
    steps: [
      'await app.setViewport(1180, 820);',
      'await app.waitFor("id:swarm-sync-trial");',
      ...(screenshotDir ? [`await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'trial.png'))});`] : []),
      'await app.press("id:swarm-sync-trial");',
      'await app.waitFor("id:swarm-copy-enrollment");',
      ...(screenshotDir ? [`await app.wait(250); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'save.png'))});`] : []),
      'await app.press("id:swarm-copy-enrollment");',
      'await app.waitUntil(() => app.clipboard().includes(" net-"));',
      'expect(app.clipboard().startsWith("YR1:")).toBe(false);',
      'await app.waitFor("id:swarm-enrollment-receipt", {state:"gone"});',
      'await app.waitFor("id:settings-swarm-account-summary");',
    ],
  });
  const registration = gwA.proxy.takeRegistration();
  assert.ok(registration);
  const founder = (await gwA.http('status')).body.self;
  const accountId = founder.accountId;
  const backup = formatSwarmRecovery({ ...registration, accountId });
  const localDeviceId = (await gwA.http('status')).body.self.deviceId;
  await runRealNshUiAgainstGateway({
    label: 'A-register-config',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    steps: [
      'await app.setViewport(1180, 820);',
      'await app.waitFor("id:settings-swarm-account-summary");',

      `await app.press(${JSON.stringify(`id:settings-swarm-device-expand-${localDeviceId}`)});`,
      // Config tab: real GET /config, POST /config/file/reconcile, native-import preview/apply
      'await app.press("id:settings-swarm-tab-config");',
      'await app.waitFor("id:swarm-config-file");',
      'await app.press("id:swarm-config-file");',
      'await app.press("id:settings-swarm-config-edit");',
      'await app.waitFor("id:settings-swarm-config-editor");',
      'await app.press("id:settings-swarm-config-reconcile");',
      waitForLabel('settings.swarm.config.reconciledToast'),
      'await app.press("id:settings-swarm-config-import-preview");',
      'await app.waitFor("id:settings-swarm-import-item-native:provider:liveImported");',
      `expect(app.texts().join("\\n")).toContain(${JSON.stringify(settingsDict['settings.swarm.config.importStripsCredentials'])});`,
      'await app.press("id:settings-swarm-config-import-apply");',
      waitForLabel('settings.swarm.config.importAppliedToast'),
    ],
  });

  const statusA1 = await gwA.http('status');
  assert.equal(statusA1.body.connected, true);
  assert.equal(statusA1.body.workspaceReady, true);
  const sample = await gwA.http('traffic?sample=1');
  assert.equal(sample.status, 200);
  assert.ok(Number.isSafeInteger(sample.body.sent) && Number.isSafeInteger(sample.body.received));
  assert.equal(statusA1.body.directoryUrl, authority.directoryUrl);
  assert.equal(Object.hasOwn(statusA1.body, 'relayUrl'), false);
  const networkId: string = statusA1.body.self.networkId;
  const enrollment = formatTandemEnrollment({ ...founder, directoryUrl: authority.directoryUrl });
  assert.ok(!enrollment.includes(registration.accountRecoveryKey));
  assert.ok(backup.startsWith('YR1:'));

  const ctrlA = createSwarmSettingsController({ request: gwA.controllerRequest, current: () => true });
  await ctrlA.refreshAll();
  await ctrlA.refreshSection('config');
  assert.equal(
    (ctrlA.state().config!.document.providers as Record<string, { baseURL?: string }>).liveImported?.baseURL,
    'http://127.0.0.1:4321',
  );
  assert.deepEqual(
    (ctrlA.state().config!.document.providers as Record<string, { apiKey?: unknown }>).liveImported?.apiKey,
    { secretRef: 'provider/liveImported' },
  );
  assert.equal(JSON.stringify(ctrlA.state().config!.document).includes('sk-should-be-stripped-by-gateway'), false);

  const editedDoc = structuredClone(ctrlA.state().config!.document) as Record<string, Record<string, unknown>>;
  editedDoc.providers = {
    ...(editedDoc.providers ?? {}),
    patchedByUi: { baseURL: 'https://patched.example.com', enabled: true },
  };
  editedDoc.preferences = { ...(editedDoc.preferences ?? {}), theme: 'dark' };
  const patchedCfg = await ctrlA.saveConfig(JSON.stringify(editedDoc, null, 2));
  assert.equal(
    (patchedCfg.document.providers as Record<string, { baseURL?: string }>).patchedByUi?.baseURL,
    'https://patched.example.com',
  );
  console.log(`[2/6] Device A provisioned through the account controller, reconciled, imported OpenCode config & patched yuri.jsonc`);

  // Keep the joining UI open until approval on the other device.
  const joining = runRealNshUiAgainstGateway({
    label: 'B-signIn-pending-zh',
    proxyPort: gwB.proxy.port,
    token: gwB.token,
    surface: 'mobile',
    locale: 'zh-CN',
    steps: [
      'await app.setViewport(390, 844);',
      'await app.waitFor("id:settings-nav-swarm");',
      'await app.press("id:settings-nav-swarm");',
      'await app.waitFor("id:settings-swarm-scan");',
      'expect(app.shows("id:settings-swarm-auth-mode-register")).toBe(false);',
      'await app.press("id:settings-swarm-show-link");',
      'await app.waitFor("id:settings-swarm-auth-invite");',
      `await app.type("id:settings-swarm-auth-invite", ${JSON.stringify(enrollment)});`,
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-join-pending-card");',
      'expect(app.shows("id:settings-swarm-claim-decision")).toBe(false);',
      'await app.waitFor("id:settings-swarm-account-summary", { timeout: 60000 });',
    ],
  });
  await Promise.race([joining, (async () => {
    for (let i = 0; i < 600 && !gwB.proxy.seenPaths.has('POST /api/yuri/swarm/account/signIn:200'); i++) await Bun.sleep(100);
  })()]);
  const pendingOnA = await gwA.http('account/pending');
  assert.equal(pendingOnA.status, 200);
  assert.equal(pendingOnA.body.requests.length, 1);
  const joinRequestId: string = pendingOnA.body.requests[0].requestId;
  const deviceBId: string = pendingOnA.body.requests[0].deviceIdentity;
  console.log(`[3/6] Device B signed in via real NSH mobile UI -> pending card retained joinRequestId`);

  // STEP 3: Device A approves Device B via real NSH wide UI; Device B claims decision and becomes active
  await runRealNshUiAgainstGateway({
    label: 'A-approve-B',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    steps: [
      'await app.setViewport(1180, 820);',
      `await app.waitFor(${JSON.stringify(`id:settings-swarm-pending-${joinRequestId}`)});`,
      ...(screenshotDir ? [`await app.wait(250); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'approval.png'))});`] : []),
      `await app.press(${JSON.stringify(`id:settings-swarm-approve-${joinRequestId}`)});`,
      `await app.waitFor(${JSON.stringify(`id:settings-swarm-pending-${joinRequestId}`)}, { state: "gone" });`,
    ],
  });

  await joining;
  assert.equal((await gwB.http('status')).body.workspaceReady, true);
  console.log(`[4/7] Device A approved Device B via real NSH UI; Device B claimed decision and became active`);

  // STEP 3.5: Tandem one-time login invitation end-to-end (A creates QR/link -> refreshes -> C submits -> pending -> A approves -> C active -> signed-in C refuses implicit switch)
  const gwC = await openGateway('C');
  await runRealNshUiAgainstGateway({
    label: 'C-local-onboarding', proxyPort: gwC.proxy.port, token: gwC.token, surface: 'tour',
    steps: [
      'await app.setViewport(680, 588);',
      'await app.waitFor("id:desktop-tour-connect-skip");',
      ...(screenshotDir ? [`await app.wait(500); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'optional-sync.png'))});`] : []),
      'await app.press("id:desktop-tour-connect-skip");',
      'await app.waitFor("id:desktop-tour-act-ready");',
    ],
  });
  assert.ok(![...gwC.proxy.seenPaths].some(path => path.includes('/swarm/account/')), 'Local onboarding must not request account credentials');
  await runRealNshUiAgainstGateway({
    label: 'C-sync-onboarding', proxyPort: gwC.proxy.port, token: gwC.token, surface: 'tour',
    steps: [
      'await app.setViewport(680, 588);',
      'await app.waitFor("id:desktop-tour-sync-login");',
      'await app.press("id:desktop-tour-sync-login");',
      'await app.waitFor("id:settings-swarm-auth-invite");',
      ...(screenshotDir ? [`await app.wait(400); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'tour-login.png'))});`] : []),
    ],
  });
  await runRealNshUiAgainstGateway({
    label: 'C-sync-settings', proxyPort: gwC.proxy.port, token: gwC.token, surface: 'wide',
    steps: [
      'await app.setViewport(1180, 820);',
      'await app.waitFor("id:settings-swarm-auth-invite");',
      'expect(app.shows("id:settings-swarm-account-summary")).toBe(false);',
      'expect(app.shows("id:settings-swarm-invite-create")).toBe(false);',
      ...(screenshotDir ? [`await app.wait(300); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'sync-settings.png'))});`] : []),
    ],
  });
  const desktopInviteShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-login-invite-zh.png') : null;
  const mobileLoginPendingShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-login-pending-zh.png') : null;

  await runRealNshUiAgainstGateway({
    label: 'A-create-login-invite-zh',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    locale: 'zh-CN',
    steps: [
      'await app.setViewport(1180, 820);',
      'await app.waitFor("id:swarm-device-add");',
      'await app.press("id:swarm-device-add");',
      'await app.waitFor("id:swarm-add-ssh");',
      'await app.press("id:swarm-add-ssh");',
      'await app.waitFor("id:swarm-deploy");',
      'await app.press("id:swarm-ssh-close");',
      'await app.waitFor("id:swarm-deploy", { state: "gone" });',
      'await app.press("id:swarm-device-add");',
      'await app.waitFor("id:settings-swarm-invite-create");',
      'await app.press("id:settings-swarm-invite-create");',
      'await app.waitFor("id:settings-swarm-invite-qr");',
      'await app.waitFor("id:swarm-mobile-download");',
      'await app.waitFor("id:swarm-mobile-download-qr");',
      'expect(app.texts()).toContain("前往 Yuri 官网下载");',
      'expect(app.shows("id:settings-swarm-invite-refresh")).toBe(false);',
      // Device C consumes this ticket before the screenshot is shared.
      ...(desktopInviteShot
        ? [
            'await app.wait(200);',
            `await app.screenshot(${JSON.stringify(desktopInviteShot)});`,
          ]
        : []),
      'await app.press("id:settings-swarm-invite-copy");',
      'await app.waitUntil(() => app.clipboard().startsWith("yuri://login?issuer=") && app.clipboard().includes("&ticket=") && app.clipboard() === app.value("id:settings-swarm-invite-copy-input"));',
    ],
  });

  const issuedTicket = gwA.proxy.takeLastLoginTicket();
  assert.ok(issuedTicket, 'Expected live Gateway createLoginTicket response');
  assert.equal(/^[0-9a-f]{64}$/.test(issuedTicket.issuerId), true, 'Expected 64-hex issuerId');
  assert.equal(/^[0-9a-f]{64}$/.test(issuedTicket.ticket), true, 'Expected 64-hex ticket');
  const liveLoginLink = `yuri://login?issuer=${issuedTicket.issuerId}&ticket=${issuedTicket.ticket}`;
  const parsedTicket = issuedTicket.ticket;

  // Device C (signed out): rejects legacy yuri://connect link, submits a valid link directly for approval
  await runRealNshUiAgainstGateway({
    label: 'C-redeem-login-link-zh',
    proxyPort: gwC.proxy.port,
    token: gwC.token,
    surface: 'mobile',
    locale: 'zh-CN',
    steps: [
      'await app.setViewport(390, 844);',
      'await app.waitFor("id:settings-nav-swarm");',
      'await app.press("id:settings-nav-swarm");',
      'await app.waitFor("id:swarm-sync-art");',
      'await app.waitFor("id:settings-swarm-show-link");',
      'const viewport = app.layout("id:settings-swarm-scroll");',
      'const art = app.layout("id:swarm-sync-art");',
      'const security = app.layout("id:swarm-sync-security");',
      'expect(Math.abs(art.y + security.y + security.height - 2 * viewport.y - viewport.height)).toBeLessThan(48);',
      ...(screenshotDir ? [`await app.wait(400); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'sync-mobile.png'))});`] : []),
      'await app.press("id:settings-swarm-show-link");',
      'await app.waitFor("id:settings-swarm-auth-invite");',
      // Legacy pairing link must be rejected locally without calling redeemLoginTicket
      'await app.type("id:settings-swarm-auth-invite", "yuri://connect?v=2&p=legacy");',
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("text:登录链接无效或已过期");',
      'expect(app.shows("id:settings-swarm-login-confirm-card")).toBe(false);',
    ],
  });

  // Verify ZERO redeemLoginTicket calls occurred for invalid input
  assert.equal(
    [...gwC.proxy.seenPaths].some(entry => entry.includes('/api/yuri/swarm/account/redeemLoginTicket')),
    false,
    'redeemLoginTicket must not be called for an invalid login link',
  );

  await runRealNshUiAgainstGateway({
    label: 'C-submit-login-link-zh',
    proxyPort: gwC.proxy.port,
    token: gwC.token,
    surface: 'mobile',
    locale: 'zh-CN',
    steps: [
      'await app.setViewport(390, 844);',
      'await app.waitFor("id:settings-nav-swarm");',
      'await app.press("id:settings-nav-swarm");',
      'await app.press("id:settings-swarm-show-link");',
      'await app.waitFor("id:settings-swarm-auth-invite");',
      `await app.type("id:settings-swarm-auth-invite", ${JSON.stringify(liveLoginLink)});`,
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-join-pending-card");',
      'expect(app.shows("id:settings-swarm-claim-decision")).toBe(false);',
      ...(mobileLoginPendingShot
        ? ['await app.wait(200);', `await app.screenshot(${JSON.stringify(mobileLoginPendingShot)});`]
        : []),
    ],
  });

  assert.ok(
    gwA.proxy.seenPaths.has('POST /api/yuri/swarm/account/createLoginTicket:200'),
    'Expected POST /api/yuri/swarm/account/createLoginTicket -> 200',
  );
  assert.ok(
    gwC.proxy.seenPaths.has('POST /api/yuri/swarm/account/redeemLoginTicket:200'),
    'Expected POST /api/yuri/swarm/account/redeemLoginTicket -> 200',
  );

  // Device A approves Device C join request created via one-time login ticket; Device C claims decision and becomes active
  const pendingAfterC = await gwA.http('account/pending');
  assert.equal(pendingAfterC.status, 200);
  assert.equal(pendingAfterC.body.requests.length, 1);
  const joinRequestC: string = pendingAfterC.body.requests[0].requestId;
  await runRealNshUiAgainstGateway({
    label: 'A-approve-C',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    steps: [
      'await app.setViewport(1180, 820);',
      `await app.waitFor(${JSON.stringify(`id:settings-swarm-pending-${joinRequestC}`)});`,
      `await app.press(${JSON.stringify(`id:settings-swarm-approve-${joinRequestC}`)});`,
      `await app.waitFor(${JSON.stringify(`id:settings-swarm-pending-${joinRequestC}`)}, { state: "gone" });`,
      waitForLabel('settings.swarm.pending.approvedToast'),
    ],
  });

  // C has already closed its login UI. Only the Gateway can claim this decision.
  const deadlineC = Date.now() + 20000;
  while (!(await gwC.http('status')).body.workspaceReady) {
    assert.ok(Date.now() < deadlineC, 'C did not activate after leaving the approval page');
    await Bun.sleep(300);
  }
  assert.equal(gwC.proxy.seenPaths.has('POST /api/yuri/swarm/account/claimDecision:200'), false);
  const ctrlC = createSwarmSettingsController({ request: gwC.controllerRequest, current: () => true });
  await ctrlC.refreshAll();
  assert.equal(ctrlC.state().status?.workspaceReady, true);

  // Signed-in device must reject implicit account switching via login ticket (both client guard and gateway 409)
  const freshTicketRes = await gwA.http('account/createLoginTicket', 'POST', {});
  assert.equal(freshTicketRes.status, 200);
  await assert.rejects(
    () =>
      ctrlC.redeemLoginTicket({
        issuerId: freshTicketRes.body.issuerId,
        ticket: freshTicketRes.body.ticket,
      }),
    (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'already_signed_in'),
  );
  const rawSignedInRedeem = await gwC.http('account/redeemLoginTicket', 'POST', {
    issuerId: freshTicketRes.body.issuerId,
    ticket: freshTicketRes.body.ticket,
  });
  assert.equal(rawSignedInRedeem.status, 409);
  assert.equal(rawSignedInRedeem.body?.code, 'already_signed_in');
  console.log(`[5/7] Verified Tandem one-time login invite QR/link -> C submit -> pending -> A approve -> C active -> signed-in 409 guard`);

  // Probe whether backend permissions.ts already accepts 'clipboard' with 'desktop' (keeps live test aligned as backend merges it)
  const probeClipboard = await gwA.http('permissions', 'PATCH', {
    deviceId: deviceBId,
    expectedRevision: 0,
    access: 'off',
    allowedServices: ['desktop', 'clipboard'],
  });
  const backendSupportsClipboard = probeClipboard.status === 200;
  if (backendSupportsClipboard) {
    // Reset to empty before UI interaction so UI drives every click from clean state
    await gwA.http('permissions', 'PATCH', {
      deviceId: deviceBId,
      expectedRevision: probeClipboard.body.policyRevision,
      access: 'off',
      allowedServices: [],
    });
  }
  const initialRev = backendSupportsClipboard ? 2 : 0;

  // STEP 4: Real NSH wide UI verifies clipboard+desktop dependency, grants folio/usage/config/knowledge (+desktop/clipboard),
  // verifies monitor /api/yuri/swarm/services + /api/yuri/swarm/traffic + /api/yuri/swarm/provider/traffic,
  // triggers sync & policy toggle, stores & grants Provider secret via /config/secrets/grants using real device directory,
  // and saves REDACTED desktop screenshots (zero accountId / recoveryKey / deviceId / plaintext secret)
  const desktopPermsShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-desktop-permissions.png') : null;
  const desktopServicesShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-desktop-services.png') : null;
  const desktopSecretsShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-desktop-secrets.png') : null;
  const servicesToGrant = backendSupportsClipboard
    ? ['desktop', 'clipboard', 'folio', 'usage', 'config', 'knowledge']
    : ['desktop', 'folio', 'usage', 'config', 'knowledge'];

  await runRealNshUiAgainstGateway({
    label: 'A-perms-monitor-sync-secrets',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    steps: [
      'await app.setViewport(1180, 820);',
      `await app.waitFor(${JSON.stringify(`id:settings-swarm-device-expand-${deviceBId}`)});`,
      ...(screenshotDir ? [`await app.wait(250); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'devices.png'))});`] : []),
      'expect(app.shows("id:swarm-tab-updates")).toBe(false);',
      'expect(app.shows("id:swarm-check")).toBe(false);',
      `await app.press(${JSON.stringify(`id:swarm-profile-${deviceBId}`)});`,
      'await app.waitFor("id:swarm-profile-dialog");',
      'await app.type("id:swarm-profile-name", "GPU Studio");',
      'await app.type("id:swarm-profile-description", "GPU · CUDA · Docker");',
      'await app.press("id:swarm-profile-save");',
      'await app.waitFor("text:GPU Studio");',
      'await app.waitFor("id:swarm-profile-save", {state:"gone"});',
      `await app.press(${JSON.stringify(`id:swarm-profile-${deviceBId}`)});`,
      'await app.waitFor("id:swarm-profile-description");',
      'expect(app.value("id:swarm-profile-description")).toBe("GPU · CUDA · Docker");',
      ...(screenshotDir ? [`await app.wait(200); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'device-profile.png'))});`] : []),
      'await app.press("id:swarm-profile-cancel");',
      'await app.waitFor("id:swarm-profile-dialog", {state:"gone"});',
      `await app.press(${JSON.stringify(`id:settings-swarm-device-expand-${deviceBId}`)});`,
      // Verify clipboard is disabled until desktop is authorized
      `const clipId = "id:settings-swarm-service-" + ${JSON.stringify(deviceBId)} + "-clipboard";`,
      'await app.waitFor(clipId);',
      'expect(app.accessibility(clipId).disabled).toBe(true);',
      `for (const svc of ${JSON.stringify(servicesToGrant)}) {`,
      `  const id = "id:settings-swarm-service-" + ${JSON.stringify(deviceBId)} + "-" + svc;`,
      `  await app.waitFor(id);`,
      `  await app.press(id);`,
      `  await app.waitUntil(() => app.accessibility(id).checked === "true");`,
      `}`,
      // Scroll account summary card (containing accountId/networkId/deviceId/instanceId) completely out of viewport before screenshot
      ...(desktopPermsShot
        ? [
            'await app.setViewport(1180, 500);',
            'await app.scroll("id:settings-swarm-scroll", 900);',
            'await app.wait(250);',
            `await app.screenshot(${JSON.stringify(desktopPermsShot)});`,
            'await app.setViewport(1180, 820);',
            'await app.scroll("id:settings-swarm-scroll", -900);',
            'await app.wait(150);',
          ]
        : []),

      // Services & Traffic tab: hits real monitor /api/yuri/swarm/services, /api/yuri/swarm/traffic, and /api/yuri/swarm/provider/traffic
      'await app.press("id:settings-swarm-tab-services");',
      waitForLabel('settings.swarm.traffic.recent'),
      waitForLabel('settings.swarm.traffic.window'),
      'await app.waitUntil(() => app.texts().some(t => t.endsWith("B/s")));',
      'expect(app.texts()).not.toContain("folio");',
      ...(desktopServicesShot
        ? ['await app.wait(250);', `await app.screenshot(${JSON.stringify(desktopServicesShot)});`]
        : []),

      // Sync tab: real POST /sync/trigger + PUT /sync/policy
      'await app.press("id:settings-swarm-tab-account");',
      `await app.press(${JSON.stringify(`id:settings-swarm-device-expand-${localDeviceId}`)});`,
      'await app.press("id:settings-swarm-tab-sync");',
      'await app.waitFor("id:settings-swarm-sync-now");',
      'await app.press("id:settings-swarm-sync-now");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-sync-now").disabled !== true);',
      'await app.waitFor("id:settings-swarm-sync-relay-transit-off");',
      'await app.press("id:settings-swarm-sync-relay-transit-off");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-sync-relay-transit-off").checked === "true");',

      ...(screenshotDir ? [`await app.wait(250); await app.screenshot(${JSON.stringify(path.join(screenshotDir, 'sync.png'))});`] : []),
      // Config tab: real Provider Secret write-only store + per-device /config/secrets/grants from real device directory (no plaintext, no duplicate URL)
      'await app.press("id:settings-swarm-tab-account");',
      'await app.press("id:settings-swarm-tab-config");',
      'await app.waitFor("id:settings-swarm-secret-provider-liveImported");',
      'expect(app.texts().join("\\n")).toContain("http://127.0.0.1:4321");',
      `const secretGrantId = "id:settings-swarm-secret-grant-provider-liveImported-" + ${JSON.stringify(deviceBId)};`,
      'await app.waitFor(secretGrantId);',
      'expect(app.accessibility(secretGrantId).disabled).toBe(true);',
      'await app.type("id:settings-swarm-secret-input-provider-liveImported", "sk-live-write-only-never-displayed");',
      'await app.press("id:settings-swarm-secret-save-provider-liveImported");',
      'expect(app.texts().join("\\n")).not.toContain("sk-live-write-only-never-displayed");',
      'await app.waitUntil(() => app.accessibility(secretGrantId).disabled !== true);',
      'await app.press(secretGrantId);',
      'await app.waitUntil(() => app.accessibility(secretGrantId).checked === "true");',
      'expect(app.texts().join("\\n")).not.toContain("sk-live-write-only-never-displayed");',
      ...(desktopSecretsShot
        ? ['await app.wait(250);', `await app.screenshot(${JSON.stringify(desktopSecretsShot)});`]
        : []),
      // Verify revoke and re-grant against real POST /config/secrets/grants
      'await app.press(secretGrantId);',
      'await app.waitUntil(() => app.accessibility(secretGrantId).checked === "false");',
      'await app.press(secretGrantId);',
      'await app.waitUntil(() => app.accessibility(secretGrantId).checked === "true");',
    ],
  });

  // Verify real monitor + config secret grant endpoints were all called and returned 200
  assert.ok(gwA.proxy.seenPaths.has('GET /api/yuri/swarm/services:200'), 'Expected GET /api/yuri/swarm/services -> 200');
  assert.ok(gwA.proxy.seenPaths.has('POST /api/yuri/swarm/sync/trigger:200'));
  assert.ok(gwA.proxy.seenPaths.has('PUT /api/yuri/swarm/sync/policy:200'));
  assert.ok(gwA.proxy.seenPaths.has('GET /api/yuri/swarm/traffic:200'), 'Expected GET /api/yuri/swarm/traffic -> 200');
  assert.ok(gwA.proxy.seenPaths.has('GET /api/yuri/swarm/provider/traffic:200'), 'Expected GET /api/yuri/swarm/provider/traffic -> 200');
  assert.ok(gwA.proxy.seenPaths.has('GET /api/yuri/swarm/config/providers:200'), 'Expected GET /api/yuri/swarm/config/providers -> 200');
  assert.ok(gwA.proxy.seenPaths.has('GET /api/yuri/swarm/config/secrets:200'), 'Expected GET /api/yuri/swarm/config/secrets -> 200');
  assert.ok(gwA.proxy.seenPaths.has('POST /api/yuri/swarm/config/secrets:200'), 'Expected POST /api/yuri/swarm/config/secrets -> 200');
  assert.ok(gwA.proxy.seenPaths.has('POST /api/yuri/swarm/config/secrets/grants:200'), 'Expected POST /api/yuri/swarm/config/secrets/grants -> 200');

  const secretsOnA = await gwA.http('config/secrets');
  assert.equal(secretsOnA.status, 200);
  const liveImportedMeta = secretsOnA.body?.secrets?.find((s: { secretRef: string }) => s.secretRef === 'provider/liveImported');
  assert.ok(liveImportedMeta?.hasLocalValue, 'Expected provider/liveImported secret stored locally');
  assert.deepEqual(liveImportedMeta?.authorizedDevices, [deviceBId]);
  assert.equal(JSON.stringify(secretsOnA.body).includes('sk-live-write-only-never-displayed'), false);

  const statusAAfterPerms = await gwA.http('status');
  const devBPolicy = statusAAfterPerms.body.devices.find((d: { deviceId: string }) => d.deviceId === deviceBId);
  assert.equal(devBPolicy?.fleetProfile?.name, 'GPU Studio');
  assert.equal(devBPolicy?.fleetProfile?.description, 'GPU · CUDA · Docker');
  assert.deepEqual(devBPolicy?.allowedServices, [...servicesToGrant].sort());
  assert.equal(devBPolicy?.policyRevision, initialRev + servicesToGrant.length);
  console.log(
    `[5/6] Device A persisted [${devBPolicy?.allowedServices.join(', ')}] (backendClipboard=${backendSupportsClipboard}) + verified real /services, /traffic, /provider/traffic & Sync via real NSH UI`,
  );

  // Also capture a redacted mobile Services & Traffic screenshot (390x844, zero account/recovery/device IDs)
  const mobileServicesShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-mobile-services.png') : null;
  if (mobileServicesShot) {
    await runRealNshUiAgainstGateway({
      label: 'A-mobile-services-shot',
      proxyPort: gwA.proxy.port,
      token: gwA.token,
      surface: 'mobile',
      steps: [
        'await app.setViewport(390, 844);',
        'await app.waitFor("id:settings-nav-swarm");',
        'await app.press("id:settings-nav-swarm");',
        'await app.waitFor("id:settings-swarm-tab-services");',
        'await app.press("id:settings-swarm-tab-services");',
        waitForLabel('settings.swarm.traffic.recent'),
        waitForLabel('settings.swarm.traffic.window'),
        'await app.waitUntil(() => app.texts().some(t => t.endsWith("B/s")));',
        'await app.wait(250);',
        `await app.screenshot(${JSON.stringify(mobileServicesShot)});`,
      ],
    });
  }

  // Check recovery via the account API, independent of the login UI.
  const currentEpoch: number = statusAAfterPerms.body.membershipEpoch;
  const signOutRes = await gwA.http('account/signOut', 'POST', { confirmRecoveryOrTransfer: true });
  assert.equal(signOutRes.status, 200);
  await ctrlA.recover({ accountId, networkId, accountRecoveryKey: registration.accountRecoveryKey, expectedEpoch: currentEpoch });
  const statusAAfterRecover = await gwA.http('status');
  assert.ok(statusAAfterRecover.body.membershipEpoch > currentEpoch);
  assert.equal(statusAAfterRecover.body.connected, true);
  assert.equal(statusAAfterRecover.body.workspaceReady, true);

  // Assert ZERO /api/yuri/swarm/migration/* and ZERO /api/client-auth/pairing/* requests were ever issued by the UI during the entire run
  const allSeenPaths = [...gwA.proxy.seenPaths, ...gwB.proxy.seenPaths, ...gwC.proxy.seenPaths];
  const migrationCalls = allSeenPaths.filter(entry =>
    entry.includes('/api/yuri/swarm/migration'),
  );
  assert.deepEqual(migrationCalls, [], `Unexpected swarm migration requests: ${migrationCalls.join(', ')}`);
  const legacyPairingCalls = allSeenPaths.filter(entry =>
    entry.includes('/api/client-auth/pairing'),
  );
  assert.deepEqual(legacyPairingCalls, [], `Unexpected legacy pairing requests: ${legacyPairingCalls.join(', ')}`);
  console.log(`[7/7] Device A recovered account via account API (new epoch=${statusAAfterRecover.body.membershipEpoch}); verified 0 migration & 0 legacy pairing requests`);
  if (screenshotDir) {
    console.log(`Saved redacted screenshots to ${screenshotDir}`);
  }
  console.log('ALL LIVE GATEWAY HTTP + REAL NSH UI VERIFICATION CHECKS PASSED!');
} finally {
  try {
    for (const stop of teardown.reverse()) {
      await Promise.race([
        Promise.resolve().then(() => stop()).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 3000)),
      ]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
process.exit(0);
