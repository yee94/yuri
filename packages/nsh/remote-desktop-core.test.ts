import { describe, expect, test, vi } from 'vitest';
import { computeDesktopImeBox, createDesktopKeyTracker, createRemoteDesktopFrameBuffer, createRemoteDesktopKeyboard, createRemoteDesktopSession, remoteDesktopMessageKey, validRemoteDesktopInput, type RemoteDesktopCall, type RemoteDesktopFrame, type RemoteDesktopState } from './remote-desktop-core';
import { remoteDesktopLocalPoint, remoteDesktopPageSize, remoteDesktopSafeArea } from './remote-desktop-geometry';

vi.mock('nsh', () => ({ nativeComponent: (name: string) => name }));
import { computeRecommendedVirtualViewport, detectRemoteDesktopDeviceKind } from './remote-desktop-surface';

function fixture(callImpl: RemoteDesktopCall = async () => true) {
  let listener: ((event: unknown) => void) | undefined;
  const snapshots: RemoteDesktopState[] = [], call = vi.fn(callImpl), unsubscribe = vi.fn();
  const session = createRemoteDesktopSession({ scopeKey: 'host:1:direct:1', call, changed: value => snapshots.push(value), subscribe: value => { listener = value; return unsubscribe; } });
  const emit = (event: Record<string, unknown>) => listener?.({ owner: owner(), ...event });
  const owner = () => String(call.mock.calls.filter(([name]) => name === 'remoteDesktop.open').at(-1)?.[1].owner);
  const state = () => snapshots.at(-1)!;
  const frame = (id = 1) => emit({ type: 'frame', frame: id, width: 1440, height: 810, source: 'data:image/jpeg;base64,/9j/2Q==' });
  return { session, call, emit, snapshots, state, frame, owner, unsubscribe };
}

describe('remote desktop hidden keyboard', () => {
  test('queued edits send only new units while a native clear is in flight', () => {
    const send = vi.fn(), clear = vi.fn(), keyboard = createRemoteDesktopKeyboard(send, clear);
    keyboard.change('a');
    keyboard.change('aa');
    keyboard.change('aab');
    expect(clear.mock.calls).toEqual([[1]]);
    keyboard.change('ab'); // The native deletion removed only the first character.
    keyboard.change('');
    expect(clear.mock.calls).toEqual([[1], [2]]);
    expect(send.mock.calls).toEqual(['a', 'a', 'b'].map(text => [{ type: 'text', text }]));
    for (let i = 0; i < 100; i++) {
      keyboard.change('b');
      keyboard.change('');
    }
    expect(send).toHaveBeenCalledTimes(103);
  });

  test('composition waits for the commit, ignores cancellation and does not repeat it at submit', () => {
    const send = vi.fn(), clear = vi.fn(), keyboard = createRemoteDesktopKeyboard(send, clear);
    keyboard.composition(true);
    keyboard.change('n');
    keyboard.key('Backspace');
    keyboard.change('');
    keyboard.composition(false);
    keyboard.composition(true);
    keyboard.change('ni');
    keyboard.key('Enter');
    keyboard.change('你');
    expect(send).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    keyboard.composition(false);
    keyboard.composition(false);
    keyboard.change('');
    keyboard.key('Enter');
    expect(send.mock.calls).toEqual([[{ type: 'text', text: '你' }], [{ type: 'key', key: 'Enter' }]]);
  });

  test('long pastes respect the bridge limit without splitting a surrogate pair', () => {
    const send = vi.fn(), clear = vi.fn(), keyboard = createRemoteDesktopKeyboard(send, clear);
    const prefix = 'a'.repeat(1023);
    keyboard.change(prefix + '🙂z');
    expect(send.mock.calls).toEqual([[{ type: 'text', text: prefix }], [{ type: 'text', text: '🙂z' }]]);
    expect(clear.mock.calls).toEqual([[1026]]);
  });
});

