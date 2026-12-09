import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { settingsNavigationCapabilities, withSettingsNavigationProductionFixture } from './tests/settings-navigation-production-runner.mjs';

test('Android Projects uses the production Apps owner when the Host has enabled GUI plugins', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  withSettingsNavigationProductionFixture(root, ({ directory }) => {
    writeFileSync(path.join(directory, 'nsh.json'), JSON.stringify({
      name: 'Android Apps fixture', id: 'example.nsh.android-apps', version: '0.1.0', build: 1, theme: 'theme.json',
      capabilities: { host: [...settingsNavigationCapabilities, 'plugins.preview.present', 'plugins.preview.close', 'plugins.preview.sheetClosed'] },
    }));
    writeFileSync(path.join(directory, 'apps-host.js'), `import { createHost as base } from './host.js';
export function createHost() {
  const host = base();
  const probes = { inventory: 0, catalog: 0 };
  let pagesOpened = 0;
  return { ...host, call(name, input) {
    if (name === 'plugins.preview.close') return true;
    if (name !== 'plugins.preview.present') return host.call(name, input);
    if (input.kind === 'page') {
      pagesOpened++;
      return { closed: true };
    }
    if (input.kind !== 'catalog') throw Error('Unexpected GUI intent');
    // Each discovery is confirmed once per Host lease; a repeated offscreen probe fails loudly.
    if (++probes[input.inventoryOnly ? 'inventory' : 'catalog'] > 1) throw Error('Repeated GUI discovery');
    return { enabledPluginCount: 1, apps: input.inventoryOnly ? [] : [{key: '["fixture","page"]', pluginId: 'fixture', title: 'Registered app'}] };
  }};
}`);
    const bundle = spawnSync('bun', ['build', 'apps-host.js', '--target=browser', '--outfile', 'apps-host.bundle.js'], { cwd: directory, encoding: 'utf8' });
    expect(bundle.status, bundle.stderr).toBe(0);
    writeFileSync(path.join(directory, 'AndroidApps.test.ts'), `import { expect, open, test } from 'nsh/test';
test('Android Projects displays Apps and lists registered pages', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {}, network: {}, modules: { nsh: { platform: { os: 'android', version: '15' } } } });
  try {
    await app.waitFor('id:projects-open-search');
    await app.waitFor('id:projects-open-gui-apps');
    await app.press('id:projects-open-gui-apps');
    await app.waitFor('text:Registered app');
    await app.back(); await app.waitFor('id:gui-apps-sheet', { state: 'gone' });
    // Leaving home and returning keeps the confirmed entry and catalog for the same Host lease.
    await app.press('id:projects-open-search'); await app.waitFor('id:projects-search-results');
    await app.back(); await app.waitFor('id:projects-search-results', { state: 'gone' }); await app.waitFor('id:projects-open-gui-apps');
    await app.press('id:projects-open-gui-apps');
    await app.waitFor('text:Registered app');
    expect(app.shows('id:gui-apps-loading')).toBe(false);
    expect(app.shows('id:gui-apps-error')).toBe(false);
    // Opening a registered GUI page succeeds and returns cleanly to Projects without showing error state.
    await app.press('id:gui-app-["fixture","page"]');
    await app.waitFor('id:gui-apps-sheet', { state: 'gone' });
    await app.waitFor('id:projects-open-gui-apps');
    expect(app.shows('id:gui-apps-error')).toBe(false);
  } finally { app.dispose(); }
});

test('Android GUI preview reports the exact sheet completion', async () => {
  const app = await open('./Preview.tsx', { platform: 'android', host: { handlers: { 'plugins.preview.sheetClosed': true } } });
  try {
    await app.host.send('plugins.preview.sheet', { ticket: 'inline-preview', open: true, inlineOwner: 'resource-owner' });
    expect(app.shows('id:gui-preview-sheet')).toBe(false);
    await app.host.send('plugins.preview.sheet', { ticket: 'first-preview', open: true });
    await app.waitFor('id:gui-preview-close');
    await app.host.send('plugins.preview.sheet', { ticket: 'previous-preview', open: false });
    await app.host.send('plugins.preview.sheet', { ticket: 'inline-preview', open: false, inlineOwner: 'resource-owner' });
    expect(app.shows('id:gui-preview-close')).toBe(true);
    await app.back(); await app.waitFor('id:gui-preview-close', { state: 'gone' });
    await app.waitUntil(() => app.host.calls().some(call => call.name === 'plugins.preview.sheetClosed' && call.data.ticket === 'first-preview'));

    await app.host.send('plugins.preview.sheet', { ticket: 'second-preview', open: true });
    await app.waitFor('id:gui-preview-close');
    await app.host.send('plugins.preview.sheet', { ticket: 'second-preview', open: false });
    await app.waitFor('id:gui-preview-close', { state: 'gone' });
    await app.waitUntil(() => app.host.calls().some(call => call.name === 'plugins.preview.sheetClosed' && call.data.ticket === 'second-preview'));
  } finally { app.dispose(); }
});`);
    writeFileSync(path.join(directory, 'Preview.tsx'), `import { mount } from 'nsh';
import { AndroidGuiPreviewSheet } from './gui-apps-sheet';
mount(AndroidGuiPreviewSheet);
`);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', '--release', 'AndroidApps.test.ts', '--web-host', 'apps-host.bundle.js'], { cwd: directory, encoding: 'utf8', timeout: 30_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
}, 45_000);

test('Apps catalog and page retirement use the real NSH engine', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const directory = mkdtempSync(path.join(process.env.OPENCODE_TMP_DIR || tmpdir(), 'nsh-gui-apps-'));
  try {
    writeFileSync(path.join(directory, 'nsh.json'), JSON.stringify({
      name: 'GUI Apps headless', id: 'example.nsh.gui-apps', version: '0.1.0', build: 1, theme: path.join(root, 'theme.json'),
    }));
    writeFileSync(path.join(directory, 'App.tsx'), `
import { host, mount, signal, Text, View } from 'nsh';
import { createGuiAppsController } from ${JSON.stringify(path.join(root, 'gui-apps'))};
import { GuiAppsButton, GuiAppsSheet } from ${JSON.stringify(path.join(root, 'gui-apps-sheet'))};
import { language } from ${JSON.stringify(path.join(root, 'i18n'))};

function App() {
  const scope = signal({ hostID: 'A', lease: 'first' });
  const enabled = signal(0), active = signal(true), variant = signal('en');
  const audit = signal(''), log = value => audit.set(audit() + value + ' ');
  const finishList = new Map();
  let finishOpen, finishClose;
  const apps = createGuiAppsController({
    scope, active,
    source: {
      enabledPluginCount: () => enabled(),
      catalogVariant: () => variant(),
      createOwner(captured) {
        let pageStarted = false;
        return {
          list(signal) {
            log('list-' + captured.hostID);
            signal.addEventListener('abort', () => log('abort-' + captured.hostID));
            return new Promise((resolve, reject) => {
              finishList.set(captured.hostID, data => data === 'fail' ? reject(new Error('fixture')) : resolve({ apps: data, enabledPluginCount: 1 }));
            });
          },
          open(key) {
            pageStarted = true;
            log('open-' + captured.hostID + '-' + key);
            return new Promise(resolve => { finishOpen = resolve; });
          },
          close() {
            if (!pageStarted) return Promise.resolve();
            log('close-' + captured.hostID);
            return new Promise((resolve, reject) => { finishClose = outcome => { if (outcome === 'fail') reject(new Error('fixture')); else { pageStarted = false; resolve(); } }; });
          },
        };
      },
    },
  });
  language.set('en');
  host.on('fixture.apps.enable', () => enabled.set(1));
  host.on('fixture.apps.list', data => finishList.get(scope().hostID)(data));
  host.on('fixture.apps.old-list', data => finishList.get('A')(data));
  host.on('fixture.apps.opened', () => finishOpen());
  host.on('fixture.apps.closed', outcome => finishClose(outcome));
  host.on('fixture.apps.switch', () => scope.set({ hostID: scope().hostID === 'A' ? 'B' : 'C', lease: 'next-' + scope().hostID }));
  host.on('fixture.apps.hide', () => active.set(false));
  host.on('fixture.apps.show', () => active.set(true));
  host.on('fixture.apps.locale', () => variant.set('fr'));
  return <View class="flex-1"><GuiAppsButton apps={apps} /><Text testID="audit">{audit()}</Text><GuiAppsSheet apps={apps} /></View>;
}
mount(App);
`);
    writeFileSync(path.join(directory, 'Apps.test.ts'), `
import { expect, open, test } from 'nsh/test';
const pages = [{ key: 'one', pluginId: 'fixture', title: 'First app', icon: 'globe' }, { key: 'two', pluginId: 'fixture', title: 'Second app' }, { key: 'three', pluginId: 'fixture', title: 'Third app' }];
test('loading, retry, lease catalog reuse, empty catalog, open and exact close', async () => {
  const app = await open('./App.tsx');
  const send = (name, data) => app.host.send('fixture.apps.' + name, data ?? {});
  const entry = 'id:projects-open-gui-apps', sheet = 'id:gui-apps-sheet';
  const audit = value => app.waitUntil(() => app.texts().join(' ').includes(value));
  const count = value => app.texts().join(' ').split(value).length - 1;
  try {
    expect(app.shows(entry)).toBe(false);
    await send('enable'); await app.waitFor(entry);
    expect(app.texts().join(' ')).not.toContain('list-A');
    await app.press(entry); await app.waitFor(sheet); await app.waitFor('id:gui-apps-loading'); await audit('list-A');
    await send('list', 'fail'); await app.waitFor('id:gui-apps-error');
    await app.press('id:gui-apps-retry'); await app.waitFor('id:gui-apps-loading');
    await send('list', pages); await app.waitFor('id:gui-app-one');
    expect(app.shows('id:gui-app-two')).toBe(true);
    expect(app.shows('id:gui-app-three')).toBe(true);
    // The confirmed catalog lives for the Host lease: reopening shows it at once without another list.
    await send('hide'); await app.waitFor(sheet, { state: 'gone' }); await send('show');
    await app.press(entry); await app.waitFor('id:gui-app-one');
    expect(app.shows('id:gui-apps-loading')).toBe(false);
    expect(count('list-A')).toBe(2);
    await app.press('id:gui-app-one'); await app.waitFor(sheet, { state: 'gone' }); await audit('open-A-one');
    await app.press(entry); expect(app.shows(sheet)).toBe(false);
    await send('opened'); await audit('close-A');
    expect(count('close-A')).toBe(1);
    await app.press(entry); expect(app.shows(sheet)).toBe(false);
    await send('closed', 'fail'); await app.waitFor('id:gui-apps-error');
    await app.press('id:gui-apps-retry'); await app.waitFor('id:gui-apps-loading');
    expect(count('close-A')).toBe(2);
    await send('closed'); await app.waitFor('id:gui-app-one');
    expect(count('list-A')).toBe(2);
    // Page titles follow the locale, so a new locale reads the catalog again.
    await send('hide'); await app.waitFor(sheet, { state: 'gone' }); await send('locale'); await send('show');
    await app.press(entry); await app.waitFor('id:gui-apps-loading');
    expect(count('list-A')).toBe(3);
    await send('list', []); await app.waitFor('id:gui-apps-empty');
    await app.waitFor('id:file-preview-unavailable-artwork');
    expect(app.shows('id:gui-apps-retry')).toBe(false);
  } finally { app.dispose(); }
});

test('old Host results cannot populate or retire the replacement Host', async () => {
  const app = await open('./App.tsx');
  const send = (name, data) => app.host.send('fixture.apps.' + name, data ?? {});
  const entry = 'id:projects-open-gui-apps', sheet = 'id:gui-apps-sheet';
  const audit = value => app.waitUntil(() => app.texts().join(' ').includes(value));
  try {
    await send('enable'); await app.press(entry); await audit('list-A');
    await send('switch'); await app.waitFor(sheet, { state: 'gone' }); await audit('abort-A');
    await app.press(entry); await audit('list-B');
    await send('old-list', pages);
    expect(app.shows('id:gui-apps-loading')).toBe(true);
    expect(app.shows('id:gui-app-one')).toBe(false);
    await send('list', [pages[1]]);
    await app.waitFor('id:gui-app-two'); expect(app.shows('id:gui-app-one')).toBe(false);
    await app.press('id:gui-app-two'); await audit('open-B-two');
    await send('switch'); await audit('close-B');
    await app.press(entry); expect(app.shows(sheet)).toBe(false);
    await send('closed');
    await app.press(entry); await app.waitFor('id:gui-apps-loading'); await audit('list-C');
    await send('opened'); expect(app.shows('id:gui-apps-loading')).toBe(true);
    expect(app.texts().join(' ').match(/close-B/g).length).toBe(1);
  } finally { app.dispose(); }
});
`);
    writeFileSync(path.join(directory, 'CachedApp.tsx'), `
import { host, mount, signal, Text, View } from 'nsh';
import { createGuiAppsController } from ${JSON.stringify(path.join(root, 'gui-apps'))};
import { GuiAppsButton, GuiAppsSheet } from ${JSON.stringify(path.join(root, 'gui-apps-sheet'))};
import { language } from ${JSON.stringify(path.join(root, 'i18n'))};

function App() {
  const scope = signal({ hostID: 'A', lease: 'cold-start' });
  const durable = signal({ count: 1, apps: [{ key: 'kept', pluginId: 'fixture', title: 'Remembered app' }] });
  const audit = signal(''), log = value => audit.set(audit() + value + ' ');
  let finishList;
  const apps = createGuiAppsController({
    scope, active: () => true,
    source: {
      enabledPluginCount: () => durable().count,
      catalogVariant: () => 'en',
      cachedApps: (_scope, variant) => variant === 'en' ? durable().apps : undefined,
      remember: (_scope, _variant, catalog) => { log('remember-' + catalog.apps.length); durable.set({ count: catalog.enabledPluginCount, apps: catalog.apps }); },
      forget: () => { log('forget'); durable.set({ count: durable().count, apps: undefined }); },
      createOwner() {
        return {
          list() { log('list'); return new Promise(resolve => { finishList = resolve; }); },
          open(key) { log('open-' + key); return Promise.reject(new Error('fixture page missing')); },
          close: () => Promise.resolve(),
        };
      },
    },
  });
  language.set('en');
  host.on('fixture.apps.list', data => finishList({ apps: data, enabledPluginCount: data.length ? 1 : 0 }));
  return <View class="flex-1"><GuiAppsButton apps={apps} /><Text testID="audit">{audit()}</Text><GuiAppsSheet apps={apps} /></View>;
}
mount(App);
`);
    writeFileSync(path.join(directory, 'CachedApps.test.ts'), `
import { expect, open, test } from 'nsh/test';
test('a remembered catalog shows at once and a failed page reads the Host again', async () => {
  const app = await open('./CachedApp.tsx');
  const audit = value => app.waitUntil(() => app.texts().join(' ').includes(value));
  try {
    await app.waitFor('id:projects-open-gui-apps');
    await app.press('id:projects-open-gui-apps'); await app.waitFor('id:gui-app-kept');
    expect(app.shows('id:gui-apps-loading')).toBe(false);
    expect(app.texts().join(' ')).not.toContain('list');
    await app.press('id:gui-app-kept'); await audit('open-kept'); await audit('forget');
    await app.waitFor('id:gui-apps-error');
    await app.press('id:gui-apps-retry'); await app.waitFor('id:gui-apps-loading'); await app.waitFor('id:gui-apps-loading-artwork');
    await audit('list');
    await app.host.send('fixture.apps.list', []); await app.waitFor('id:gui-apps-empty'); await audit('remember-0');
  } finally { app.dispose(); }
});
`);
    writeFileSync(path.join(directory, 'ResumeApp.tsx'), `
import { host, mount, signal, Text, View } from 'nsh';
import { createGuiAppsController } from ${JSON.stringify(path.join(root, 'gui-apps'))};
import { GuiAppsButton, GuiAppsSheet } from ${JSON.stringify(path.join(root, 'gui-apps-sheet'))};
import { language } from ${JSON.stringify(path.join(root, 'i18n'))};

function App() {
  const scope = signal({ hostID: 'A', lease: 'lease-1' });
  const hostKey = signal('host-A');
  const active = signal(true);
  const audit = signal(''), log = value => audit.set(audit() + value + ' ');
  let finishOpen, rejectOpen;
  const apps = createGuiAppsController({
    scope, active, hostKey,
    source: {
      enabledPluginCount: () => 1,
      catalogVariant: () => 'en',
      cachedApps: () => [{ key: 'app-one', pluginId: 'fixture', title: 'App One' }],
      forget: () => log('forget'),
      createOwner(captured) {
        return {
          list: () => Promise.resolve({ apps: [{ key: 'app-one', pluginId: 'fixture', title: 'App One' }], enabledPluginCount: 1 }),
          open(key) {
            log('open-' + captured.lease + '-' + key);
            return new Promise((resolve, reject) => { finishOpen = resolve; rejectOpen = reject; });
          },
          close: () => Promise.resolve(),
        };
      },
    },
  });
  language.set('en');
  host.on('fixture.resume.suspend', () => { active.set(false); scope.set(null); });
  host.on('fixture.resume.foreground', lease => { scope.set({ hostID: 'A', lease }); active.set(true); });
  host.on('fixture.resume.staleBeforePause', () => { rejectOpen(new Error('stale')); });
  host.on('fixture.resume.closePage', () => { finishOpen(); });
  host.on('fixture.resume.switchHost', () => { hostKey.set('host-B'); scope.set({ hostID: 'B', lease: 'lease-B' }); active.set(true); });
  return <View class="flex-1"><GuiAppsButton apps={apps} /><Text testID="audit">{audit()}</Text><GuiAppsSheet apps={apps} /></View>;
}
mount(App);
`);
    writeFileSync(path.join(directory, 'ResumeApps.test.ts'), `
import { expect, open, test } from 'nsh/test';
test('suspended GUI app page reopens on same-Host resume, handles native stale-before-pause, and never crosses Hosts', async () => {
  const app = await open('./ResumeApp.tsx');
  const send = (name, data) => app.host.send('fixture.resume.' + name, data ?? {});
  const audit = value => app.waitUntil(() => app.texts().join(' ').includes(value));
  try {
    await app.press('id:projects-open-gui-apps');
    await app.waitFor('id:gui-app-app-one');
    await app.press('id:gui-app-app-one');
    await audit('open-lease-1-app-one');

    // Normal background -> foreground with new lease on same Host reopens automatically.
    await send('suspend');
    await send('foreground', 'lease-2');
    await audit('open-lease-2-app-one');
    expect(app.shows('id:gui-apps-error')).toBe(false);
    expect(app.texts().join(' ')).not.toContain('forget');

    // Android onPause race: native rejects with 'stale' before lifecycle changes.
    await send('staleBeforePause');
    expect(app.shows('id:gui-apps-error')).toBe(false);
    expect(app.texts().join(' ')).not.toContain('forget');
    await send('suspend');
    await send('foreground', 'lease-3');
    await audit('open-lease-3-app-one');
    expect(app.shows('id:gui-apps-error')).toBe(false);
    expect(app.texts().join(' ')).not.toContain('forget');

    // Switching Hosts during background must not reopen on the new Host.
    await send('suspend');
    await send('switchHost');
    await app.waitFor('id:projects-open-gui-apps');
    expect(app.texts().join(' ')).not.toContain('open-lease-B-app-one');
  } finally { app.dispose(); }
});
`);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', '.', '--junit', 'results.xml'], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const report = readFileSync(path.join(directory, 'results.xml'), 'utf8');
    expect(report).toContain('name="loading, retry, lease catalog reuse, empty catalog, open and exact close"');
    expect(report).toContain('name="old Host results cannot populate or retire the replacement Host"');
    expect(report).toContain('name="a remembered catalog shows at once and a failed page reads the Host again"');
    expect(report).toContain('name="suspended GUI app page reopens on same-Host resume, handles native stale-before-pause, and never crosses Hosts"');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

test('createNativeGuiAppsSource disables host.call timeout only for page present, keeping bounded timeout for catalog and close', async () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(path.join(root, 'gui-apps-native.ts'), 'utf8');
  expect(source).toContain("method === 'plugins.preview.present' && args.kind === 'page' ? { timeout: 0 } : undefined");
  expect(source).toContain('observeGuiPluginLiveRefresh');
  expect(source).toContain("native('plugins.preview.refresh', { expectedHost: target })");
  const swift = readFileSync(path.join(root, 'ios/GuiPluginPreviewBridge.swift'), 'utf8');
  const java = readFileSync(path.join(root, 'android/src/com/yee94/yuri/nsh/GuiPluginPreviewBridge.java'), 'utf8');
  expect(swift).toContain('app.handle("plugins.preview.refresh")');
  expect(swift).toContain('invalidateFreshness()');
  expect(java).toContain('view.handle("plugins.preview.refresh"');
  expect(java).toContain('invalidateFreshness()');
});
