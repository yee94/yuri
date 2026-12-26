import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { remoteDesktopFixtureJPEG } from './remote-desktop-fixture-images';

// Explicit opt-in: NSH test can bring NshDev to the foreground. The main session
// owns the device/engine validation window and must serialize this fixture itself.
const enabled = process.env.NSH_REMOTE_DESKTOP_UI_TESTS === '1';
const directory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tests/remote-desktop');

function run(steps: string[], options: { rejectInput?: boolean; expectedInput?: string[] } = {}) {
  const temporary = mkdtempSync(path.join(tmpdir(), 'nsh-remote-desktop-fixture-'));
  const fixture = path.join(temporary, 'host.js');
  writeFileSync(fixture, `export function createHost(player) {
    const expected = ${JSON.stringify(options.expectedInput ?? null)};
    let current, opens = 0, closes = 0, acks = 0, inputs = 0, views = 0, matched = true, quality = 0, cursor = 0;
    return { call(name, args) {
      if (name === 'remoteDesktop.open') {
        if (current) throw new Error('Previous owner was not released');
        current = args.owner; opens++;
        // Keyboard-only cases start with a live session. Frame cases still require a real decode and ACK.
        setTimeout(() => player.hostEvent('remoteDesktop.event', expected ? { owner: args.owner, type: 'state', phase: 'live' } : { owner: args.owner, type: 'frame', frame: 1, width: 16, height: 9, source: ${JSON.stringify(remoteDesktopFixtureJPEG.source)} }), 10);
        return true;
      }
      if (name === 'remoteDesktop.close') { if (current === args.owner) { current = null; closes++; } return true; }
      if (name === 'runtime.request') return { opens, closes, acks, inputs, views, matched, quality, cursor };
      if (args.owner !== current) throw new Error('Stale owner');
      if (name === 'remoteDesktop.resize') return true;
      if (name === 'remoteDesktop.cursorMode') { cursor++; return true; }
      if (name === 'remoteDesktop.quality') {
        // A reconfigured encoder sends ready, which the bridge delivers as live metadata.
        if (++quality <= 8) setTimeout(() => player.hostEvent('remoteDesktop.event', { owner: args.owner, type: 'state', phase: 'live', codec: 'h264' }), 5);
        return true;
      }
      if (name === 'remoteDesktop.ack') { acks++; player.hostEvent('remoteDesktop.event', { owner: args.owner, type: 'state', phase: 'live' }); return true; }
      if (name === 'remoteDesktop.input') {
        if (expected && expected[inputs] !== (args.input.type === 'text' ? args.input.text : '<' + args.input.key + '>')) matched = false;
        inputs++;
        if (${!!options.rejectInput}) throw new Error('Synthetic failed input');
        return true;
      }
      if (name === 'remoteDesktop.view') { views++; return true; }
      throw new Error('Unexpected desktop bridge call ' + name);
    } };
  }`);
  try {
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', 'fixture.tsx', '--web-host', fixture], {
      cwd: directory, encoding: 'utf8', timeout: 60_000,
      input: [options.expectedInput ? '' : 'await app.waitFor("id:remote-desktop-frame");', 'await app.waitFor("id:remote-desktop-controls-live");', ...steps].join('\n'),
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

test('PC drag selects through the final movement before releasing the left button', () => {
  const temporary = mkdtempSync(path.join(directory, '.pc-'));
  try {
    const fixture = path.join(temporary, 'host.js');
    const driver = path.join(temporary, 'pc.test.ts');
    writeFileSync(fixture, `export function createHost(player) {
      const pointer = [];
      return { call(name, args) {
        if (name === 'remoteDesktop.open') {
          setTimeout(() => player.hostEvent('remoteDesktop.event', { owner: args.owner, type: 'state', phase: 'live' }), 10);
        } else if (name === 'remoteDesktop.input' && args.input.type === 'pointer') {
          pointer.push(args.input.action + Math.round(args.input.x * 1000));
          if (args.input.action === 'up') player.hostEvent('fixture.pointer', pointer.join(','));
        }
        return true;
      } };
    }`);
    writeFileSync(driver, `import { expect, open, test } from 'nsh/test';
      for (const platform of ['macos', 'windows']) test(platform, async () => {
        const app = await open('../App.tsx', { platform, width: 1000, height: 700 });
        await app.waitFor('id:desktop-remote-desktop-controls-live');
        const stage = 'id:desktop-remote-desktop-stage';
        await app.drag(stage, { x: 100, y: 0 });
        const down = { type: 'down', target: stage };
        await app.touch([{ id: 1, actions: [down, { type: 'move', position: {x: 420, y: 300} },
          { type: 'move', position: {x: 420, y: 0} }, { type: 'cancel' }] }]);
        await app.touch([{ id: 2, actions: [down, { type: 'up' }] }]);
        const trace = () => app.texts().find(t => t.startsWith('trace='));
        await app.waitUntil(() => trace()?.endsWith('up500'));
        expect(trace()).toBe('trace=down500,move510,move520,move530,move540,move550,move560,move570,move580,move590,move600,up600,down500,move420,up420,down500,up500');
      });`);
    const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', driver, '--web-host', fixture], {
      cwd: directory, encoding: 'utf8', timeout: 60_000,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 75_000);

test('live metadata never reconfigures the encoder and each quality change is sent once', () => {
  run([
    'await app.press("id:remote-desktop-quality");',
    'await app.wait(300);',
    'await app.press("id:fixture-inspect");',
    `await app.waitUntil(() => app.texts().some(text => text.includes('"quality":')));`,
    `const counters = JSON.parse(app.texts().find(text => text.includes('"quality":')));`,
    'expect(counters.quality).toBe(1);',
    'expect(counters.cursor).toBe(0);',
  ], { expectedInput: [] });
}, 75_000);

test('native desktop sends each edit once, including repeated letters, paste and keyboard actions', () => {
  const expectedInput = ['a', 'b', 'b', 'C', '<Backspace>', '中文🙂', '<Enter>'];
  run([
    'const field = "id:remote-desktop-text";',
    'await app.press("id:remote-desktop-keyboard");',
    'await app.type(field, "abbC");',
    'await app.keyboard.press("backspace");',
    'await app.compose(field, "zh");',
    'await app.compose(field, "");',
    'await app.paste(field, { text: "中文🙂" });',
    'await app.submit(field);',
    'await app.press("id:fixture-inspect");',
    `await app.waitUntil(() => app.texts().some(text => text.includes('"inputs":')));`,
    `const snapshot = JSON.parse(app.texts().find(text => text.includes('"inputs":')));`,
    `expect(snapshot.inputs).toBe(${expectedInput.length});`,
    'expect(snapshot.matched).toBe(true);',
    'expect(app.value(field)).toBe("");',
  ], { expectedInput });
}, 75_000);

test.skipIf(!enabled)('native desktop synthetic frame enables controls; keyboard/mode/manual rotation do not reconnect', () => {
  run([
    'expect(app.enabled("id:remote-desktop-keyboard")).toBe(true);',
    'await app.press("id:remote-desktop-mode");',
    'await app.press("id:remote-desktop-keyboard");',
    'await app.waitFor("id:remote-desktop-keyboard-footer");',
    'await app.type("id:remote-desktop-text", "Synthetic native input");',
    'await app.wait(100);',
    'expect(app.value("id:remote-desktop-text")).toBe("");',
    'await app.press("id:remote-desktop-key-Tab");',
    'await app.press("id:remote-desktop-rotate");',
    'expect(app.shows("id:remote-desktop-keyboard-footer")).toBe(false);',
    'await app.press("id:fixture-inspect");',
    'await app.waitFor("text:\\"opens\\":1");',
    'expect(app.texts().join("\\n")).toMatch(/\\"inputs\\":[1-9]/);',
  ]);
}, 75_000);

test.skipIf(!enabled)('native desktop hide/resume releases the owner and Host change does not attach to the next Host', () => {
  run([
    'await app.press("id:fixture-hide");',
    'expect(app.enabled("id:remote-desktop-keyboard")).toBe(false);',
    'await app.press("id:fixture-show");',
    'await app.waitFor("id:remote-desktop-controls-live");',
    'expect(app.enabled("id:remote-desktop-keyboard")).toBe(true);',
    'await app.press("id:fixture-host");',
    'await app.waitFor("text:The connected instance changed");',
    'await app.press("id:fixture-inspect");',
    'await app.waitFor("text:\\"opens\\":2");',
    'expect(app.texts().join("\\n")).toContain("\\"closes\\":2");',
  ]);
}, 75_000);

test.skipIf(!enabled)('native desktop input failure shows reconnect without replaying; close returns to the source page', () => {
  run([
    'await app.press("id:remote-desktop-keyboard");',
    'await app.type("id:remote-desktop-text", "x");',
    'await app.waitFor("id:remote-desktop-retry");',
    'expect(app.shows("id:remote-desktop-keyboard-footer")).toBe(false);',
    'await app.press("id:remote-desktop-back");',
    'await app.waitFor("text:Source page retained");',
    'expect(app.shows("id:remote-desktop-page")).toBe(false);',
  ], { rejectInput: true });
}, 75_000);