describe('native desktop owner and decode lifecycle (no NSH runtime)', () => {
  test('a hidden/constructed page does no transport work; opening uses only named Swift operations', () => {
    const f = fixture();
    expect(f.call).not.toHaveBeenCalled();
    f.session.setActive(true);
    expect(f.call.mock.calls).toEqual([['remoteDesktop.open', { owner: f.owner(), zoomed: false }]]);
    f.session.setActive(true);
    expect(f.call).toHaveBeenCalledTimes(1);
    f.session.dispose();
  });

  test('receiving a frame is not an ACK; ACK is emitted once only after native Image load', async () => {
    const f = fixture(); f.session.setActive(true); f.frame();
    expect(f.state().phase).toBe('connecting');
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.ack')).toHaveLength(0);
    await f.session.decoded(f.state().frame!);
    await f.session.decoded(f.state().frame!);
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.ack')).toEqual([['remoteDesktop.ack', { owner: f.owner(), frame: 1 }]]);
    f.emit({ type: 'state', phase: 'live' });
    expect(f.state().phase).toBe('live'); expect(f.state().frame?.id).toBe(1);
    f.session.dispose();
  });

  test('out-of-order frames cannot replace the latest frame or cause stale decode ACKs', async () => {
    const f = fixture(); f.session.setActive(true); f.frame(); const old = f.state().frame!;
    f.frame(2); const latest = f.state().frame;
    f.frame(1); expect(f.state().frame).toBe(latest);
    await f.session.decoded(old);
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.ack')).toHaveLength(0);
    f.session.dispose();
  });

  test.each([
    { source: 'https://untrusted.invalid/screen.jpg' },
    { source: 'data:image/jpeg;base64,' + 'A'.repeat(700_000) },
    { source: 'data:image/jpeg;base64,not base64' },
    { width: 2561 }, { width: 2560, height: 2560 }, { height: 0 }, { frame: 0 }, { frame: 1.1 },
  ])('untrusted bridge frame is rejected before native image display: %o', patch => {
    const f = fixture(); f.session.setActive(true);
    f.emit({ type: 'frame', frame: 1, width: 1440, height: 810, source: 'data:image/jpeg;base64,/9j/2Q==', ...patch });
    expect(f.state()).toEqual({ phase: 'closed', code: 'connection_failed' });
    expect(f.call).toHaveBeenLastCalledWith('remoteDesktop.close', { owner: f.owner() });
    f.session.dispose();
  });

  test('background closes capture, drops image/input, and resumes with a new owner', async () => {
    const f = fixture(); f.session.setActive(true); const old = f.owner(); f.frame();
    f.emit({ type: 'state', phase: 'live' });
    f.session.setActive(false);
    expect(f.state()).toEqual({ phase: 'paused' });
    expect(await f.session.send({ type: 'key', key: 'Enter' })).toBe(false);
    f.session.setActive(true); expect(f.owner()).not.toBe(old);
    const snapshot = f.state();
    f.emit({ owner: old, type: 'frame', frame: 99, width: 1440, height: 810, source: 'data:image/jpeg;base64,/9j/2Q==' });
    f.emit({ owner: old, type: 'state', phase: 'live' });
    expect(f.state()).toBe(snapshot);
    f.session.dispose();
  });

  test('runtime/transport change is terminal and cannot reopen onto a different Host', async () => {
    const f = fixture(); f.session.setActive(true);
    f.session.setActive(true, 'host:1:relay:2');
    expect(f.state()).toEqual({ phase: 'closed', code: 'runtime_changed' });
    f.session.retry(); f.session.setActive(true); f.session.setZoomed(true);
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.open')).toHaveLength(1);
    expect(await f.session.send({ type: 'text', text: 'not sent' })).toBe(false);
    f.session.dispose();
  });

  test('a rejected old close cannot replace the terminal Host-change guidance', async () => {
    const f = fixture(name => name === 'remoteDesktop.close' ? Promise.reject(new Error('Synthetic close failure')) : Promise.resolve(true));
    f.session.setActive(true); f.session.setActive(true, 'fixture:next-host');
    await Promise.resolve(); await Promise.resolve();
    expect(f.state()).toEqual({ phase: 'closed', code: 'runtime_changed' });
    f.session.dispose();
  });

  test.each(['disabled', 'unsupported', 'helper_unavailable', 'authentication_required', 'permission_denied', 'local_disconnected'])('permanent %s does not auto-retry on foreground; only explicit retry can reopen', code => {
    const f = fixture(); f.session.setActive(true); f.emit({ type: 'state', phase: 'closed', code });
    f.session.setActive(false); f.session.setActive(true);
    expect(f.state()).toEqual({ phase: 'closed', code });
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.open')).toHaveLength(1);
    f.session.retry();
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.open')).toHaveLength(2);
    f.session.dispose();
  });

  test('retry and late open failures cannot destroy the new owner', async () => {
    let reject: ((reason: Error) => void) | undefined, opens = 0;
    const f = fixture((name) => name === 'remoteDesktop.open' && ++opens === 1 ? new Promise((_, fail) => { reject = fail; }) : Promise.resolve(true));
    f.session.setActive(true); const old = f.owner(); f.session.retry(); const latest = f.owner();
    expect(latest).not.toBe(old);
    reject?.(new Error('old failure')); await Promise.resolve(); await Promise.resolve();
    f.emit({ type: 'state', phase: 'live' });
    expect(f.state().phase).toBe('live');
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.close')).toEqual([['remoteDesktop.close', { owner: old }]]);
    f.session.dispose();
  });

  test('reconnection clears the stale screen and never replays input', async () => {
    const f = fixture(); f.session.setActive(true); f.frame(); f.emit({ type: 'state', phase: 'live' });
    expect(await f.session.send({ type: 'key', key: 'Enter' })).toBe(true);
    f.emit({ type: 'state', phase: 'connecting', code: 'desktop_failed' });
    expect(f.state().frame).toBeUndefined();
    expect(await f.session.send({ type: 'text', text: 'offline' })).toBe(false);
    f.emit({ type: 'state', phase: 'live' });
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.input')).toHaveLength(1);
    f.session.dispose();
  });

  test('view negotiation changes only with zoom state, not mode/keyboard/frame changes', () => {
    const f = fixture(); f.session.setZoomed(true); f.session.setActive(true);
    expect(f.call).toHaveBeenCalledWith('remoteDesktop.open', { owner: f.owner(), zoomed: true });
    for (let index = 0; index < 120; index++) f.session.setZoomed(true);
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.view')).toHaveLength(0);
    f.session.setZoomed(false); f.session.setZoomed(false);
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.view')).toEqual([['remoteDesktop.view', { owner: f.owner(), zoomed: false }]]);
    f.session.dispose();
  });

  test('decode failure closes rather than ACKing a screen never shown', () => {
    const f = fixture(); f.session.setActive(true); f.frame(); f.session.decodeFailed(f.state().frame!);
    expect(f.state()).toEqual({ phase: 'closed', code: 'connection_failed' });
    expect(f.call.mock.calls.some(([name]) => name === 'remoteDesktop.ack')).toBe(false);
    f.session.dispose();
  });

  test('failed and late input results are false; typing data is not persisted or replayed', async () => {
    let resolve: ((value: unknown) => void) | undefined;
    const f = fixture(name => name === 'remoteDesktop.input' ? new Promise(done => { resolve = done; }) : Promise.resolve(true));
    f.session.setActive(true); f.emit({ type: 'state', phase: 'live' });
    const pending = f.session.send({ type: 'text', text: 'draft remains until confirmed' });
    f.session.setActive(false); resolve?.(true); expect(await pending).toBe(false);
    f.session.setActive(true); f.emit({ type: 'state', phase: 'live' });
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.input')).toHaveLength(1);
    f.session.dispose();
  });

  test('disposal unsubscribes and sends one owner-scoped close without further work', () => {
    const f = fixture(); f.session.setActive(true); const owner = f.owner();
    f.session.dispose(); f.session.dispose(); f.session.retry();
    f.emit({ type: 'state', phase: 'live' });
    expect(f.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f.call.mock.calls.filter(([name]) => name === 'remoteDesktop.close')).toEqual([['remoteDesktop.close', { owner }]]);
  });
});

