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
  const submit = app.layout('id:welcome-pairing-submit')!;
  const history = app.layout('id:welcome-open-history')!;
  expect([sheet.x, sheet.width, sheet.y + sheet.height]).toEqual([0, 402, 874]);
  expect([input.x, input.width, input.height, submit.y - input.y - input.height, submit.height]).toEqual([25, 300, 42, 14, 48]);
  expect([history.x, history.width, history.height, history.y - submit.y - submit.height]).toEqual([25, 352, 52, 24]);
  expect(app.layout('id:welcome-pairing-help')!.height).toBeGreaterThanOrEqual(25);
});
test('saved connection errors open on tap without retrying, and appear in history', async () => {
  const app = await setup();
  await app.host.send('fixture.control', 'load');
  await app.press('id:welcome-continue');
  const marker = 'id:welcome-saved-device-error';
  const message = 'text:Test server is unreachable';
  await app.waitFor(marker);
  expect(app.shows(message)).toBe(false);
  await app.press(marker);
  await app.waitFor(message);
  await app.back();
  expect(app.shows(message)).toBe(false);
  await app.press('id:welcome-saved-device');
  await app.waitFor('id:welcome-history-error-fixture');
  await app.press('id:welcome-history-error-fixture');
  await app.waitFor(message);
  await app.back();
  expect(app.shows('id:welcome-history-error-fixture')).toBe(true);
  expect(app.shows('text:State open calls 1')).toBe(true);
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
  await app.drag('id:welcome-pairing-help', { x: 0, y: 10 });
  expect(app.layout(sheet)).toEqual(collapsed);
  await app.drag('id:welcome-pairing-link', { x: 0, y: 95 });
  expect(app.shows(sheet)).toBe(true);
  await app.host.send('fixture.control', 'busy');
  await app.press(backdrop, { position: { x: 30, y: 100 } });
  await app.back();
  await app.drag(handle, { x: 0, y: 100 });
  expect(app.shows(sheet)).toBe(true);
  await app.host.send('fixture.control', 'idle');
  await app.drag('id:welcome-pairing-help', { x: 0, y: 95 });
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
  expect([sheet.y, sheet.y + sheet.height]).toEqual([62, 380]);
  const scroll = app.layout('id:welcome-sheet-scroll')!;
  expect(scroll.y + scroll.height).toBe(380);
  await app.scroll('id:welcome-sheet-scroll', 220);
  await app.drag('id:welcome-open-history', { x: 0, y: 70 });
  expect(app.shows('id:welcome-options-sheet')).toBe(true);
  await app.scroll('id:welcome-sheet-scroll', 220);
  const history = app.layout('id:welcome-open-history')!;
  expect(history.y + history.height).toBeLessThanOrEqual(346);
  await app.press('id:welcome-open-history');
  await app.waitFor('id:welcome-history-back');
  expect(app.shows('id:welcome-options-sheet')).toBe(false);
});
test('landscape keeps the fitted sheet centered clear of hardware insets', async () => {
  const app = await setup('en-US', { width: 874, height: 402, safeArea: { top: 0, bottom: 21, left: 62, right: 21 } });
  await app.press('id:welcome-more-options');
  const sheet = app.layout('id:welcome-options-sheet')!;
  const scroll = app.layout('id:welcome-sheet-scroll')!;
  expect([sheet.x, sheet.y, sheet.width, sheet.y + sheet.height]).toEqual([181, 12, 512, 402]);
  expect([app.layout('id:welcome-pairing-help')!.x, scroll.y + scroll.height]).toEqual([206, 402]);
});
test('focused link blurs before options exit and focus returns to the trigger', async () => {
  const app = await setup();
  await app.press('id:welcome-more-options');
  expect(app.accessibility('id:welcome-pairing-link')).toMatchObject({ label: 'Pairing link' });
  await app.type('id:welcome-pairing-link', 'fixture');
  expect(app.value('id:welcome-pairing-link')).toBe('fixture');
  await app.press('id:welcome-sheet-close');
  await app.waitUntil(() => !app.shows('id:welcome-options-sheet'));
  expect(app.enabled('id:welcome-more-options')).toBe(true);
  await app.press('id:welcome-more-options');
  expect(app.value('id:welcome-pairing-link')).toBe('fixture');
});
test('history gesture, cancel priority, one connection attempt and route retirement', async () => {
  const app = await setup();
  const phase = (name: string, calls = 0) => 'text:State ' + name + ' calls ' + calls;
  await app.host.send('fixture.control', 'load');
  await app.press('id:welcome-saved-device');
  await app.waitFor(phase('open'));
  expect(app.enabled('id:welcome-continue')).toBe(false);
  expect(app.accessibility('id:welcome-history-motion')).toMatchObject({ role: 'dialog', label: 'Connection history' });
  const box = app.layout('id:welcome-history-motion')!;
  expect([box.x, box.y, box.width, box.height]).toEqual([0, 0, 402, 874]);
  await app.dragAndHold('id:welcome-history-row-fixture', { x: 10, y: 0 });
  await app.waitFor(phase('dragging'));
  await app.drop();
  await app.waitFor(phase('open'));
  await app.drag('id:welcome-history-row-fixture', { x: 0, y: 45 });
  await app.waitFor(phase('open'));
  await app.press('id:welcome-history-actions-fixture');
  await app.waitFor('id:welcome-history-menu-rename');
  await app.back();
  expect(app.shows('id:welcome-history-menu-rename')).toBe(false);
  expect(app.shows('id:welcome-history-back')).toBe(true);
  await app.press('id:welcome-history-actions-fixture');
  await app.press('id:welcome-history-menu-rename');
  await app.waitFor('id:welcome-rename-input');
  await app.press('id:welcome-sheet-close');
  expect(app.shows('id:welcome-rename-input')).toBe(false);
  await app.press('id:welcome-history-row-fixture');
  await expect(app.press('id:welcome-history-row-fixture')).rejects.toMatchObject({ code: 'ERR_NSH_TEST_DISABLED' });
  await app.wait(1000);
  await app.drag('id:welcome-history-row-fixture', { x: 90, y: 3 });
  await app.waitFor(phase('closed', 1));
  await app.press('id:welcome-more-options');
  await app.press('id:welcome-open-history');
  await app.waitFor(phase('open', 1));
  expect(app.shows('id:welcome-options-sheet')).toBe(false);
  await app.host.send('fixture.control', 'cover');
  await app.waitFor('text:Cover fixture');
  await app.host.send('fixture.control', 'uncover');
  await app.waitFor(phase('closed', 1));
  expect(app.shows('id:welcome-history-overlay')).toBe(false);
  await app.press('id:welcome-saved-device');
  await app.waitFor(phase('open', 1));
  await app.back();
  await app.waitFor(phase('closed', 1));
});
`);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'history.test.tsx', '--trace'], {
      cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 35_000,
    });
    const output = result.stdout + result.stderr;
    expect(result.error).toBeUndefined();
    expect(result.status, output.split('\n').filter(line => /^\s{4}\S|^✗ |^error /.test(line)).slice(-45).join('\n')).toBe(0);
    expect(output).toMatch(/pointer_events: None, .*hidden: true, .*test_id: Some\("welcome-page-content"\)/);
    const translation = /CreateInterpolate \{ node: (\d+), input: (\d+), input_range: \[0\.0, 1\.0\], output: Numbers\(\[402\.0, 0\.0\]\)/.exec(output);
    expect(translation).not.toBeNull();
    expect(output).toContain(`bindings: [(Opacity, ${translation![2]}), (Transform(0), ${translation![1]})]`);
    for (const [target, duration] of [[1, 200], [0, 200], [1, 80]]) {
      expect(output).toContain(`Timing { to: ${target}.0, duration_ms: ${duration}.0, easing: Bezier(0.32, 0.72, 0.0, 1.0)`);
    }
    expect(output).toMatch(/Animation\(Set \{ node: \d+, value: 0\.97512\d+ \}\)/);
    expect(output).toMatch(/Timing \{ to: 0\.0, duration_ms: 155\.[\d]+, easing: Bezier\(0\.32, 0\.72, 0\.0, 1\.0\)/);
    const handoff = output.slice(output.indexOf('── press(id:welcome-open-history):'));
    const close = /Animation\(Start \{ node: (\d+), .*Timing \{ to: 0\.0, duration_ms: 200\.0/.exec(handoff);
    expect(close).not.toBeNull();
    const ended = handoff.indexOf(`Animation(Set { node: ${close![1]}, value: 0.0 })`, close!.index);
    const historyEnter = handoff.indexOf(`Animation(Start { node: ${translation![2]},`, close!.index);
    expect(ended).toBeGreaterThan(close!.index);
    expect(historyEnter).toBeGreaterThan(ended);
    const typed = output.indexOf('── type(id:welcome-pairing-link,');
    expect(typed).toBeGreaterThan(0);
    const entry = output.slice(output.lastIndexOf('── press(id:welcome-more-options):', typed), typed);
    const heading = /Text \{ id: (\d+), text: "More options", content:/.exec(entry);
    expect(heading).not.toBeNull();
    expect(entry).toContain(`Command { id: ${heading![1]}, command: AccessibilityFocus }`);
    const closeTrace = output.slice(typed).split('── press(id:welcome-more-options):')[0];
    const editor = /InputValue \{ id: (\d+), text: "fixture"/.exec(closeTrace);
    const trigger = /ViewProps \{ id: (\d+), .*test_id: Some\("welcome-more-options"\)/.exec(closeTrace);
    expect(editor).not.toBeNull();
    expect(trigger).not.toBeNull();
    const metadata = closeTrace.split('\n').find(line => line.includes('ComponentProps') && line.includes('"inputID": String("welcome-pairing-link")'));
    expect(metadata).toContain('"expectedKind": String("singleline")');
    expect(metadata).toContain('"label": String("Pairing link")');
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
