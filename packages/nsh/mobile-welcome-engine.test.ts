import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { stageIsolatedNshRoot } from './tests/isolated-nsh-fixture.mjs';

test('welcome overlays and camera fallback through the real headless NSH engine', () => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const parent = process.env.OPENCODE_TMP_DIR || path.join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const temp = mkdtempSync(path.join(parent, 'nsh-welcome-engine-'));
  try {
    const cwd = stageIsolatedNshRoot(root, temp);
    writeFileSync(path.join(cwd, 'App.tsx'), `
import { host, mount, signal, Text, View } from 'nsh';
import { NavPage, NavStack, createNavStack } from 'nsh/base';
import { MobileConnectionWelcome, createWelcomeUiController } from './mobile-welcome';
const saved = signal(false), nav = createNavStack<string>(['root']);
const controller = createWelcomeUiController(), error = signal<string | null>(null), busy = signal(false), count = signal(0);
const noop = async () => {};
const props = {
  controller, canScanQr: () => false,
  connections: () => saved() ? [{ id: 'fixture', label: 'Saved', url: 'https://fixture.invalid', lastUsedAt: 100 }] : [],
  isBusy: busy, error, setError: (value: string | null) => error.set(value), pendingConnection: () => null,
  onCancelPending() {}, onScanQr: noop, onRedeemPairing: noop,
  onConnectSaved: async () => { count.set(count() + 1); busy.set(true); await new Promise(resolve => setTimeout(resolve, 1000)); busy.set(false); return 'Test server is unreachable'; },
  onSubmitPassword: noop, onRenameConnection: async () => true, onRemoveConnection: async () => true,
};
host.on('fixture.control', value => {
  if (value === 'load') saved.set(true);
  else if (value === 'busy') busy.set(true);
  else if (value === 'idle') busy.set(false);
  else if (value === 'cover') nav.push('cover');
  else nav.pop();
});
mount(() => <View class="flex-1"><NavStack state={nav} class="flex-1">{route =>
  route === 'cover' ? <NavPage><Text>Cover fixture</Text></NavPage> :
    <NavPage class="flex-1" headerVisible={false}>
      <MobileConnectionWelcome {...props} visible={() => nav.routes().at(-1) === route} />
      <View style={{ position: 'absolute', bottom: 0, left: 0, pointerEvents: 'none' }}>
        <Text>{'State ' + controller.historyPhase() + ' calls ' + count()}</Text>
      </View>
    </NavPage>
}</NavStack></View>);
`);
    writeFileSync(path.join(cwd, 'history.test.tsx'), `
import { expect, open, test } from 'nsh/test';
const setup = (locale = 'en-US', options = {}) => open('./App.tsx', { platform: 'ios', locale, width: 402, height: 874, safeArea: { top: 62, bottom: 34, left: 0, right: 0 }, clock: {}, host: {}, ...options });
for (const colorScheme of ['dark', 'light']) test('no-camera first screen and sheet geometry in ' + colorScheme, async () => {
  const app = await setup('zh-CN', { colorScheme });
  expect(app.shows('id:welcome-scan-qr')).toBe(false);
  const frame = app.layout('id:welcome-use-link')!;
  expect([frame.x, frame.width, frame.height]).toEqual([28, 346, 48]);
  expect(app.layout('id:welcome-heading')!.y < app.layout('id:welcome-hint')!.y).toBe(true);
  await app.press('id:welcome-use-link');
  await app.waitFor('id:welcome-pairing-link');
  const sheet = app.layout('id:welcome-options-sheet')!;
  const input = app.layout('id:welcome-pairing-link')!;
  const submit = app.layout('id:welcome-open-history')!;
  expect([sheet.x, sheet.width, sheet.y + sheet.height]).toEqual([0, 402, 874]);
  expect([input.x, input.width, input.height, submit.y - input.y - input.height, submit.height]).toEqual([25, 304, 52, 14, 48]);
  expect(app.shows('id:welcome-open-history')).toBe(true);
  expect(app.layout('id:welcome-sheet-handle')!.height).toBeGreaterThanOrEqual(25);
});
test('legacy records do not expose saved hosts or a connection picker', async () => {
  const app = await setup();
  await app.host.send('fixture.control', 'load');
  expect(app.shows('id:welcome-continue')).toBe(false);
  expect(app.shows('id:welcome-saved-device')).toBe(false);
  await app.press('id:welcome-more-options');
  expect(app.shows('id:welcome-open-history')).toBe(true);
});
test('options owns backdrop, resize, body dismiss, and busy guards', async () => {
  const app = await setup();
  const sheet = 'id:welcome-options-sheet';
  const backdrop = 'id:welcome-sheet-backdrop';
  const handle = 'id:welcome-sheet-handle';
  await app.press('id:welcome-more-options');
  const collapsed = app.layout(sheet)!;
  expect([collapsed.x, collapsed.width, collapsed.y + collapsed.height]).toEqual([0, 402, 874]);
  expect(app.accessibility(sheet)).toMatchObject({ role: 'dialog', label: 'More options' });
  expect(app.accessibility(handle)).toMatchObject({ role: 'button', expanded: false });
  await app.drag(handle, { x: 0, y: -230 });
  expect(app.layout(sheet)!.y).toBe(62);
  expect(app.accessibility(handle)).toMatchObject({ expanded: true });
  await app.press(handle);
  expect(app.layout(sheet)).toEqual(collapsed);
  await app.drag('id:welcome-open-history', { x: 0, y: 14 });
  expect(app.layout(sheet)).toEqual(collapsed);
  await app.drag('id:welcome-pairing-link', { x: 0, y: 95 });
  expect(app.shows(sheet)).toBe(true);
  await app.host.send('fixture.control', 'busy');
  await app.press(backdrop, { position: { x: 30, y: 100 } });
  await app.back();
  await app.drag(handle, { x: 0, y: 100 });
  expect(app.shows(sheet)).toBe(true);
  await app.host.send('fixture.control', 'idle');
  await app.drag('id:welcome-sheet-handle', { x: 0, y: 95 });
  await app.waitUntil(() => !app.shows(sheet));
  await app.press('id:welcome-more-options');
  await app.drag(handle, { x: 0, y: 95 });
  await app.waitUntil(() => !app.shows(sheet));
  await app.press('id:welcome-more-options');
  await app.press(backdrop, { position: { x: 30, y: 100 } });
  await app.waitUntil(() => !app.shows(sheet));
  await app.press('id:welcome-more-options');
  await app.host.send('fixture.control', 'cover');
  await app.waitFor('text:Cover fixture');
  await app.host.send('fixture.control', 'uncover');
  expect(app.shows(sheet)).toBe(false);
});
test('short viewport preserves safe area and scrolls to the form controls', async () => {
  const app = await setup('en-US', { height: 380, reducedMotion: true });
  await app.press('id:welcome-more-options');
  const sheet = app.layout('id:welcome-options-sheet')!;
  expect(sheet.y).toBeGreaterThanOrEqual(62);
  expect(sheet.y + sheet.height).toBe(380);
  const scroll = app.layout('id:welcome-sheet-scroll')!;
  expect(scroll.y + scroll.height).toBe(380);

  expect(app.layout('id:welcome-open-history')!.y).toBeLessThan(380);
  await app.back();
  expect(app.shows('id:welcome-options-sheet')).toBe(false);
});
test('landscape keeps the fitted sheet centered clear of hardware insets', async () => {
  const app = await setup('en-US', { width: 874, height: 402, safeArea: { top: 0, bottom: 21, left: 62, right: 21 } });
  await app.press('id:welcome-more-options');
  const sheet = app.layout('id:welcome-options-sheet')!;
  const scroll = app.layout('id:welcome-sheet-scroll')!;
  expect(sheet.y).toBeGreaterThanOrEqual(12);
  expect([sheet.x, sheet.width, sheet.y + sheet.height]).toEqual([181, 512, 402]);
  expect([app.layout('id:welcome-sheet-handle')!.x, scroll.y + scroll.height]).toEqual([181, 402]);
});
test('focused link blurs before options exit and focus returns to the trigger', async () => {
  const app = await setup();
  await app.press('id:welcome-more-options');
  expect(app.accessibility('id:welcome-pairing-link')).toMatchObject({ label: 'Login link' });
  await app.type('id:welcome-pairing-link', 'fixture');
  expect(app.value('id:welcome-pairing-link')).toBe('fixture');
  await app.back();
  await app.waitUntil(() => !app.shows('id:welcome-options-sheet'));
  expect(app.enabled('id:welcome-more-options')).toBe(true);
  await app.press('id:welcome-more-options');
  expect(app.value('id:welcome-pairing-link')).toBe('fixture');
});
`);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history.test.tsx', '--trace'], {
      cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 35_000,
    });
    const output = result.stdout + result.stderr;
    expect(result.error).toBeUndefined();
    expect(result.status, output.split('\n').filter(line => /^\s{4}\S|^✗ |^error /.test(line)).slice(-45).join('\n')).toBe(0);
    expect(output).toMatch(/pointer_events: None, .*hidden: true, .*test_id: Some\("welcome-page-content"\)/);
    const typed = output.indexOf('── type(id:welcome-pairing-link,');
    expect(typed).toBeGreaterThan(0);
    const entry = output.slice(output.lastIndexOf('── press(id:welcome-more-options):', typed), typed);
    const heading = /ViewProps \{ id: (\d+), .*test_id: Some\("welcome-pairing-link"\)/.exec(entry);
    expect(heading).not.toBeNull();
    expect(entry).toContain(`Command { id: ${heading![1]}, command: AccessibilityFocus }`);
    const closeTrace = output.slice(typed).split('── press(id:welcome-more-options):')[0];
    const editor = /InputValue \{ id: (\d+), text: "fixture"/.exec(closeTrace);
    const trigger = /ViewProps \{ id: (\d+), .*test_id: Some\("welcome-more-options"\)/.exec(closeTrace);
    expect(editor).not.toBeNull();
    expect(trigger).not.toBeNull();
    const metadata = closeTrace.split('\n').find(line => line.includes('ComponentProps') && line.includes('"inputID": String("welcome-pairing-link")'));
    expect(metadata).toContain('"expectedKind": String("singleline")');
    expect(metadata).toContain('"label": String("Login link")');
    expect(metadata).toContain('"active": Bool(false)');
    const blur = closeTrace.indexOf(`Command { id: ${editor![1]}, command: Blur }`);
    const exit = /Animation\(Start \{ node: (\d+), .*Timing \{ to: 0\.0, duration_ms: 200\.0/.exec(closeTrace);
    expect(exit).not.toBeNull();
    const finished = closeTrace.indexOf(`Animation(Set { node: ${exit![1]}, value: 0.0 })`, exit!.index);
    const restored = closeTrace.indexOf(`Command { id: ${trigger![1]}, command: AccessibilityFocus }`);
    expect(blur).toBeGreaterThan(0);
    expect(finished).toBeGreaterThan(blur);
    expect(restored).toBeGreaterThan(finished);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 40_000);
