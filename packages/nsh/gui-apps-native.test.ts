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
      capabilities: { host: [...settingsNavigationCapabilities, 'plugins.preview.present', 'plugins.preview.close'] },
    }));
    writeFileSync(path.join(directory, 'apps-host.js'), `import { createHost as base } from './host.js';
export function createHost() {
  const host = base();
  return { ...host, call(name, input) {
    if (name === 'plugins.preview.close') return true;
    if (name !== 'plugins.preview.present') return host.call(name, input);
    if (input.kind !== 'catalog') throw Error('Unexpected GUI intent');
    return { enabledPluginCount: 1, apps: input.inventoryOnly ? [] : [{key: '["fixture","page"]', pluginId: 'fixture', title: 'Registered app'}] };
  }};
}`);
    const bundle = spawnSync('bun', ['build', 'apps-host.js', '--target=browser', '--outfile', 'apps-host.bundle.js'], { cwd: directory, encoding: 'utf8' });
    expect(bundle.status, bundle.stderr).toBe(0);
    writeFileSync(path.join(directory, 'AndroidApps.test.ts'), `import { open, test } from 'nsh/test';
test('Android Projects displays Apps and lists registered pages', async () => {
  const app = await open('./App.tsx', { platform: 'android', storage: {}, network: {}, modules: { nsh: { platform: { os: 'android', version: '15' } } } });
  try {
    await app.waitFor('id:projects-open-search');
    await app.waitFor('id:projects-open-gui-apps');
    await app.press('id:projects-open-gui-apps');
    await app.waitFor('text:Registered app');
  } finally { app.dispose(); }
});`);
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
  const enabled = signal(0), active = signal(true);
  const audit = signal(''), log = value => audit.set(audit() + value + ' ');
  const finishList = new Map();
  let finishOpen, finishClose;
  const apps = createGuiAppsController({
    scope, active,
    source: {
      enabledPluginCount: () => enabled(),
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
            return new Promise((resolve, reject) => { finishClose = outcome => outcome === 'fail' ? reject(new Error('fixture')) : resolve(); });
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
  return <View class="flex-1"><GuiAppsButton apps={apps} /><Text testID="audit">{audit()}</Text><GuiAppsSheet apps={apps} /></View>;
}
mount(App);
`);
    writeFileSync(path.join(directory, 'Apps.test.ts'), `
import { expect, open, test } from 'nsh/test';
const pages = [{ key: 'one', pluginId: 'fixture', title: 'First app', icon: 'globe' }, { key: 'two', pluginId: 'fixture', title: 'Second app' }, { key: 'three', pluginId: 'fixture', title: 'Third app' }];
test('loading, retry, empty catalog, open and exact close', async () => {
  const app = await open('./App.tsx');
  const send = (name, data) => app.host.send('fixture.apps.' + name, data ?? {});
  const entry = 'id:projects-open-gui-apps', sheet = 'id:gui-apps-sheet';
  const audit = value => app.waitUntil(() => app.texts().join(' ').includes(value));
  try {
    expect(app.shows(entry)).toBe(false);
    await send('enable'); await app.waitFor(entry);
    expect(app.texts().join(' ')).not.toContain('list-A');
    await app.press(entry); await app.waitFor(sheet); await app.waitFor('id:gui-apps-loading'); await audit('list-A');
    await send('list', 'fail'); await app.waitFor('id:gui-apps-error');
    await app.press('id:gui-apps-retry'); await app.waitFor('id:gui-apps-loading');
    await send('list', []); await app.waitFor('id:gui-apps-empty');
    await app.waitFor('id:file-preview-unavailable-artwork');
    expect(app.shows('id:gui-apps-retry')).toBe(false);
    await send('hide'); await app.waitFor(sheet, { state: 'gone' }); await send('show');
    await app.press(entry); await app.waitFor('id:gui-apps-loading');
    await send('list', pages); await app.waitFor('id:gui-app-one');
    expect(app.shows('id:gui-app-two')).toBe(true);
    expect(app.shows('id:gui-app-three')).toBe(true);
    await app.press('id:gui-app-one'); await app.waitFor(sheet, { state: 'gone' }); await audit('open-A-one');
    await app.press(entry); expect(app.shows(sheet)).toBe(false);
    await send('opened'); await audit('close-A');
    expect(app.texts().join(' ').match(/close-A/g).length).toBe(1);
    await app.press(entry); expect(app.shows(sheet)).toBe(false);
    await send('closed', 'fail'); await app.waitFor('id:gui-apps-error');
    await app.press('id:gui-apps-retry'); await app.waitFor('id:gui-apps-loading');
    expect(app.texts().join(' ').match(/close-A/g).length).toBe(2);
    await send('closed'); await send('list', []); await app.waitFor('id:gui-apps-empty');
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
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'Apps.test.ts', '--junit', 'results.xml'], { cwd: directory, encoding: 'utf8', timeout: 45_000 });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const report = readFileSync(path.join(directory, 'results.xml'), 'utf8');
    expect(report).toContain('name="loading, retry, empty catalog, open and exact close"');
    expect(report).toContain('name="old Host results cannot populate or retire the replacement Host"');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