describe('bounded Host wire vocabulary', () => {
  test('accepts supported pointer, navigation and Unicode text without arbitrary keys/shell', () => {
    expect(validRemoteDesktopInput({ type: 'pointer', action: 'right', x: 0, y: 1 })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'scroll', dx: -1000, dy: 1000 })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'text', text: '🙂'.repeat(512) })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'key', key: 'Enter' })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'release' })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'pointer', action: 'move', x: NaN, y: .5 })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'pointer', action: 'move', x: -.01, y: 1.01 })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'scroll', dx: Infinity, dy: 0 })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'text', text: '🙂'.repeat(513) })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'text', text: '' })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'key', key: 'Meta+R' })).toBe(false);
  });

  test('permission/disabled/revoked/runtime errors remain distinct and localizable', () => {
    expect(remoteDesktopMessageKey('permission_required')).toBe('remoteDesktop.permissions');
    expect(remoteDesktopMessageKey('permission_denied')).toBe('remoteDesktop.denied');
    expect(remoteDesktopMessageKey('local_disconnected')).toBe('remoteDesktop.localDisconnected');
    expect(remoteDesktopMessageKey('disabled')).toBe('settings.remoteDesktop.disabled');
    expect(remoteDesktopMessageKey('runtime_changed')).toBe('remoteDesktop.runtimeChanged');
    expect(remoteDesktopMessageKey('authentication_required')).toBe('remoteDesktop.failed');
    expect(remoteDesktopMessageKey('capture_timeout')).toBe('remoteDesktop.failed');
  });
});

