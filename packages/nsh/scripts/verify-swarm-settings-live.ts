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
      console.log(`  [proxy:${targetPort}] ${req.method} ${incomingUrl.pathname} -> ${upstream.status} (${resBody.byteLength}B)`);
      const resHeaders = new Headers({
        'content-type': upstream.headers.get('content-type') || 'application/json',
        ...CORS_HEADERS,
      });
      return new Response(resBody, { status: upstream.status, headers: resHeaders });
    },
  });
  teardown.push(async () => { server.stop(true); });
  return { port: server.port, seenPaths };
}

async function runRealNshUiAgainstGateway(opts: {
  label: string;
  proxyPort: number;
  token: string;
  surface: 'wide' | 'mobile';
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
          host: ['connection.list', 'runtime.request', 'settings.fixture.scope', 'settings.fixture.scopeAudit'],
        },
      }),
    );
    await writeFile(
      path.join(appDir, 'tsconfig.json'),
      JSON.stringify({ extends: path.join(nshRoot, 'tsconfig.json'), include: ['*.tsx', '*.ts'] }),
    );

    // Pure production surface wrapper (no test chrome buttons) so real NSH Chromium renders exact user UI.
    const appEntry =
      opts.surface === 'wide'
        ? `import { mount } from 'nsh';
import { createNavStack, NavStack } from 'nsh/base';
import { language } from './i18n';
import { settingsEngineFixtureBoot } from './settings-engine-fixture-boot';
import { WideSettingsPage } from './wide-settings';

language.set(${JSON.stringify(opts.locale ?? 'en')});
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

language.set(${JSON.stringify(opts.locale ?? 'en')});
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
  const hostID = 'local-workspace';
  const lease = 'live-gateway-lease-1';
  const runtimeScope = { hostID, lease };
  return {
    async call(name, input) {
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
      throw new Error(`NSH live UI test [${opts.label}] failed (exit ${exitCode}):\n${stdout}\n${stderr}`);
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
    YURI_DISABLE_LEGACY_MIGRATION: '1',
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
  const accountId = `live-${randomUUID().slice(0, 8)}`;
  console.log(`[1/6] Started real TandemDirectoryServer + Gateway A (:${gwA.port}) + Gateway B (:${gwB.port})`);

  // STEP 1: Real NSH wide UI registers Device A, captures one-time recovery key, reconciles & imports OpenCode config
  const step1Out = await runRealNshUiAgainstGateway({
    label: 'A-register-config',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    steps: [
      'await app.setViewport(1180, 820);',
      'await app.waitFor("id:settings-swarm-auth-account-id");',
      'expect(app.shows("id:settings-swarm-auth-credential")).toBe(false);',
      'await app.press("id:settings-swarm-auth-mode-register");',
      `await app.type("id:settings-swarm-auth-account-id", ${JSON.stringify(accountId)});`,
      'await app.press("id:settings-swarm-auth-optional-toggle");',
      'await app.waitFor("id:settings-swarm-auth-device-name");',
      'await app.type("id:settings-swarm-auth-device-name", "Workstation A");',
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-recovery-key-value");',
      'const texts = app.texts();',
      'const keyIdx = texts.indexOf("Recovery key");',
      'const recoveryKey = keyIdx >= 0 ? texts[keyIdx + 1] : "";',
      'expect(recoveryKey.length).toBeGreaterThan(8);',
      'console.log("CAPTURED_RECOVERY_KEY=" + recoveryKey);',
      'await app.press("id:settings-swarm-recovery-confirm");',
      'await app.waitFor("id:settings-swarm-recovery-key-value", { state: "gone" });',
      'await app.waitFor("id:settings-swarm-account-summary");',

      // Config tab: real GET /config, POST /config/file/reconcile, native-import preview/apply
      'await app.press("id:settings-swarm-tab-config");',
      'await app.waitFor("id:settings-swarm-config-editor");',
      'await app.press("id:settings-swarm-config-reconcile");',
      'await app.waitFor("text:Reconciled yuri.jsonc with disk");',
      'await app.press("id:settings-swarm-config-import-preview");',
      'await app.waitFor("id:settings-swarm-import-item-native:provider:liveImported");',
      'expect(app.texts().join("\\n")).toContain("Credentials stripped");',
      'await app.press("id:settings-swarm-config-import-apply");',
      'await app.waitFor("text:Selected declarations imported");',
    ],
  });

  const keyMatch = step1Out.match(/CAPTURED_RECOVERY_KEY=([^\s\n]+)/);
  assert.ok(keyMatch, `Failed to capture recovery key from NSH UI output:\n${step1Out}`);
  const accountRecoveryKey = keyMatch[1]!;
  const statusA1 = await gwA.http('status');
  assert.equal(statusA1.body.connected, true);
  assert.equal(statusA1.body.workspaceReady, true);
  const networkId: string = statusA1.body.self.networkId;

  const ctrlA = createSwarmSettingsController({ request: gwA.controllerRequest, current: () => true });
  await ctrlA.refreshAll();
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
  console.log(`[2/6] Device A registered via real NSH UI, showed one-time recovery key, reconciled, imported OpenCode config & patched yuri.jsonc`);

  // STEP 2: Real NSH mobile UI (390x844, zh-CN) captures redacted signed-out auth screens (Sign in / Register / Recover)
  // BEFORE typing any accountId/networkId, verifying stacked layout, short placeholders, no accountCredential, and no truncation;
  // then signs in Device B and verifies pending approval card + claimDecision
  const mobileZhSignInShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-mobile-zh-signin.png') : null;
  const mobileZhRegisterShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-mobile-zh-register.png') : null;
  const mobileZhRecoverShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-mobile-zh-recover.png') : null;
  const mobileAuthShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-mobile.png') : null;
  await runRealNshUiAgainstGateway({
    label: 'B-signIn-pending-zh',
    proxyPort: gwB.proxy.port,
    token: gwB.token,
    surface: 'mobile',
    locale: 'zh-CN',
    steps: [
      'await app.setViewport(390, 844);',
      'await app.waitFor("id:settings-nav-swarm");',
      'await app.press("id:settings-nav-swarm");',
      'await app.waitFor("id:settings-swarm-auth-account-id");',
      'expect(app.shows("id:settings-swarm-auth-credential")).toBe(false);',
      'expect(app.shows("id:settings-swarm-auth-device-name")).toBe(false);',
      ...(mobileZhSignInShot
        ? [
            'await app.wait(200);',
            `await app.screenshot(${JSON.stringify(mobileZhSignInShot)});`,
            ...(mobileAuthShot ? [`await app.screenshot(${JSON.stringify(mobileAuthShot)});`] : []),
          ]
        : []),
      'await app.press("id:settings-swarm-auth-mode-register");',
      'await app.wait(150);',
      ...(mobileZhRegisterShot ? [`await app.screenshot(${JSON.stringify(mobileZhRegisterShot)});`] : []),
      'await app.press("id:settings-swarm-auth-mode-recover");',
      'await app.waitFor("id:settings-swarm-auth-recovery-key");',
      'await app.wait(150);',
      ...(mobileZhRecoverShot ? [`await app.screenshot(${JSON.stringify(mobileZhRecoverShot)});`] : []),
      'await app.press("id:settings-swarm-auth-mode-signIn");',
      'await app.waitFor("id:settings-swarm-auth-network-id");',
      `await app.type("id:settings-swarm-auth-account-id", ${JSON.stringify(accountId)});`,
      `await app.type("id:settings-swarm-auth-network-id", ${JSON.stringify(networkId)});`,
      'await app.press("id:settings-swarm-auth-optional-toggle");',
      'await app.waitFor("id:settings-swarm-auth-device-name");',
      'await app.type("id:settings-swarm-auth-device-name", "Laptop B");',
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-join-pending-card");',
      'await app.waitFor("id:settings-swarm-claim-decision");',
      'await app.press("id:settings-swarm-claim-decision");',
      'await app.waitFor("text:仍在等待已有设备批准。");',
    ],
  });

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
      `await app.press(${JSON.stringify(`id:settings-swarm-approve-${joinRequestId}`)});`,
      `await app.waitFor(${JSON.stringify(`id:settings-swarm-pending-${joinRequestId}`)}, { state: "gone" });`,
      'await app.waitFor("text:Device approved");',
    ],
  });

  const ctrlB = createSwarmSettingsController({ request: gwB.controllerRequest, current: () => true });
  const claimed = await ctrlB.claimDecision(joinRequestId);
  assert.equal(claimed.state, 'active');
  assert.equal(ctrlB.state().status?.workspaceReady, true);
  console.log(`[4/6] Device A approved Device B via real NSH UI; Device B claimed decision and became active`);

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
      `await app.waitFor(${JSON.stringify(`text:Policy v${initialRev + servicesToGrant.length}`)});`,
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
      'await app.waitFor("text:Published Services");',
      'await app.waitFor("text:Traffic & Routing");',
      'expect(app.texts().join("\\n")).toContain("folio");',
      ...(desktopServicesShot
        ? ['await app.wait(250);', `await app.screenshot(${JSON.stringify(desktopServicesShot)});`]
        : []),

      // Sync tab: real POST /sync/trigger + PUT /sync/policy
      'await app.press("id:settings-swarm-tab-sync");',
      'await app.waitFor("id:settings-swarm-sync-now");',
      'await app.press("id:settings-swarm-sync-now");',
      'await app.waitFor("text:Sync completed");',
      'await app.waitFor("id:settings-swarm-sync-relay-transit-off");',
      'await app.press("id:settings-swarm-sync-relay-transit-off");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-sync-relay-transit-off").checked === "true");',

      // Config tab: real Provider Secret write-only store + per-device /config/secrets/grants from real device directory (no plaintext, no duplicate URL)
      'await app.press("id:settings-swarm-tab-config");',
      'await app.waitFor("id:settings-swarm-secret-provider-liveImported");',
      'expect(app.texts().join("\\n")).toContain("http://127.0.0.1:4321");',
      `const secretGrantId = "id:settings-swarm-secret-grant-provider-liveImported-" + ${JSON.stringify(deviceBId)};`,
      'await app.waitFor(secretGrantId);',
      'expect(app.accessibility(secretGrantId).disabled).toBe(true);',
      'await app.type("id:settings-swarm-secret-input-provider-liveImported", "sk-live-write-only-never-displayed");',
      'await app.press("id:settings-swarm-secret-save-provider-liveImported");',
      'await app.waitFor("text:Stored v1");',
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
  assert.deepEqual(devBPolicy?.allowedServices, [...servicesToGrant].sort());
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
        'await app.waitFor("text:Published Services");',
        'await app.wait(250);',
        `await app.screenshot(${JSON.stringify(mobileServicesShot)});`,
      ],
    });
  }

  // Verify real YL /api/yuri/swarm/migration/* endpoints against real Gateway A (zh-CN wide UI):
  // Clean Swarm account stays quietly collapsed -> expand -> real inventory + preflight ->
  // confirmed cutover (200) -> screenshot -> confirmed rollback (200) ->
  // two-step retire while no service is cut over -> real 409 cutover_required MUST NOT show success!
  const desktopZhMigrationShot = screenshotDir ? path.join(screenshotDir, 'UI-swarm-desktop-zh-migration.png') : null;
  await runRealNshUiAgainstGateway({
    label: 'A-migration-live-zh',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    locale: 'zh-CN',
    steps: [
      'await app.setViewport(1180, 820);',
      'await app.waitFor("id:settings-swarm-migration-collapsed");',
      'expect(app.shows("id:settings-swarm-migration-inventory")).toBe(false);',
      'await app.press("id:settings-swarm-migration-toggle");',
      'await app.waitFor("id:settings-swarm-migration-inventory");',
      'await app.press("id:settings-swarm-migration-inventory");',
      'await app.waitFor("id:settings-swarm-migration-inventory-summary");',
      'await app.press("id:settings-swarm-migration-preflight");',
      'await app.waitFor("id:settings-swarm-migration-svc-catalog");',
      'app.onDialog(d => d.buttons[1]);',
      'await app.press("id:settings-swarm-migration-cutover-catalog");',
      'await app.waitFor("id:settings-swarm-migration-rollback-catalog");',
      'expect(app.accessibility("id:settings-swarm-migration-retire-submit").disabled).toBe(true);',
      ...(desktopZhMigrationShot
        ? [
            'await app.scroll("id:settings-swarm-scroll", 960);',
            'await app.wait(250);',
            `await app.screenshot(${JSON.stringify(desktopZhMigrationShot)});`,
          ]
        : []),
      'await app.press("id:settings-swarm-migration-rollback-catalog");',
      'await app.waitFor("id:settings-swarm-migration-cutover-catalog");',
      // With 0 services currently cut over, two-step retire MUST fail closed (409) and NEVER show success toast
      'await app.press("id:settings-swarm-migration-retire-ack");',
      'await app.waitUntil(() => app.accessibility("id:settings-swarm-migration-retire-submit").disabled !== true);',
      'await app.press("id:settings-swarm-migration-retire-submit");',
      'await app.wait(300);',
      'expect(app.texts().join("\\n")).not.toContain("已退出旧配对");',
    ],
  });
  assert.ok(gwA.proxy.seenPaths.has('GET /api/yuri/swarm/migration/status:200'), 'Expected GET /api/yuri/swarm/migration/status -> 200');
  assert.ok(gwA.proxy.seenPaths.has('POST /api/yuri/swarm/migration/inventory:200'), 'Expected POST /api/yuri/swarm/migration/inventory -> 200');
  assert.ok(gwA.proxy.seenPaths.has('GET /api/yuri/swarm/migration/preflight:200'), 'Expected GET /api/yuri/swarm/migration/preflight -> 200');
  assert.ok(gwA.proxy.seenPaths.has('POST /api/yuri/swarm/migration/cutover:200'), 'Expected POST /api/yuri/swarm/migration/cutover -> 200');
  assert.ok(gwA.proxy.seenPaths.has('POST /api/yuri/swarm/migration/rollback:200'), 'Expected POST /api/yuri/swarm/migration/rollback -> 200');
  assert.ok(
    gwA.proxy.seenPaths.has('POST /api/yuri/swarm/migration/retire:409') ||
      gwA.proxy.seenPaths.has('POST /api/yuri/swarm/migration/retire:503'),
    'Expected POST /api/yuri/swarm/migration/retire fail-closed rejection (409/503)',
  );

  // STEP 5: Device A signs out, then recovers account through real NSH UI Recover form using saved one-time recovery key & epoch
  const currentEpoch: number = statusAAfterPerms.body.membershipEpoch;
  const signOutRes = await gwA.http('account/signOut', 'POST', { confirmRecoveryOrTransfer: true });
  assert.equal(signOutRes.status, 200);

  await runRealNshUiAgainstGateway({
    label: 'A-recover',
    proxyPort: gwA.proxy.port,
    token: gwA.token,
    surface: 'wide',
    steps: [
      'await app.setViewport(1180, 820);',
      'await app.waitFor("id:settings-swarm-auth-mode-recover");',
      'await app.press("id:settings-swarm-auth-mode-recover");',
      `await app.type("id:settings-swarm-auth-account-id", ${JSON.stringify(accountId)});`,
      `await app.type("id:settings-swarm-auth-network-id", ${JSON.stringify(networkId)});`,
      `await app.type("id:settings-swarm-auth-recovery-key", ${JSON.stringify(accountRecoveryKey)});`,
      `await app.type("id:settings-swarm-auth-expected-epoch", ${JSON.stringify(String(currentEpoch))});`,
      'await app.press("id:settings-swarm-auth-optional-toggle");',
      'await app.waitFor("id:settings-swarm-auth-device-name");',
      'await app.type("id:settings-swarm-auth-device-name", "Workstation A Recovered");',
      'await app.press("id:settings-swarm-auth-submit");',
      'await app.waitFor("id:settings-swarm-account-summary");',
      'await app.waitFor("text:Connected");',
    ],
  });

  const statusAAfterRecover = await gwA.http('status');
  assert.equal(statusAAfterRecover.body.connected, true);
  assert.equal(statusAAfterRecover.body.workspaceReady, true);
  console.log(`[6/6] Device A recovered account via real NSH UI Recover form (new epoch=${statusAAfterRecover.body.membershipEpoch})`);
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