describe('page-local manual orientation', () => {
  test('inverse mapping includes root offsets and both rotation directions', () => {
    const bounds = { x: 10, y: 20, width: 390, height: 844 };
    expect(remoteDesktopLocalPoint({ x: 40, y: 60 }, bounds, 0)).toEqual({ x: 30, y: 40 });
    expect(remoteDesktopLocalPoint({ x: 40, y: 60 }, bounds, 90)).toEqual({ x: 40, y: 360 });
    expect(remoteDesktopLocalPoint({ x: 40, y: 60 }, bounds, -90)).toEqual({ x: 804, y: 30 });
  });

  test('keyboard/resize changes dimensions, never the manually selected angle; safe edges rotate', () => {
    expect(remoteDesktopPageSize(390, 844, 90)).toEqual({ width: 844, height: 390 });
    expect(remoteDesktopPageSize(390, 500, 90)).toEqual({ width: 500, height: 390 });
    const safe = { top: 47, right: 0, bottom: 34, left: 0 };
    expect(remoteDesktopSafeArea(safe, 90)).toEqual({ top: 0, right: 34, bottom: 0, left: 47 });
    expect(remoteDesktopSafeArea(safe, -90)).toEqual({ top: 0, right: 47, bottom: 0, left: 34 });
    expect(remoteDesktopSafeArea(safe, 0)).toBe(safe);
  });
});

describe('double-buffered native desktop frame slots', () => {
  const sample = (id: number, source = `data:image/jpeg;base64,/9j/${id}==`): RemoteDesktopFrame => ({
    owner: 'desktop-1', id, source, width: 1440, height: 810,
  });

  test('keeps the previous decoded frame visible while the next frame decodes in the alternate slot and frees the hidden slot after swap', () => {
    const buffer = createRemoteDesktopFrameBuffer();
    const first = sample(1, 'data:image/jpeg;base64,/9j/AAA=');
    const second = sample(2, 'data:image/jpeg;base64,/9j/BBB=');
    const repeatFirst = sample(3, 'data:image/jpeg;base64,/9j/AAA=');

    expect(buffer.push(first)).toEqual({ slots: [first, undefined], visible: undefined, loading: 0 });
    expect(buffer.loaded(1)).toBeUndefined();
    expect(buffer.loaded(0)).toBe(first);
    expect(buffer.state).toEqual({ slots: [first, undefined], visible: 0 });
    // Phase transition to live re-publishes the same frame object without re-decoding it.
    expect(buffer.push(first)).toBe(buffer.state);

    expect(buffer.push(second)).toEqual({ slots: [first, second], visible: 0, loading: 1 });
    expect(buffer.loaded(0)).toBeUndefined();
    expect(buffer.loaded(1)).toBe(second);
    // Clearing slot 0 ensures a subsequent A->B->A identical JPEG changes src from undefined and still fires onLoad.
    expect(buffer.state).toEqual({ slots: [undefined, second], visible: 1 });

    expect(buffer.push(repeatFirst)).toEqual({ slots: [repeatFirst, second], visible: 1, loading: 0 });
    expect(buffer.loaded(0)).toBe(repeatFirst);
    expect(buffer.state).toEqual({ slots: [repeatFirst, undefined], visible: 0 });
  });

  test('clearing frame or failing decode drops both slots and ignores non-loading slot errors', () => {
    const buffer = createRemoteDesktopFrameBuffer();
    const first = sample(1);
    const second = sample(2);

    buffer.push(first);
    buffer.loaded(0);
    buffer.push(second);
    expect(buffer.failed(0)).toBeUndefined();
    expect(buffer.state).toEqual({ slots: [first, second], visible: 0, loading: 1 });

    expect(buffer.failed(1)).toBe(second);
    expect(buffer.state).toEqual({ slots: [undefined, undefined] });

    buffer.push(first);
    buffer.loaded(0);
    expect(buffer.push(undefined)).toEqual({ slots: [undefined, undefined] });
    expect(buffer.loaded(0)).toBeUndefined();
  });
});

describe('remote desktop v2 session controls, events and extended inputs', () => {
  test('passes optional v2 open fields and supports resize, cursorMode, quality, clipboard and keyframe calls', async () => {
    let listener: ((event: unknown) => void) | undefined;
    const snapshots: RemoteDesktopState[] = [];
    const clipboards: string[] = [];
    const owners: Array<string | undefined> = [];
    const call = vi.fn<RemoteDesktopCall>(async () => true);

    const session = createRemoteDesktopSession({
      scopeKey: 'pc-viewer:remote-mac',
      hostId: 'remote-mac',
      viewport: { width: 1440, height: 900, scale: 2 },
      deviceKind: 'desktop',
      cursorMode: 'local',
      quality: 'high',
      preferVideo: true,
      call,
      subscribe: fn => { listener = fn; return () => {}; },
      changed: value => snapshots.push(value),
      onClipboard: text => clipboards.push(text),
      onOwnerChange: id => owners.push(id),
    });

    session.setActive(true);
    const owner = session.owner()!;
    expect(owner).toBeTruthy();
    expect(owners.at(-1)).toBe(owner);
    expect(call).toHaveBeenCalledWith('remoteDesktop.open', {
      owner,
      zoomed: false,
      hostId: 'remote-mac',
      viewport: { width: 1440, height: 900, scale: 2 },
      deviceKind: 'desktop',
      cursorMode: 'local',
      quality: 'high',
      preferVideo: true,
    });

    listener?.({
      owner,
      type: 'state',
      phase: 'live',
      codec: 'h264',
      transport: 'direct',
      platform: 'macos',
      virtualDisplay: true,
      width: 2880,
      height: 1800,
      logicalWidth: 1440,
      logicalHeight: 900,
      scaleFactor: 2,
    });
    expect(snapshots.at(-1)).toMatchObject({
      phase: 'live',
      codec: 'h264',
      transport: 'direct',
      platform: 'macos',
      virtualDisplay: true,
      logicalWidth: 1440,
      logicalHeight: 900,
      scaleFactor: 2,
    });

    listener?.({
      owner,
      type: 'videoFrame',
      width: 2880,
      height: 1800,
      codec: 'h264',
      fps: 60,
      rttMs: 9,
      bitrateKbps: 4200,
      transport: 'direct',
      virtualDisplay: true,
    });
    expect(snapshots.at(-1)?.video).toEqual({
      width: 2880,
      height: 1800,
      codec: 'h264',
      fps: 60,
      rttMs: 9,
      bitrateKbps: 4200,
      transport: 'direct',
      virtualDisplay: true,
    });
    expect(snapshots.at(-1)?.stats).toMatchObject({ fps: 60, rttMs: 9, transport: 'direct', codec: 'h264' });

    listener?.({ owner, type: 'stats', fps: 58, rttMs: 11, transport: 'tunnel', codec: 'h264', virtualDisplay: true });
    expect(snapshots.at(-1)?.transport).toBe('tunnel');
    expect(snapshots.at(-1)?.stats?.fps).toBe(58);

    listener?.({ owner, type: 'clipboard', text: 'hello from remote' });
    expect(clipboards).toEqual(['hello from remote']);

    expect(await session.resize({ width: 1600, height: 1000, scale: 2, deviceKind: 'desktop' })).toBe(true);
    expect(call).toHaveBeenCalledWith('remoteDesktop.resize', {
      owner,
      width: 1600,
      height: 1000,
      scale: 2,
      deviceKind: 'desktop',
    });

    expect(await session.setCursorMode('host')).toBe(true);
    expect(call).toHaveBeenCalledWith('remoteDesktop.cursorMode', { owner, mode: 'host' });

    expect(await session.setQuality('saver')).toBe(true);
    expect(call).toHaveBeenCalledWith('remoteDesktop.quality', { owner, preset: 'saver' });

    expect(await session.syncClipboard('set', 'copied')).toBe(true);
    expect(call).toHaveBeenCalledWith('remoteDesktop.clipboard', { owner, action: 'set', text: 'copied' });

    expect(await session.requestKeyframe()).toBe(true);
    expect(call).toHaveBeenCalledWith('remoteDesktop.keyframe', { owner });

    session.dispose();
    expect(session.owner()).toBeUndefined();
  });

  test('validates v2 keyEvent, clipboard, and extended pointer/scroll fields strictly', () => {
    expect(validRemoteDesktopInput({ type: 'keyEvent', action: 'down', code: 'KeyC', modifiers: 8, repeat: false })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'keyEvent', action: 'up', code: 'F12', modifiers: 0 })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'keyEvent', action: 'down', code: 'InvalidKey' })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'keyEvent', action: 'down', code: 'KeyA', modifiers: 32 })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'pointer', action: 'click', x: 0.5, y: 0.5, button: 1, buttons: 2, modifiers: 3 })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'pointer', action: 'click', x: 0.5, y: 0.5, button: 3 as 0 })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'scroll', dx: 0, dy: -120, x: 0.4, y: 0.6, modifiers: 2 })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'scroll', dx: 0, dy: -120, x: 1.5, y: 0.5 })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'clipboard', action: 'get' })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'clipboard', action: 'set', text: 'ok' })).toBe(true);
    expect(validRemoteDesktopInput({ type: 'clipboard', action: 'set', text: 'a'.repeat(65_537) })).toBe(false);
    expect(validRemoteDesktopInput({ type: 'key', key: 'F12' })).toBe(false);
  });

  test('normalizes desktop, tablet and small Android/iOS phone virtual viewports cleanly', () => {
    expect(detectRemoteDesktopDeviceKind('macos', 1440, 900)).toBe('desktop');
    expect(detectRemoteDesktopDeviceKind('windows', 1280, 800)).toBe('desktop');
    expect(detectRemoteDesktopDeviceKind('ios', 820, 1180)).toBe('tablet');
    expect(detectRemoteDesktopDeviceKind('android', 360, 800)).toBe('phone');

    const desktopHiDpi = computeRecommendedVirtualViewport(1441, 901, 2, 'desktop', 'auto');
    expect(desktopHiDpi.width % 2).toBe(0);
    expect(desktopHiDpi.height % 2).toBe(0);
    expect(desktopHiDpi.hiDPI).toBe(true);
    expect(desktopHiDpi.encodedWidth).toBeLessThanOrEqual(2560);
    expect(desktopHiDpi.encodedHeight).toBeLessThanOrEqual(1440);

    const androidPortrait = computeRecommendedVirtualViewport(360, 800, 3, 'phone', 'auto');
    expect(androidPortrait.width).toBe(800);
    expect(androidPortrait.height).toBe(1280);
    expect(androidPortrait.encodedWidth).toBe(1600);
    expect(androidPortrait.encodedHeight).toBe(2560);

    const phoneLandscape = computeRecommendedVirtualViewport(844, 390, 3, 'phone', 'auto');
    expect(phoneLandscape.width).toBe(1280);
    expect(phoneLandscape.height).toBe(720);
    expect(phoneLandscape.encodedWidth).toBe(2560);
    expect(phoneLandscape.encodedHeight).toBe(1440);
  });

  test('desktop key tracker drops orphan ups and reconciles missed modifier releases before ordinary keys', () => {
    const tracker = createDesktopKeyTracker();
    // Focus returned while Cmd was held: first event is an orphan release, must not emit.
    expect(tracker.transition('up', 'MetaLeft', 0)).toEqual([]);

    // Holding Cmd then missing its key-up (e.g. OS shortcut/focus glitch): next ordinary key reconciles Cmd up first.
    expect(tracker.transition('down', 'MetaLeft', 8)).toEqual([
      { type: 'keyEvent', action: 'down', code: 'MetaLeft', modifiers: 8, repeat: false },
    ]);
    expect(tracker.transition('down', 'MetaLeft', 8)).toEqual([]);
    expect(tracker.transition('down', 'Space', 0, false)).toEqual([
      { type: 'keyEvent', action: 'up', code: 'MetaLeft', modifiers: 0, repeat: false },
      { type: 'keyEvent', action: 'down', code: 'Space', modifiers: 0, repeat: false },
    ]);
    expect(tracker.transition('down', 'Space', 0, true)).toEqual([
      { type: 'keyEvent', action: 'down', code: 'Space', modifiers: 0, repeat: true },
    ]);
    expect(tracker.transition('up', 'Space', 0)).toEqual([
      { type: 'keyEvent', action: 'up', code: 'Space', modifiers: 0, repeat: false },
    ]);
    expect(tracker.transition('up', 'Space', 0)).toEqual([]);

    // Reset clears tracked keys on blur/release.
    expect(tracker.transition('down', 'ShiftLeft', 1)).toEqual([
      { type: 'keyEvent', action: 'down', code: 'ShiftLeft', modifiers: 1, repeat: false },
    ]);
    tracker.reset();
    expect(tracker.transition('down', 'KeyA', 0)).toEqual([
      { type: 'keyEvent', action: 'down', code: 'KeyA', modifiers: 0, repeat: false },
    ]);

    // IME composition commits UTF-8 text directly, reconciles stale shortcut modifiers,
    // ignores the trailing orphan Space key-up, and sends plain space as a Space keyEvent.
    tracker.reset();
    expect(tracker.transition('down', 'MetaLeft', 8)).toEqual([
      { type: 'keyEvent', action: 'down', code: 'MetaLeft', modifiers: 8, repeat: false },
    ]);
    expect(tracker.commitText('你好')).toEqual([
      { type: 'keyEvent', action: 'up', code: 'MetaLeft', modifiers: 0, repeat: false },
      { type: 'text', text: '你好' },
    ]);
    expect(tracker.transition('up', 'Space', 0)).toEqual([]);
    expect(tracker.commitText(' ')).toEqual([
      { type: 'keyEvent', action: 'down', code: 'Space', modifiers: 0, repeat: false },
      { type: 'keyEvent', action: 'up', code: 'Space', modifiers: 0, repeat: false },
    ]);
    // Long emoji-heavy text splits without breaking UTF-16 surrogate pairs (textChunk = 1024).
    const longEmoji = 'a'.repeat(1023) + '🙂' + 'b';
    const chunks = tracker.commitText(longEmoji);
    expect(chunks).toEqual([
      { type: 'text', text: 'a'.repeat(1023) },
      { type: 'text', text: '🙂b' },
    ]);
  });

  test('computes PC IME anchor position from remote caret, click fallback, and clamps to video frame', () => {
    const atCaret = computeDesktopImeBox({
      stageWidth: 1200,
      stageHeight: 800,
      remoteWidth: 1600,
      remoteHeight: 800,
      caret: { x: 0.25, y: 0.5, height: 0.04 },
    });
    // Video fits to 1200x600 centered at y=100; caret at (300, 100+300) with linePx=24 -> fontSize=19.
    expect(atCaret.left).toBe(300);
    expect(atCaret.fontSize).toBe(19);
    expect(atCaret.top).toBeGreaterThan(350);
    expect(atCaret.top).toBeLessThan(400);

    // Click fallback used when caret is absent; clamped away from far-right edge.
    const atClick = computeDesktopImeBox({
      stageWidth: 1200,
      stageHeight: 800,
      remoteWidth: 1200,
      remoteHeight: 800,
      click: { x: 0.99, y: 0.99 },
    });
    expect(atClick.left).toBeLessThanOrEqual(1200 - 160 - 6);
    expect(atClick.top).toBeLessThan(800 - 20);
    expect(atClick.fontSize).toBe(15);

    // Session propagates caret events cleanly and clears them on disconnect.
    const fx = fixture();
    fx.session.setActive(true);
    fx.emit({ type: 'state', phase: 'live' });
    fx.emit({ type: 'caret', visible: true, x: 0.4, y: 0.6, height: 0.03 });
    expect(fx.state().caret).toEqual({ visible: true, x: 0.4, y: 0.6, height: 0.03 });
    fx.emit({ type: 'caret', visible: false });
    expect(fx.state().caret).toEqual({ visible: false });
  });

  test('supports Swarm target payload and live target switching via selectTarget without leaking prior owner', () => {
    const call = vi.fn<RemoteDesktopCall>(async () => true);
    let listener: ((event: unknown) => void) | undefined;
    const states: RemoteDesktopState[] = [];
    const session = createRemoteDesktopSession({
      scopeKey: 'mobile:1',
      call,
      subscribe: next => { listener = next; return () => { listener = undefined; }; },
      changed: next => states.push(next),
      preferVideo: true,
    });

    session.setActive(true);
    const firstOwner = session.owner()!;
    expect(call).toHaveBeenCalledWith('remoteDesktop.open', {
      owner: firstOwner,
      zoomed: false,
      preferVideo: true,
    });

    // Switch to an authorized same-account Swarm target
    session.selectTarget({
      hostId: 'swarm:dev-mac:inst-mac',
      swarmTarget: {
        deviceId: 'dev-mac',
        instanceId: 'inst-mac',
        name: 'Mac Studio',
        offerId: 'off-1',
      },
    });
    const secondOwner = session.owner()!;
    expect(secondOwner).not.toBe(firstOwner);
    expect(call).toHaveBeenCalledWith('remoteDesktop.close', { owner: firstOwner });
    expect(call).toHaveBeenLastCalledWith('remoteDesktop.open', {
      owner: secondOwner,
      zoomed: false,
      hostId: 'swarm:dev-mac:inst-mac',
      swarmTarget: {
        deviceId: 'dev-mac',
        instanceId: 'inst-mac',
        name: 'Mac Studio',
        offerId: 'off-1',
      },
      preferVideo: true,
    });

    // Stale events from previous owner are ignored; new owner events apply cleanly
    listener?.({ owner: firstOwner, type: 'state', phase: 'closed', code: 'permission_denied' });
    expect(states.at(-1)?.phase).toBe('connecting');
    listener?.({ owner: secondOwner, type: 'state', phase: 'live', virtualDisplay: true });
    expect(states.at(-1)?.phase).toBe('live');

    session.dispose();
  });
});
